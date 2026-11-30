import {
  fileSnapshot,
  workProductInputs,
  type InputResolution,
  type WorkProduct,
  type WorkProductInput,
  type WorkProductMetadata,
  type WorkProductStore,
} from "./workProducts";
import { BeaverApiError } from "./api/client";
import { canonicalJson } from "../../../../shared/canonical-json.mjs";
import { PAGE_STORE } from "./pageStore";

const DATABASE = `${PAGE_STORE}-work-products`;
const DRAFTS = "drafts";
const METADATA = "metadata";
const HANDLES = "fileHandles";
const FILES = "files";
const OUTPUTS = "outputs";
const ANSWERS = "sourceAnswers";
const OUTPUT_FOLDER = "preference:output-folder";
const WATCHED_FOLDER = "preference:watched-folder";
const FILING_CONTACT = "preference:filing-contact";
const MAX_UNCLAIMED_HANDLES = 64;
const UNCLAIMED_HANDLE_MAX_AGE = 24 * 60 * 60 * 1_000;

export type StandaloneArtifact = {
  role: string;
  filename: string;
  mimeType: string;
  sha256: string;
  pageCount: number | null;
  bytes: Uint8Array;
  receipt: unknown;
};
export type StandaloneNamedOutput = {
  product: WorkProduct;
  role: string;
  output: WorkProduct["outputs"][string];
};
export type StandaloneFilingContact = {
  name: string; address: string; phone: string; fax: string; email: string;
};
type StoredOutput = Omit<StandaloneArtifact, "bytes"> & {
  id: string;
  workProductId: string;
  documentId: string;
  bytes: ArrayBuffer;
  createdAt: string;
  stateSha256: string;
};
type StoredHandle = {
  id: string;
  handle: FileSystemFileHandle | FileSystemDirectoryHandle;
  createdAt: number;
};
type StoredFile = { id: string; mimeType: string; blob: Blob };
/** A draft's metadata row: the draft without its state, and the inputs it holds, so saves and
 *  removals check revisions, dependencies and retained files without reading any draft's state. */
type DraftRow = WorkProductMetadata & { inputs: WorkProductInput[] };
type LocalFileInput = Extract<WorkProductInput, { kind: "local-file" }>;
const storedFileId = (sha256: string) => `stored:${sha256}`;
const sourcePdfId = (url: string) => `source-pdf:${url}`;

const selectedInputs = new WeakMap<File, LocalFileInput>();
const liveFiles = new Map<string, Blob>();
const pendingRetentions = new Set<Promise<void>>();
function persistInBackground(task: () => Promise<void>) {
  const promise = task().catch(() => undefined).finally(() => { pendingRetentions.delete(promise); });
  pendingRetentions.add(promise);
}
const flushRetentions = () => pendingRetentions.size ? Promise.all([...pendingRetentions]) : Promise.resolve();
// Chrome withdraws a picked file's read grant once its handle object is collected; a copy
// restored from IndexedDB does not hold it. Reads go through the live handle.
const liveHandles = new Map<string, FileSystemFileHandle>();

export const standaloneWorkProducts: WorkProductStore = {
  async list(kind, projectId) {
    const drafts = await all<WorkProduct>(DRAFTS);
    return drafts.filter((draft) => draft.kind === kind &&
      (projectId === undefined || draft.projectId === projectId))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)) as never;
  },
  async listMetadata(kind, projectId) {
    return (await all<WorkProductMetadata>(METADATA)).filter((draft) => draft.kind === kind &&
      (projectId === undefined || draft.projectId === projectId))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  },
  async get(id) {
    const draft = await read<WorkProduct>(DRAFTS, id);
    if (!draft) throw new Error("This draft no longer exists.");
    return draft as never;
  },
  async create(input) {
    const now = new Date().toISOString();
    const draft: WorkProduct = {
      ...input,
      title: draftTitle(input.title),
      id: crypto.randomUUID(),
      projectId: input.projectId ?? null,
      revision: 1,
      outputs: {},
      createdAt: now,
      updatedAt: now,
    };
    await flushRetentions();
    const database = await openDatabase(), transaction = database.transaction(
      [DRAFTS, METADATA, FILES], "readwrite",
    );
    const rows = transaction.objectStore(METADATA), current = await draftRows(rows);
    assertDependencies(draft.id, draft.state, current);
    transaction.objectStore(DRAFTS).add(draft);
    rows.add(draftMetadata(draft));
    await cleanupStoredFiles(transaction.objectStore(FILES), [...current, draftMetadata(draft)]);
    await completed(transaction);
    return draft as never;
  },
  async update(id, patch) {
    await flushRetentions();
    const database = await openDatabase();
    const transaction = database.transaction(
      [DRAFTS, METADATA, HANDLES, FILES, OUTPUTS], "readwrite",
    );
    const store = transaction.objectStore(DRAFTS), rows = transaction.objectStore(METADATA);
    // The row answers for the draft: its state is read back only by a save that keeps it.
    const current = await request<DraftRow | undefined>(rows.get(id));
    if (!current) throw new Error("This draft no longer exists.");
    // A conflict, as the server reports one, so an edit can apply again to the newer draft.
    if (current.revision !== patch.revision) throw new BeaverApiError({ status: 409,
      message: "This draft changed elsewhere. Reopen it and try again." });
    if (patch.outputs !== undefined) {
      throw new Error("Standalone outputs must be saved with their built artifacts.");
    }
    const { inputs, profileId: _profileId, ...fields } = current;
    const next: WorkProduct = {
      ...fields,
      title: patch.title === undefined ? current.title : draftTitle(patch.title),
      projectId: patch.projectId === undefined ? current.projectId : patch.projectId,
      state: patch.state === undefined
        ? (await request<WorkProduct>(store.get(id))).state : patch.state,
      outputs: current.outputs,
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    const row = draftMetadata(next);
    store.put(next);
    rows.put(row);
    // Most saves (every action, every highlight autosave) keep the same inputs: nothing
    // they depend on or hold changes, so no other row need be read.
    if (JSON.stringify(inputs) === JSON.stringify(row.inputs)) {
      await completed(transaction);
      return next as never;
    }
    const others = (await draftRows(rows)).filter((other) => other.id !== id);
    assertDependencies(id, next.state, others);
    await cleanupHandles(transaction.objectStore(HANDLES), [...others, row], handleIds(inputs));
    await cleanupStoredFiles(transaction.objectStore(FILES), [...others, row]);
    await completed(transaction);
    return next as never;
  },
  async duplicate(id, input = {}) {
    await flushRetentions();
    const database = await openDatabase(), transaction = database.transaction(
      [DRAFTS, METADATA, FILES], "readwrite",
    );
    const store = transaction.objectStore(DRAFTS), rows = transaction.objectStore(METADATA);
    const source = await request<WorkProduct | undefined>(store.get(id));
    if (!source) throw new Error("This draft no longer exists.");
    const now = new Date().toISOString(), copy: WorkProduct = {
      ...source, id: crypto.randomUUID(),
      title: draftTitle(input.title ?? `${source.title.slice(0, 295)} copy`),
      projectId: input.projectId === undefined ? source.projectId : input.projectId,
      revision: 1, state: structuredClone(source.state), outputs: {}, createdAt: now, updatedAt: now,
    };
    store.add(copy);
    rows.add(draftMetadata(copy));
    await cleanupStoredFiles(transaction.objectStore(FILES), [...await draftRows(rows), draftMetadata(copy)]);
    await completed(transaction);
    return copy as never;
  },
  async remove(id) {
    const database = await openDatabase();
    const transaction = database.transaction(
      [DRAFTS, METADATA, HANDLES, FILES, OUTPUTS], "readwrite",
    );
    const rows = transaction.objectStore(METADATA), drafts = await draftRows(rows);
    const current = drafts.find((draft) => draft.id === id);
    if (!current) throw new Error("This draft no longer exists.");
    transaction.objectStore(DRAFTS).delete(id);
    rows.delete(id);
    deleteOutputs(transaction.objectStore(OUTPUTS), current);
    const remaining = drafts.filter((draft) => draft.id !== id);
    await cleanupHandles(transaction.objectStore(HANDLES), remaining, handleIds(current.inputs));
    await cleanupStoredFiles(transaction.objectStore(FILES), remaining);
    await completed(transaction);
  },
};

export async function saveStandaloneArtifacts<State>(
  product: WorkProduct<State>, artifacts: StandaloneArtifact[],
) {
  if (!artifacts.length) throw new Error("The build did not produce any files.");
  const roles = new Set<string>();
  const verified = await Promise.all(artifacts.map(async (artifact) => {
    const role = artifact.role.trim();
    if (!role || role.length > 200 || roles.has(role)) {
      throw new Error("Built output roles must be unique and named.");
    }
    roles.add(role);
    if (!artifact.filename.trim() || !artifact.mimeType.trim() ||
        !/^[a-f0-9]{64}$/u.test(artifact.sha256) ||
        await digestBytes(artifact.bytes) !== artifact.sha256) {
      throw new Error(`The built bytes do not match ${artifact.filename || role}.`);
    }
    return { ...artifact, role };
  }));
  const stateSha256 = await digestState(product.state);
  const database = await openDatabase();
  const transaction = database.transaction([DRAFTS, METADATA, OUTPUTS], "readwrite");
  const drafts = transaction.objectStore(DRAFTS), outputs = transaction.objectStore(OUTPUTS);
  const current = await request<WorkProduct<State> | undefined>(drafts.get(product.id));
  if (!current) throw new Error("This draft no longer exists.");
  if (current.revision !== product.revision) {
    throw new BeaverApiError({ status: 409, message: "This draft changed elsewhere. Reopen it and build again." });
  }
  const now = new Date().toISOString();
  deleteOutputs(outputs, current);
  const saved = Object.fromEntries(verified.map((artifact) => {
    const documentId = current.outputs[artifact.role]?.documentId ?? crypto.randomUUID();
    const versionId = crypto.randomUUID();
    const output = { documentId, versionId, filename: artifact.filename,
      mimeType: artifact.mimeType, sha256: artifact.sha256, pageCount: artifact.pageCount };
    outputs.add({ ...artifact, id: versionId, workProductId: product.id, documentId,
      bytes: ownBuffer(artifact.bytes), createdAt: now, stateSha256 } satisfies StoredOutput);
    return [artifact.role, output];
  }));
  const next: WorkProduct<State> = { ...current, outputs: saved,
    revision: current.revision + 1, updatedAt: now };
  drafts.put(next);
  transaction.objectStore(METADATA).put(draftMetadata(next));
  await completed(transaction);
  return next;
}

export async function listStandaloneOutputs(excludeId?: string): Promise<StandaloneNamedOutput[]> {
  const database = await openDatabase();
  const transaction = database.transaction([DRAFTS, OUTPUTS]);
  const [drafts, stored] = await Promise.all([
    request<WorkProduct[]>(transaction.objectStore(DRAFTS).getAll()),
    request<StoredOutput[]>(transaction.objectStore(OUTPUTS).getAll()),
  ]);
  const versions = new Map(stored.map((output) => [output.id, output]));
  const hashes = new Map(await Promise.all(drafts.map(async (product) =>
    [product.id, await digestState(product.state)] as const)));
  return drafts.filter((product) => product.id !== excludeId)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .flatMap((product) => Object.entries(product.outputs).flatMap(([role, output]) => {
      const saved = versions.get(output.versionId);
      return saved && saved.stateSha256 === hashes.get(product.id) &&
        exactOutput(saved, product.id, role, output) ? [{ product, role, output }] : [];
    }));
}

export async function readStandaloneOutput(workProductId: string, role: string,
  versionId?: string) {
  const product = await read<WorkProduct>(DRAFTS, workProductId);
  if (!product) throw new Error("The connected draft no longer exists. Remove or replace this file.");
  const current = product.outputs[role];
  const selectedVersion = versionId ?? current?.versionId;
  if (!selectedVersion) {
    throw new Error(`The ${role} output is missing. Rebuild ${product.title} and try again.`);
  }
  const saved = await read<StoredOutput>(OUTPUTS, selectedVersion);
  if (!saved || saved.workProductId !== product.id || saved.role !== role ||
      !versionId && (!current || !exactOutput(saved, product.id, role, current))) {
    throw new Error(`The ${role} output is unavailable. Rebuild ${product.title} and try again.`);
  }
  return { product, role, output: storedOutput(saved), bytes: new Uint8Array(saved.bytes.slice(0)),
    receipt: structuredClone(saved.receipt),
    stale: saved.stateSha256 !== await digestState(product.state) };
}

/** A built file, by its document and version: read alone, without its draft. */
export async function readStandaloneOutputFile(documentId: string, versionId: string) {
  const saved = await read<StoredOutput>(OUTPUTS, versionId);
  if (saved?.documentId !== documentId) throw new Error("This built file is unavailable. Build it again.");
  return new Blob([saved.bytes], { type: saved.mimeType });
}

function draftTitle(value: string) {
  const title = value.trim();
  if (!title || title.length > 300) throw new Error("Draft title is required.");
  return title;
}

function assertDependencies(id: string, state: unknown, drafts: DraftRow[]) {
  const inputs = new Map(drafts.map((draft) => [draft.id, draft.inputs]));
  inputs.set(id, workProductInputs(state));
  const visited = new Set<string>();
  function visit(current: string, path: string[]) {
    const loop = path.indexOf(current);
    if (loop >= 0) throw new Error(`A draft cannot contain itself (${[
      ...path.slice(loop), current,
    ].join(" → ")}).`);
    if (visited.has(current)) return;
    visited.add(current);
    if (visited.size > 1_000) throw new Error("This draft contains too many nested drafts.");
    const nested = inputs.get(current);
    if (nested === undefined) throw new Error("A connected draft no longer exists.");
    for (const input of nested) {
      if (input.kind === "work-product-output") visit(input.workProductId, [...path, current]);
    }
  }
  visit(id, []);
}

/** A draft's stored outputs are exactly its current versions: each build replaces them. */
function deleteOutputs(store: IDBObjectStore, draft: Pick<WorkProduct, "outputs">) {
  for (const output of Object.values(draft.outputs)) store.delete(output.versionId);
}

const handleIds = (inputs: WorkProductInput[]) => new Set(inputs.flatMap((input) =>
  input.kind === "local-file" ? [input.handleId] : []));

async function cleanupHandles(store: IDBObjectStore, drafts: DraftRow[],
  removed = new Set<string>(), maximum = MAX_UNCLAIMED_HANDLES) {
  const used = new Set(drafts.flatMap((draft) => [...handleIds(draft.inputs)]));
  const unclaimed = (await request<StoredHandle[]>(store.getAll()))
    .filter(({ id }) => !id.startsWith("preference:") && !used.has(id))
    .sort((left, right) => right.createdAt - left.createdAt);
  const cutoff = Date.now() - UNCLAIMED_HANDLE_MAX_AGE;
  unclaimed.forEach((item, index) => {
    if (removed.has(item.id) || item.createdAt < cutoff || index >= maximum) {
      store.delete(item.id); liveHandles.delete(item.id);
    }
  });
}

/** Files retained in this visit: one picked with others waits its turn to become a draft's, so none is cleaned up
 *  before the page closes. */
const retainedNow = new Set<string>();
async function cleanupStoredFiles(store: IDBObjectStore, drafts: DraftRow[]) {
  const used = new Set(drafts.flatMap((draft) => [...handleIds(draft.inputs)]));
  for (const id of await request<IDBValidKey[]>(store.getAllKeys())) {
    if (typeof id === "string" && !used.has(id) && !retainedNow.has(id)) store.delete(id);
  }
}

type PickerWindow = Window & typeof globalThis & {
  showOpenFilePicker?: (options?: {
    multiple?: boolean; startIn?: "downloads";
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<FileSystemFileHandle[]>;
  showDirectoryPicker?: (options?: { id?: string; mode?: "read" | "readwrite" }) =>
    Promise<FileSystemDirectoryHandle>;
};
type PermissionHandle = FileSystemHandle & {
  queryPermission?(options: { mode: "read" | "readwrite" }): Promise<PermissionState>;
  requestPermission?(options: { mode: "read" | "readwrite" }): Promise<PermissionState>;
};

// A handle from an older browser has no queryPermission; treat that as still granted.
const permitted = async (handle: FileSystemHandle, mode: "read" | "readwrite") => {
  const query = (handle as PermissionHandle).queryPermission;
  return !query || await query.call(handle, { mode }) === "granted";
};
const OUTPUT_FOLDER_UNUSABLE =
  "Built files are ready to download; the output folder could not be used.";

/** A folder kept by its preference id (the output folder, the folder Auto-fetch watches); its
 *  permission is asked for apart. */
async function keptFolder(id: string) {
  const saved = await read<StoredHandle>(HANDLES, id);
  return saved?.handle.kind === "directory" ? saved.handle : null;
}
async function keepFolder(id: string, handle: StoredHandle["handle"] | null) {
  const database = await openDatabase(), transaction = database.transaction(HANDLES, "readwrite");
  if (handle) transaction.objectStore(HANDLES).put({ id, handle, createdAt: Date.now() } satisfies StoredHandle);
  else transaction.objectStore(HANDLES).delete(id);
  await completed(transaction);
}
/** The folder Auto-fetch watches, kept in this browser for every host of Authorities. */
export const watchedFolder = { get: () => keptFolder(WATCHED_FOLDER),
  set: (handle: FileSystemDirectoryHandle | null) => keepFolder(WATCHED_FOLDER, handle) };

export async function getStandaloneFilingContact(): Promise<StandaloneFilingContact> {
  const saved = await read<Partial<StandaloneFilingContact>>(METADATA, FILING_CONTACT);
  const text = (value: unknown) => typeof value === "string" ? value : "";
  return { name: text(saved?.name), address: text(saved?.address), phone: text(saved?.phone),
    fax: text(saved?.fax), email: text(saved?.email) };
}

export async function setStandaloneFilingContact(contact: StandaloneFilingContact) {
  const database = await openDatabase(), transaction = database.transaction(METADATA, "readwrite");
  transaction.objectStore(METADATA).put({ id: FILING_CONTACT, ...contact });
  await completed(transaction);
}

export async function getStandaloneOutputFolder() {
  try {
    const handle = await keptFolder(OUTPUT_FOLDER);
    return handle && await permitted(handle, "readwrite") ? handle.name : null;
  } catch { return null; }
}

export async function chooseStandaloneOutputFolder() {
  const picker = typeof window === "undefined" ? undefined
    : (window as PickerWindow).showDirectoryPicker;
  if (!picker) return null;
  try {
    const handle = await picker({ id: "work-product-output", mode: "readwrite" });
    await keepFolder(OUTPUT_FOLDER, handle);
    return handle.name;
  } catch { return getStandaloneOutputFolder(); }
}

export const clearStandaloneOutputFolder = () => keepFolder(OUTPUT_FOLDER, null);

export async function writeStandaloneArtifactsToOutputFolder(artifacts: StandaloneArtifact[]) {
  try {
    const handle = await keptFolder(OUTPUT_FOLDER);
    if (!handle) return null;
    if (!await permitted(handle, "readwrite")) return OUTPUT_FOLDER_UNUSABLE;
    for (const artifact of artifacts) {
      const writable = await (await unusedFile(handle, artifact.filename)).createWritable();
      await writable.write(artifact.bytes.slice().buffer as ArrayBuffer); await writable.close();
    }
    return null;
  } catch { return OUTPUT_FOLDER_UNUSABLE; }
}

export async function pickRetainedFiles(multiple: boolean, accept: "source" | "pdf" | "docx" = "source") {
  const picker = typeof window === "undefined" ? undefined
    : (window as PickerWindow).showOpenFilePicker;
  if (!picker) return Promise.all((await pickInputFiles(multiple, accept)).map(async (file) => ({
    file, input: await retainStandaloneFile(file),
  })));
  // A PDF to add is most often one just downloaded.
  const handles = await picker({
    multiple, ...(accept === "pdf" ? { startIn: "downloads" as const } : {}),
    types: [{
      description: accept === "pdf" ? "PDF" : accept === "docx" ? "Word document" : "PDF or Word document",
      accept: { ...(accept !== "docx" ? { "application/pdf": [".pdf"] } : {}), ...(accept !== "pdf" ? {
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
      } : {}) },
    }],
  });
  const selected = await Promise.all(handles.map(async (handle) => ({
    handle, file: await handle.getFile(), handleId: crypto.randomUUID(),
  })));
  for (const { handle, handleId } of selected) liveHandles.set(handleId, handle);
  const createdAt = Date.now();
  persistInBackground(async () => {
    const database = await openDatabase(), transaction = database.transaction([METADATA, HANDLES], "readwrite");
    const store = transaction.objectStore(HANDLES);
    const drafts = await draftRows(transaction.objectStore(METADATA));
    await cleanupHandles(store, drafts, new Set(), Math.max(0, MAX_UNCLAIMED_HANDLES - selected.length));
    for (const { handle, handleId } of selected) store.put({ id: handleId, handle, createdAt });
    await completed(transaction);
  });
  return selected.map(({ file, handleId }) => {
    const input: LocalFileInput = { kind: "local-file", handleId, lastSeen: fileSnapshot(file) };
    selectedInputs.set(file, input);
    return { file, input };
  });
}

function pickInputFiles(multiple: boolean, accept: "source" | "pdf" | "docx") {
  if (typeof document === "undefined") return Promise.resolve<File[]>([]);
  return new Promise<File[]>((resolve) => {
    const input = document.createElement("input");
    input.type = "file"; input.multiple = multiple;
    input.accept = accept === "pdf" ? ".pdf" : accept === "docx" ? ".docx" : ".pdf,.docx";
    input.style.display = "none";
    document.body.appendChild(input);
    const finish = (files: File[]) => { input.remove(); resolve(files); };
    input.addEventListener("change", () => finish([...(input.files ?? [])]), { once: true });
    input.addEventListener("cancel", () => finish([]), { once: true });
    input.click();
  });
}

export async function bindStandaloneFile(file: File, input?: WorkProductInput) {
  const retained = input?.kind === "local-file" ? input : selectedInputs.get(file);
  if (retained?.lastSeen.sha256 && retained.lastSeen.name === file.name &&
      retained.lastSeen.size === file.size && retained.lastSeen.modified === file.lastModified) {
    selectedInputs.set(file, retained);
    return retained.handleId.startsWith("stored:") ? retainStandaloneFile(file) : retained;
  }
  if (!retained) return retainStandaloneFile(file);
  const binding: LocalFileInput = {
    kind: "local-file", handleId: retained.handleId,
    lastSeen: await snapshotFile(file),
  };
  selectedInputs.set(file, binding);
  return binding;
}

/** A publisher PDF verified when it was fetched, by its URL and content hash. Its bytes are the
 *  retained file of that hash, held while a draft holds it; once they are gone the URL is fetched again. */
export async function rememberSourcePdf(url: string, sha256: string) {
  const database = await openDatabase(), transaction = database.transaction(METADATA, "readwrite");
  transaction.objectStore(METADATA).put({ id: sourcePdfId(url), sha256 });
  await completed(transaction);
}
export async function readSourcePdf(url: string) {
  const sha256 = (await read<{ sha256: string }>(METADATA, sourcePdfId(url)))?.sha256;
  const saved = sha256 && await read<StoredFile>(FILES, storedFileId(sha256));
  // Kept under its own hash when it was retained, so it is not hashed again.
  return saved ? new Uint8Array(await saved.blob.arrayBuffer()) : null;
}

type StoredAnswer = { id: string; body: string; expires: number };
let answersSwept = false;
/** A source's answer to a lookup, kept by its URL until it expires, so a later visit does not ask
 *  again. Only answers are kept: a lookup that failed is asked again. */
export async function rememberSourceAnswer(url: string, body: string, expires: number) {
  const database = await openDatabase(), transaction = database.transaction(ANSWERS, "readwrite");
  const store = transaction.objectStore(ANSWERS);
  store.put({ id: url, body, expires } satisfies StoredAnswer);
  if (!answersSwept) {
    answersSwept = true;
    const now = Date.now(), cursor = store.openCursor();
    cursor.onsuccess = () => {
      if (!cursor.result) return;
      if ((cursor.result.value as StoredAnswer).expires <= now) cursor.result.delete();
      cursor.result.continue();
    };
  }
  await completed(transaction);
}
export async function readSourceAnswer(url: string) {
  const kept = await read<StoredAnswer>(ANSWERS, url);
  return kept && kept.expires > Date.now() ? kept.body : null;
}

/** Retains generated/downloaded bytes without pretending they have a user filesystem handle. */
export async function retainStandaloneFile(file: File) {
  const bytes = await file.arrayBuffer(), sha256 = await digestBytes(new Uint8Array(bytes));
  const id = storedFileId(sha256);
  const blob = new Blob([bytes], { type: file.type });
  retainedNow.add(id);
  liveFiles.set(id, blob);
  persistInBackground(async () => {
    const database = await openDatabase();
    const transaction = database.transaction(FILES, "readwrite");
    // A picked File may still depend on its disk entry; the retained copy owns its bytes.
    transaction.objectStore(FILES).put({ id, mimeType: file.type, blob } satisfies StoredFile);
    await completed(transaction);
  });
  const binding = { kind: "local-file", handleId: id,
    lastSeen: { name: file.name, size: file.size, modified: file.lastModified, sha256 } } as const;
  selectedInputs.set(file, binding);
  return binding;
}

export async function resolveStandaloneFile(input: WorkProductInput, verifyContents = false) {
  if (input.kind !== "local-file") return { status: "missing" as const, reason: "unavailable" as const };
  const result = input.handleId.startsWith("stored:") ? await resolveStoredFile(input)
    : await resolveLocalFile(input);
  if (result.status === "missing") return result;
  const metadata = fileSnapshot(result.file), previous = input.lastSeen;
  const metadataChanged = result.status === "changed" || metadata.name !== previous.name ||
    metadata.size !== previous.size || metadata.modified !== previous.modified;
  // A retained file is kept under its own hash, so only a file on disk is hashed to verify it.
  const current = verifyContents && !input.handleId.startsWith("stored:") || metadataChanged ||
    !previous.sha256 ? await snapshotFile(result.file) : { ...metadata, sha256: previous.sha256 };
  const changed = metadataChanged || verifyContents && current.sha256 !== previous.sha256;
  const resolvedInput: LocalFileInput = { ...input, lastSeen: current };
  selectedInputs.set(result.file, resolvedInput);
  return { status: changed ? "changed" as const : "ready" as const, file: result.file,
    input: resolvedInput };
}

/** Checks retained-file availability without loading content-addressed bytes from IndexedDB. */
export async function inspectStandaloneFile(input: WorkProductInput) {
  if (input.kind !== "local-file") return { status: "missing" as const,
    reason: "unavailable" as const };
  if (input.handleId.startsWith("stored:")) return liveFiles.has(input.handleId) || await exists(FILES, input.handleId)
    ? { status: "ready" as const } : { status: "missing" as const, reason: "deleted" as const };
  const result = await resolveLocalFile(input);
  return result.status === "missing" ? result : { status: result.status };
}

async function resolveStoredFile(input: LocalFileInput): Promise<InputResolution> {
  const inMemory = liveFiles.get(input.handleId);
  const saved = inMemory ? { mimeType: inMemory.type, blob: inMemory } : await read<StoredFile>(FILES, input.handleId);
  if (!saved) return { status: "missing", reason: "deleted" };
  const file = new File([saved.blob], input.lastSeen.name,
    { type: saved.mimeType, lastModified: input.lastSeen.modified });
  return { status: file.size === input.lastSeen.size ? "ready" : "changed", file, input };
}

export async function relinkStandaloneFile(input: WorkProductInput, verifyContents = false,
  accept: "source" | "pdf" = "source") {
  const current = await resolveStandaloneFile(input, verifyContents);
  if (current.status !== "missing") return current;
  const replacement = await relinkLocalFile(input, accept);
  if (replacement.status === "missing") return replacement;
  return resolveStandaloneFile(replacement.input, verifyContents);
}

/** Handles restored from IndexedDB need a user gesture before Chrome lets them read again; its
 * prompt covers every file this origin held, so the first request usually restores them all. */
export async function requestStandaloneFileAccess(inputs: WorkProductInput[]) {
  let granted = true;
  for (const input of inputs) {
    if (input.kind !== "local-file" || input.handleId.startsWith("stored:")) continue;
    const handle = liveHandles.get(input.handleId) ??
      (await read<StoredHandle>(HANDLES, input.handleId))?.handle;
    if (handle?.kind !== "file") continue;
    liveHandles.set(input.handleId, handle);
    const permission = handle as PermissionHandle;
    try {
      if (await permission.queryPermission?.({ mode: "read" }) === "granted") continue;
      if (await permission.requestPermission?.({ mode: "read" }) === "granted") continue;
    } catch { /* A consumed gesture or a dismissed prompt leaves this file unreadable. */ }
    granted = false;
  }
  return granted;
}

async function resolveLocalFile(input: WorkProductInput): Promise<InputResolution> {
  if (input.kind !== "local-file") return { status: "missing", reason: "unavailable" };
  const live = liveHandles.get(input.handleId);
  if (live) return resolveRetainedFile(live, input);
  const saved = await read<StoredHandle>(HANDLES, input.handleId);
  if (!saved || saved.handle.kind !== "file") return { status: "missing", reason: "deleted" };
  liveHandles.set(input.handleId, saved.handle);
  return resolveRetainedFile(saved.handle, input);
}

async function resolveRetainedFile(handle: FileSystemFileHandle,
  input: Extract<WorkProductInput, { kind: "local-file" }>): Promise<InputResolution> {
  try {
    // A permission query is advisory; only an actual read failure needs user action.
    const file = await handle.getFile(), current = fileSnapshot(file);
    const changed = current.name !== input.lastSeen.name || current.size !== input.lastSeen.size ||
      current.modified !== input.lastSeen.modified;
    return {
      status: changed ? "changed" : "ready",
      file,
      input: { ...input, lastSeen: changed || !input.lastSeen.sha256 ? current
        : { ...current, sha256: input.lastSeen.sha256 } },
    };
  } catch (error) {
    const name = error instanceof DOMException ? error.name : "";
    return { status: "missing", reason: ["NotAllowedError", "SecurityError"].includes(name)
      ? "permission" : name === "NotFoundError" ? "deleted" : "unavailable" };
  }
}

async function relinkLocalFile(input: WorkProductInput,
  accept: "source" | "pdf"): Promise<InputResolution> {
  if (input.kind !== "local-file") return { status: "missing", reason: "unavailable" };
  const saved = await read<StoredHandle>(HANDLES, input.handleId);
  const existing = liveHandles.get(input.handleId) ?? (saved?.handle.kind === "file" ? saved.handle : undefined);
  const requestPermission = existing && (existing as PermissionHandle).requestPermission;
  if (existing && requestPermission) {
    try {
      if (await requestPermission.call(existing, { mode: "read" }) === "granted") {
        liveHandles.set(input.handleId, existing);
        const resolved = await resolveRetainedFile(existing, input);
        // A file moved or deleted since it was kept is chosen again where it is now.
        if (resolved.status !== "missing") return resolved;
      }
    } catch { /* The replacement picker remains available. */ }
  }
  const picked = await pickRetainedFiles(false, accept);
  const replacement = picked[0];
  if (!replacement) return { status: "missing", reason: "unavailable" };
  if (input.handleId.startsWith("stored:")) return { status: "ready",
    file: replacement.file, input: replacement.input };
  const handle = liveHandles.get(replacement.input.handleId);
  if (!handle) return { status: "missing", reason: "unavailable" };
  const database = await openDatabase(), transaction = database.transaction(HANDLES, "readwrite");
  const store = transaction.objectStore(HANDLES);
  store.put({ id: input.handleId, handle, createdAt: Date.now() });
  store.delete(replacement.input.handleId);
  await completed(transaction);
  liveHandles.set(input.handleId, handle); liveHandles.delete(replacement.input.handleId);
  const relinked = { ...replacement.input, handleId: input.handleId };
  selectedInputs.set(replacement.file, relinked);
  return { status: "ready", file: replacement.file, input: relinked };
}

let database: Promise<IDBDatabase> | undefined, persistenceRequested = false;

function openDatabase() {
  if (!persistenceRequested && typeof navigator !== "undefined") {
    persistenceRequested = true;
    void navigator.storage?.persist?.().catch(() => false);
  }
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open(DATABASE, 7);
    opening.onupgradeneeded = ({ oldVersion }) => {
      const names = opening.result.objectStoreNames;
      for (const name of [DRAFTS, METADATA, HANDLES, FILES, OUTPUTS, ANSWERS]) {
        if (!names.contains(name)) opening.result.createObjectStore(name, { keyPath: "id" });
      }
      if (oldVersion < 7) {
        // Rows gain the inputs their drafts hold; retained bytes become Blobs.
        const upgrade = opening.transaction!, rows = upgrade.objectStore(METADATA);
        each(upgrade.objectStore(DRAFTS), (draft: WorkProduct) => rows.put(draftMetadata(draft)));
        each(upgrade.objectStore(FILES), (saved: StoredFile & { bytes?: ArrayBuffer }, cursor) => {
          if (saved.bytes) cursor.update({ id: saved.id, mimeType: saved.mimeType,
            blob: new Blob([saved.bytes], { type: saved.mimeType }) } satisfies StoredFile);
        });
      }
    };
    opening.onsuccess = () => {
      // Let go when the data is cleared (here or in another tab), so it can be deleted; opened afresh after.
      opening.result.onversionchange = () => { opening.result.close(); database = undefined; };
      resolve(opening.result);
    };
    // A failed open is tried again by the next request, not held for the rest of the visit.
    opening.onerror = () => { database = undefined; reject(opening.error); };
  });
}

/** Deletes everything this page keeps in this browser: drafts, their files and folders, outputs, kept lookups and
 *  settings, and the parse and recognition caches every page shares. The files and folders on the computer stay. */
export async function clearStandaloneData() {
  liveFiles.clear(); liveHandles.clear();
  for (const key of Object.keys(localStorage)) if (key.startsWith(`${PAGE_STORE}.`)) localStorage.removeItem(key);
  const names = (await indexedDB.databases()).map(({ name }) => name ?? "")
    .filter((name) => name.startsWith(`${PAGE_STORE}-`) || name === "authorities-browser-ocr" || name === "authorities-a2aj-store");
  await Promise.all(names.map((name) => new Promise<void>((resolve, reject) => {
    const deleting = indexedDB.deleteDatabase(name);
    deleting.onsuccess = () => resolve();
    deleting.onerror = () => reject(deleting.error);
    // A Worker still reading one lets go of it as the page reloads; the deletion finishes then.
    deleting.onblocked = () => resolve();
  })));
}

function draftMetadata({ state, ...metadata }: WorkProduct): DraftRow {
  const profileId = metadata.kind === "court-record" && state && typeof state === "object" &&
    "profileId" in state && typeof state.profileId === "string" ? state.profileId : undefined;
  return { ...metadata, ...(profileId ? { profileId } : {}), inputs: workProductInputs(state) };
}
/** Every draft's row (the metadata store also keeps preferences and publisher PDFs' hashes). */
const draftRows = async (rows: IDBObjectStore) =>
  (await request<DraftRow[]>(rows.getAll())).filter((row) => Array.isArray(row.inputs));
function each<T>(store: IDBObjectStore, visit: (value: T, cursor: IDBCursorWithValue) => void) {
  const cursor = store.openCursor();
  cursor.onsuccess = () => {
    if (!cursor.result) return;
    visit(cursor.result.value as T, cursor.result); cursor.result.continue();
  };
}

async function unusedFile(directory: FileSystemDirectoryHandle, filename: string) {
  const dot = filename.lastIndexOf("."), stem = dot > 0 ? filename.slice(0, dot) : filename;
  const extension = dot > 0 ? filename.slice(dot) : "";
  for (let index = 1; ; index += 1) {
    const candidate = index === 1 ? filename : `${stem} (${index})${extension}`;
    try { await directory.getFileHandle(candidate); }
    catch (error) {
      if (error instanceof DOMException && error.name === "NotFoundError") {
        return directory.getFileHandle(candidate, { create: true });
      }
      throw error;
    }
  }
}

const reader = async (storeName: string) =>
  (await openDatabase()).transaction(storeName).objectStore(storeName);

const all = async <T>(storeName: string) => request<T[]>((await reader(storeName)).getAll());

const read = async <T>(storeName: string, key: IDBValidKey) =>
  request<T | undefined>((await reader(storeName)).get(key));

const exists = async (storeName: string, key: IDBValidKey) =>
  await request((await reader(storeName)).getKey(key)) !== undefined;

function request<T>(value: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}

function completed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

function storedOutput(value: StoredOutput) {
  return { documentId: value.documentId, versionId: value.id, filename: value.filename,
    mimeType: value.mimeType, sha256: value.sha256, pageCount: value.pageCount };
}

function exactOutput(stored: StoredOutput, workProductId: string, role: string,
  output: WorkProduct["outputs"][string]) {
  const saved = storedOutput(stored);
  return stored.workProductId === workProductId && stored.role === role &&
    Object.entries(output).every(([key, value]) =>
      saved[key as keyof typeof output] === value);
}

/** The bytes as a buffer of their own, copied only when they are part of a larger one. */
const ownBuffer = (bytes: Uint8Array) => bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
  ? bytes.buffer as ArrayBuffer : bytes.slice().buffer;
async function digestBytes(bytes: Uint8Array) {
  // The view is hashed where it lies; copying a whole book first held the page for a moment.
  const hash = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const digestState = (state: unknown) =>
  digestBytes(new TextEncoder().encode(canonicalJson(state)));

async function snapshotFile(file: File) {
  return { ...fileSnapshot(file), sha256: await digestBytes(new Uint8Array(await file.arrayBuffer())) };
}
