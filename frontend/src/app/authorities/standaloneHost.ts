import type { PdfProgress } from "@/app/lib/pdfPreparation";
import { oneAtATime } from "../../../../shared/one-at-a-time.mjs";
import {
  applyAuthoritiesInitialSettings, applyGatheredActions, applyPureAuthoritiesAction, createAuthoritiesDraft, same,
} from "../../../../shared/authorities-draft.mjs";
import type { PdfRecognizedText } from "@/app/lib/api/documents";
import { attachedAuthoritySources, attachedSourceByRole, authoritiesInputPlan, authorityExcerpt } from "../../../../shared/authorities-sources.mjs";
import type { AnnotationPreparation } from "../../../../shared/pdf-annotations.mjs";
import type { AuthoritiesProduct } from "./types";
import {
  bindStandaloneFile, chooseStandaloneOutputFolder, clearStandaloneData, clearStandaloneOutputFolder,
  getStandaloneFilingContact, getStandaloneOutputFolder, setStandaloneFilingContact, inspectStandaloneFile, pickRetainedFiles, readSourceAnswer, readSourcePdf,
  readStandaloneOutputFile, relinkStandaloneFile, rememberSourceAnswer, rememberSourcePdf, requestStandaloneFileAccess,
  resolveStandaloneFile, retainStandaloneFile,
  saveStandaloneArtifacts, watchedFolder,
  standaloneWorkProducts, writeStandaloneArtifactsToOutputFolder,
  type StandaloneArtifact,
} from "@/app/lib/standaloneWorkProducts";
import type { OfflineLegalDataPort, OfflineLegalDataProgress, OfflineLegalDataState } from "@/app/components/shared/OfflineLegalDataSetting";
import { authoritiesOperation, type AuthoritiesRequest } from "./runtimeClient";
import type { AuthoritiesOperation } from "mike/shared/runtime/authoritiesRuntime.mjs";
import type { WorkProductInput } from "@/app/lib/workProducts";
import type { AuthoritiesAction, AuthoritiesBuildReceipt, AuthoritiesDraft } from "./types";
import { draftChanges, gatheredSaves, renameDraft, type AuthoritiesFile, type AuthoritiesHost, type AuthoritiesSourceIssue,
  type GatheringOptions } from "./host";
import { authoritiesProfile } from "./profiles";

declare global {
  var AUTHORITIES_PDF_TEXT: { read: (hash: string, pages?: number[]) => Promise<PdfRecognizedText> } | undefined;
}

function keepBounded<K, V>(map: Map<K, V>, key: K, value: V, max = 4) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}

const recognizedPages = new Map<string, Map<number, PdfRecognizedText["pages"][number]>>();
// The runtime recognizes one pass at a time; a pass waits here, not in an upload slot.
const oneRecognitionPass = oneAtATime();
const recognitionWaitingCount = new Map<string, number>();
/** Whether a recognition pass for this PDF is waiting behind another PDF's pass. */
const recognitionWaiting = (hash: string) => (recognitionWaitingCount.get(hash) ?? 0) > 0;
const doneCount = (message: string) => Number(message.split("/")[0]);
const fileExt = (file: File) => file.name.split(".").at(-1)?.toLowerCase();
const toFile = (bytes: Uint8Array, name: string, type = "application/pdf") =>
  new File([bytes.slice().buffer as ArrayBuffer], name, { type, lastModified: 0 });
async function retainChecked(file: File, expectedSha256: string | undefined, message: string) {
  const binding = await retainStandaloneFile(file);
  if (!expectedSha256 || binding.lastSeen.sha256 !== expectedSha256) throw new Error(message);
  return binding;
}

async function prepareSourceText(product: AuthoritiesProduct, role: string, file: File,
  priority: number[] | undefined, scanned: number[] | undefined, signal: AbortSignal,
  completed: (count: number) => void) {
  const binding = product.state.bindings[role];
  if (binding.kind !== "local-file" || !binding.lastSeen.sha256) return;
  const hash = binding.lastSeen.sha256;
  const rest = scanned?.filter(page => !priority?.includes(page));
  const passes = [...priority?.length ? [priority] : [], ...!rest ? [undefined] : rest.length ? [rest] : []];
  const seen = new Set<number>();
  const count = () => scanned ? scanned.filter(page => seen.has(page)).length : seen.size;
  for (const pages of passes) {
    signal.throwIfAborted();
    recognitionWaitingCount.set(hash, (recognitionWaitingCount.get(hash) ?? 0) + 1);
    let queued = true;
    const settle = () => { if (queued) { queued = false; recognitionWaitingCount.set(hash, recognitionWaitingCount.get(hash)! - 1); } };
    await oneRecognitionPass(async () => {
      settle();
      const done = [...seen].filter(page => !pages || !pages.includes(page)).length;
      const response = await authoritiesOperation("source-text", {
        draft: product.state, role, files: [file], prepareOnly: "true", pages,
      }, { signal, progress: (message) => {
        const recognized = doneCount(message);
        if (Number.isFinite(recognized)) completed(Math.min(scanned?.length ?? Infinity, done + recognized));
      } });
      const resultPages = (response.data as PdfRecognizedText).pages;
      for (const page of resultPages) seen.add(page.number);
      if (!globalThis.AUTHORITIES_PDF_TEXT?.read) {
        const kept = recognizedPages.get(hash) ?? new Map<number, PdfRecognizedText["pages"][number]>();
        keepBounded(recognizedPages, hash, kept);
        for (const page of resultPages) kept.set(page.number, page);
      }
      completed(count());
    }, signal).finally(settle);
  }
}

const readSourceText = async (hash: string, pages?: number[]): Promise<PdfRecognizedText> =>
  globalThis.AUTHORITIES_PDF_TEXT?.read ? globalThis.AUTHORITIES_PDF_TEXT.read(hash, pages)
    : { pages: [...(recognizedPages.get(hash)?.values() ?? [])].filter(page => !pages || pages.includes(page.number)) };
// The runtime asks the page for publisher PDFs it verified before, and for answers sources gave
// before (Authorities.html's page bridge).
Object.assign(globalThis, { AUTHORITIES_SOURCE_PDFS: { read: readSourcePdf, remember: rememberSourcePdf },
  AUTHORITIES_SOURCE_ANSWERS: { read: readSourceAnswer, remember: rememberSourceAnswer } });

const recognitionAvailable = import.meta.env.VITE_AUTHORITIES_RECOGNITION !== "unavailable";
function supportedDraft(state: AuthoritiesDraft): AuthoritiesDraft {
  return recognitionAvailable || state.settings.scannedPdfPolicy === "page-margin" ? state
    : { ...state, settings: { ...state.settings, scannedPdfPolicy: "page-margin" } };
}

async function resolveExact(input: WorkProductInput): Promise<File>;
async function resolveExact(input: WorkProductInput, allowMissing: boolean): Promise<File | null>;
async function resolveExact(input: WorkProductInput, allowMissing = false) {
  const result = await resolveStandaloneFile(input);
  if (result.status === "missing" && allowMissing) return null;
  if (result.status === "missing") throw new Error(result.reason === "permission"
    ? "Chrome needs your permission to read this file again."
    : "A connected file could not be found. Reconnect it, then try again.");
  if (result.status === "changed") throw new Error(
    `${input.kind === "local-file" ? input.lastSeen.name : "A connected file"} changed. Relink it before building.`,
  );
  return result.file;
}

async function findSourceIssues(state: AuthoritiesDraft) {
  const entries = await Promise.all(Object.entries(state.bindings).map(async ([role, input]) => {
    if (input.kind !== "local-file") return null;
    const result = await inspectStandaloneFile(input);
    const issue: AuthoritiesSourceIssue | null = result.status === "changed"
      ? { status: "changed" } : result.status === "missing" ? result : null;
    return issue ? [role, issue] as const : null;
  }));
  return Object.fromEntries(entries.filter(
    (entry): entry is readonly [string, AuthoritiesSourceIssue] => !!entry,
  ));
}

const savedProducts = new Map<string, AuthoritiesProduct>();
function remember(product: AuthoritiesProduct): AuthoritiesProduct {
  const state = supportedDraft(product.state);
  const next = state === product.state ? product : { ...product, state };
  keepBounded(savedProducts, next.id, next);
  return next;
}
async function stored(id: string): Promise<AuthoritiesProduct> {
  const product = await standaloneWorkProducts.get<AuthoritiesDraft>(id);
  const kept = savedProducts.get(id);
  return kept && kept.revision === product.revision ? kept : remember(product);
}
const changes = draftChanges();
/** The draft `make` makes of the stored one, saved, in its turn; `make` giving null leaves it as it is. */
function change(id: string, make: (product: AuthoritiesProduct) => Promise<AuthoritiesDraft | null>) {
  return changes(id, async () => {
    const product = await stored(id), state = await make(product);
    return state ? remember(await standaloneWorkProducts.update<AuthoritiesDraft>(id,
      { revision: product.revision, state: supportedDraft(state) })) : product;
  });
}

// Reads go one at a time, in tab order.
const readingAhead = oneAtATime();
const speculativeReads = new Set<AbortController>();
/** Reads a source as a build of the draft would, so the build finds the pages it recognizes kept.
 *  A failure here is the build's to report; the scan is still recognized for the highlights. */
async function readAsBuild(product: AuthoritiesProduct, role: string, file: File, signal: AbortSignal,
  recognized: (count: number) => void) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  speculativeReads.add(controller);
  try {
    await readingAhead(() => authoritiesOperation("source-read", { draft: product.state, role, files: [file] }, {
      signal: controller.signal, progress: (message) => {
        const done = doneCount(message);
        if (Number.isFinite(done)) recognized(done);
      },
    }), controller.signal).catch((error) => { if (signal.aborted) throw error; });
  } finally {
    speculativeReads.delete(controller);
    signal.removeEventListener("abort", onAbort);
  }
}
async function runtimeDraft(operation: AuthoritiesOperation, input: AuthoritiesRequest) {
  return supportedDraft((await authoritiesOperation(operation, input)).data as AuthoritiesDraft);
}
/** Local legal data for a page whose runtime reads it (Authorities, ALR): the file goes to the
 *  runtime Worker as it is, read there in place, never copied. */
export const standaloneLocalStores: NonNullable<AuthoritiesHost["localStores"]> = {
  async mount(store, file, options) {
    await globalThis.AUTHORITIES_OPERATIONS!("mount-store" as AuthoritiesOperation,
      { store, file, localOnly: !!options?.localOnly });
  },
};

/** One-click browser OPFS A2AJ installer and manager (used by Authorities.html and ALR). */
export const standaloneOfflineLegalData: OfflineLegalDataPort = {
  async status(fetchRemote = true) {
    const { data } = await globalThis.AUTHORITIES_OPERATIONS!(
      "a2aj-status" as AuthoritiesOperation,
      { fetchRemote } as unknown as Parameters<NonNullable<typeof globalThis.AUTHORITIES_OPERATIONS>>[1],
    );
    return data as OfflineLegalDataState;
  },
  async install(courts, remove, onProgress, signal) {
    const { data } = await globalThis.AUTHORITIES_OPERATIONS!(
      "a2aj-install" as AuthoritiesOperation,
      { courts, remove } as unknown as Parameters<NonNullable<typeof globalThis.AUTHORITIES_OPERATIONS>>[1],
      { signal, progress: (message) => onProgress(message as unknown as OfflineLegalDataProgress) },
    );
    return data as OfflineLegalDataState;
  },
  async removeAll() {
    const { data } = await globalThis.AUTHORITIES_OPERATIONS!(
      "a2aj-remove" as AuthoritiesOperation,
      {} as unknown as Parameters<NonNullable<typeof globalThis.AUTHORITIES_OPERATIONS>>[1],
    );
    return data as OfflineLegalDataState;
  },
  async setLocalOnly(localOnly) {
    const { data } = await globalThis.AUTHORITIES_OPERATIONS!(
      "a2aj-local-only" as AuthoritiesOperation,
      { localOnly } as unknown as Parameters<NonNullable<typeof globalThis.AUTHORITIES_OPERATIONS>>[1],
    );
    return Boolean((data as { localOnly?: boolean } | undefined)?.localOnly);
  },
};

/** The draft's sources gathered in the runtime, each PDF kept in this browser and each step saved as it comes.
 *  Steps gathered under source handling the user has since changed are dropped. */
async function gather(id: string, options: GatheringOptions, keptOnly = false) {
  const product = await stored(id), { sourceMode } = product.state.settings;
  const saves = gatheredSaves((actions) => change(id, async (current) => current.state.settings.sourceMode !== sourceMode
    ? null : supportedDraft(applyGatheredActions(current.state, actions as Parameters<typeof applyGatheredActions>[1]))), options);
  // A step's PDF is kept in this browser before the step is saved: its attaching names it as keeping it does
  // (`stored:<hash>`, keptByPage).
  let kept = Promise.resolve();
  await authoritiesOperation("sources", { draft: product.state, authorityId: options.authorityId, keptOnly }, {
    signal: options.signal, progress: options.progress,
    sourceProgress: (step) => {
      kept = kept.then(async () => {
        const pdf = step.attachment;
        if (pdf) await retainChecked(toFile(pdf.bytes, pdf.filename), pdf.sourceSha256,
          `The downloaded bytes do not match ${pdf.filename}.`);
        saves.step(step.actions);
      });
    },
  });
  await kept;
  await saves.done();
  return stored(id);
}

function refreshImported(state: AuthoritiesDraft, file: File, replace = false) {
  return runtimeDraft("refresh", {
    draft: state,
    files: [file],
    modified: String(file.lastModified),
    ...(replace ? { replace: "true" } : {}),
  });
}
const validPdf = async (file: File) => await file.slice(0, 5).text() === "%PDF-";

async function resolveRoleFiles(product: AuthoritiesProduct, targetRoles: Iterable<string>,
  optional: (role: string) => boolean = () => false, signal?: AbortSignal) {
  const files: File[] = [], roles: string[] = [];
  for (const role of targetRoles) {
    signal?.throwIfAborted();
    const file = await resolveExact(product.state.bindings[role], optional(role));
    signal?.throwIfAborted();
    if (!file) continue;
    files.push(file);
    roles.push(role);
  }
  return { files, roles };
}

async function buildInputs(product: AuthoritiesProduct, progress?: (message: string) => void,
  signal?: AbortSignal) {
  const plan = authoritiesInputPlan(product.state,
    authoritiesProfile(product.state.settings.profileId).requirements);
  const authorityRoles = new Set(plan.authoritySources.map(({ source }) => source.bindingRole));
  const requiredRoles = new Set([
    ...plan.bookPdfs.map(({ bindingRole }) => bindingRole),
    ...(product.state.import.kind === "document" ? [product.state.import.bindingRole] : []),
  ]);
  progress?.("Preparing sources");
  const { files, roles } = await resolveRoleFiles(product, plan.byteRoles,
    (role) => !!product.state.settings.allowIncomplete && authorityRoles.has(role) && !requiredRoles.has(role),
    signal);
  return {
    draft: product.state, id: product.id, revision: String(product.revision), title: product.title, files, roles,
  } satisfies AuthoritiesRequest;
}

const attachPdf = (id: string, selected: AuthoritiesFile, fields: Record<string, string>) => change(id, async (product) => {
  const state = await runtimeDraft("pdf", {
    draft: product.state,
    files: [selected.file],
    modified: String(selected.file.lastModified),
    ...fields,
  });
  const role = Object.keys(state.bindings).find((role) => {
    const input = state.bindings[role]; return input.kind === "local-file" && input.handleId === "standalone";
  });
  // A PDF is kept as a copy, not by the file it was picked from: a copy is read on every later visit, where a picked
  // file must be allowed again first and is otherwise skipped.
  const binding = await retainChecked(selected.file,
    role && state.bindings[role].kind === "local-file" ? state.bindings[role].lastSeen.sha256 : undefined,
    "The selected PDF changed while it was being added.");
  state.bindings[role!] = binding;
  return state;
});

async function sourceText(product: AuthoritiesProduct, role: string, signal?: AbortSignal,
  pages?: number[]): Promise<PdfRecognizedText> {
  const input = product.state.bindings[role];
  signal?.throwIfAborted();
  return input?.kind === 'local-file' && input.lastSeen.sha256 ? readSourceText(input.lastSeen.sha256, pages) : {pages:[]};
}

type RecognitionJob = { controller: AbortController; progress: PdfProgress };
const recognitionJobs = new Map<string, RecognitionJob>();

/** What an excerpt depends on: the authority, its PDFs, where the brief cites it, what is marked in it and the
 *  settings a build reads it under. Another value is another count; a TAB page or a right-hand start is not. */
function excerptInputs(product: AuthoritiesProduct) {
  const { state } = product;
  const excerpted = Object.values(state.authorities).filter((authority) => !authority.excluded && authorityExcerpt(state, authority));
  const byAuthority = new Map<string, Array<[string, AuthoritiesDraft["occurrences"][string]["pinpoints"]]>>();
  for (const occurrence of Object.values(state.occurrences)) {
    if (!occurrence.authorityId) continue;
    const list = byAuthority.get(occurrence.authorityId);
    const entry: [string, AuthoritiesDraft["occurrences"][string]["pinpoints"]] = [occurrence.id, occurrence.pinpoints];
    if (list) list.push(entry); else byAuthority.set(occurrence.authorityId, [entry]);
  }
  return { excerpted, key: JSON.stringify([product.id, state.settings.passageMarking, state.settings.scannedPdfPolicy,
    state.settings.finalPdf, state.settings.linkPinpoints, state.settings.contextParagraphs, state.settings.contextPages,
    state.settings.excerptFirstPage,
    excerpted.map((authority) => [authority.id, authority.excerpt,
      attachedAuthoritySources(authority.source).map(({ bindingRole, sourceSha256 }) => [bindingRole, sourceSha256]),
      byAuthority.get(authority.id) ?? [],
      authority.annotations ?? null, authority.highlightExclusions ?? null])]) };
}
/** The last count asked for, by draft: a preview asks again only when what the count depends on changed. */
const excerptCounts = new Map<string, { key: string; counted: Promise<Record<string, number | null>> }>();
/** The pages each authority the book excerpts keeps, by authority, read in the runtime that reads the sources (so
 *  a build finds them read): each authority's PDFs in turn, the last giving its count, null where it goes whole.
 *  A PDF that cannot be read leaves its authority uncounted. */
function excerptPages(product: AuthoritiesProduct) {
  const { excerpted, key } = excerptInputs(product), kept = excerptCounts.get(product.id);
  if (kept?.key === key) return kept.counted;
  const counted = (async () => {
    const pages: Record<string, number | null> = {};
    for (const authority of excerpted) for (const { bindingRole } of attachedAuthoritySources(authority.source)) {
      const file = await resolveExact(product.state.bindings[bindingRole], true);
      if (!file) { delete pages[authority.id]; break; }
      const counted = (await authoritiesOperation("excerpt-pages", { draft: product.state, role: bindingRole, files: [file] }))
        .data as { authorityId: string; pages: number | null };
      if (counted.pages !== undefined) pages[counted.authorityId] = counted.pages;
    }
    return pages;
  })();
  keepBounded(excerptCounts, product.id, { key, counted });
  // A count that failed is asked for again with the next preview.
  counted.catch(() => { if (excerptCounts.get(product.id)?.counted === counted) excerptCounts.delete(product.id); });
  return counted;
}

/** Cached automatic highlight preparations, keyed by draft/authority/role and invalidated by shallow/structural comparison. */
type CachedPreparation = {
  sha?: string; marking: string; citation?: string; title?: string | null;
  exclusions: unknown; occurrences: unknown; result: AnnotationPreparation;
};
const preparedAnnotations = new Map<string, CachedPreparation>();
function annotationSnapshot(product: AuthoritiesProduct, authorityId: string, bindingRole: string) {
  const authority = product.state.authorities[authorityId];
  const source = authority ? attachedAuthoritySources(authority.source).find((item) => item.bindingRole === bindingRole) : undefined;
  return {
    sha: source?.sourceSha256,
    marking: product.state.settings.passageMarking,
    citation: authority?.citation,
    title: authority?.displayName ?? authority?.name,
    exclusions: authority?.highlightExclusions ?? null,
    occurrences: Object.values(product.state.occurrences).filter((occ) => occ.authorityId === authorityId),
  };
}

export const standaloneAuthoritiesHost: AuthoritiesHost = {
  prepareAnnotations: async (product, authorityId, bindingRole, file, signal) => {
    const cacheId = `${product.id}\0${authorityId}\0${bindingRole}`;
    const next = annotationSnapshot(product, authorityId, bindingRole);
    const hit = preparedAnnotations.get(cacheId);
    if (hit && hit.sha === next.sha && hit.marking === next.marking && hit.citation === next.citation &&
        hit.title === next.title && same(hit.exclusions, next.exclusions) && same(hit.occurrences, next.occurrences)) {
      keepBounded(preparedAnnotations, cacheId, hit, 64);
      return hit.result;
    }
    const result = (await authoritiesOperation("annotations", {
      draft: supportedDraft(product.state),
      authorityId,
      bindingRole,
      files: [file instanceof Blob ? file : await file()],
    }, { signal })).data as AnnotationPreparation;
    keepBounded(preparedAnnotations, cacheId, { ...next, result }, 64);
    return result;
  },
  mode: "standalone",
  recognitionAvailable,
  wordToPdf: () => authoritiesOperation("capabilities").then(result => (result.data as { wordToPdf: boolean }).wordToPdf),
  sourceOcr: {
    async start(id, roles, pages, scannedPages) {
      const product = await stored(id);
      return roles.map(role => {
        const binding = product.state.bindings[role];
        if (binding?.kind !== "local-file" || !binding.lastSeen.sha256) throw new Error("This source is unavailable.");
        const documentId = `${id}:${role}:${binding.lastSeen.sha256}`;
        const previous = recognitionJobs.get(documentId);
        if (previous && !previous.controller.signal.aborted && !previous.progress.error)
          return { role, documentId, done: previous.progress.done };
        const job: RecognitionJob = { controller: new AbortController(), progress: {
          id: documentId, done: false, pages: pages ?? [], recognized: 0 } };
        recognitionJobs.set(documentId, job);
        void (async () => {
          const file = await resolveExact(binding);
          const recognized = (count: number) => { job.progress = { ...job.progress, recognized: count }; };
          // First the pages a build of this draft reads, so Build finds them ready; then the rest
          // of the scan, for the highlights.
          await readAsBuild(product, role, file, job.controller.signal, recognized);
          await prepareSourceText(product, role, file, pages, scannedPages?.[role], job.controller.signal, recognized);
          job.progress = { ...job.progress, done: true, pages: [] };
        })().catch((error: Error) => {
          if (!job.controller.signal.aborted) job.progress = { ...job.progress, error: error.message };
        });
        return { role, documentId };
      });
    },
    async cancel(id, roles) {
      for (const [key, job] of recognitionJobs) if (roles.some(role => key.startsWith(`${id}:${role}:`)))
        job.controller.abort();
    },
    async progress(ids) {
      return ids.flatMap(id => recognitionJobs.has(id) ? [{ ...recognitionJobs.get(id)!.progress,
        waiting: recognitionWaiting(id.split(":").at(-1)!) }] : []);
    },
  },
  drafts: standaloneWorkProducts,
  async create({ source, title, settings }) {
    if (source.kind === "document") {
      throw new Error("Choose a local PDF or Word document in the standalone app.");
    }
    let state: AuthoritiesDraft;
    if (source.kind === "file") {
      const extension = fileExt(source.selected.file);
      if (extension !== "pdf" && extension !== "docx") throw new Error("Add a PDF or Word document.");
      const [imported, binding] = await Promise.all([
        runtimeDraft("import", {
          files: [source.selected.file],
          modified: String(source.selected.file.lastModified),
          ...(settings ? { settings } : {}),
        }),
        bindStandaloneFile(source.selected.file, source.selected.input),
      ]);
      state = imported;
      state.bindings.source = binding;
    } else state = supportedDraft(applyAuthoritiesInitialSettings(createAuthoritiesDraft({ kind: "manual" }), settings));
    return remember(await standaloneWorkProducts.create<AuthoritiesDraft>({ kind: "authorities", title, state }));
  },
  act: (id, action: AuthoritiesAction) => change(id, async (product) => {
    const pure = applyPureAuthoritiesAction(product.state, action);
    return pure ? supportedDraft(pure) : runtimeDraft("action", { draft: product.state, action });
  }),
  rename: renameDraft(changes, standaloneWorkProducts),
  async review(id, signal) {
    const product = await stored(id);
    return authoritiesOperation("discrepancies", { draft: product.state }, { signal })
      .then(result => result.data as Awaited<ReturnType<NonNullable<AuthoritiesHost["review"]>>>);
  },
  resolveDiscrepancy: (id, input) => change(id, async (product) => {
    const imported = product.state.import, word = imported.kind === "document" && imported.fileType === "docx";
    const form: AuthoritiesRequest = { draft: product.state, request: input };
    // Only a change to the brief's text needs the Word file; a PDF brief's citation changes in the draft alone.
    if (input.action !== "ignore" && input.action !== "keep_cited_case" && (word || input.action !== "use_named_case")) {
      if (imported.kind !== "document" || imported.fileType !== "docx")
        throw new Error("Source corrections require an imported Word document.");
      const file = await resolveExact(product.state.bindings[imported.bindingRole]);
      form.files = [file];
      form.modified = String(file.lastModified);
    }
    const response = await authoritiesOperation("discrepancies/actions", form);
    if (!response.files?.length) return response.data as AuthoritiesDraft;
    const state = (response.data as { draft: AuthoritiesDraft }).draft;
    const source = response.files.find(file => file.role === "source"), corrected = state.import;
    if (!source || corrected.kind !== "document" || corrected.fileType !== "docx") throw new Error("The corrected Word document was invalid.");
    const file = toFile(source.bytes, corrected.filename, source.mimeType), expected = state.bindings[corrected.bindingRole];
    const binding = await retainChecked(file, expected?.kind === "local-file" ? expected.lastSeen.sha256 : undefined,
      "The corrected Word document did not match the reviewed source.");
    state.bindings[corrected.bindingRole] = binding;
    return state;
  }),
  refresh: (id, selected) => change(id, async (product) => {
    if (product.state.import.kind !== "document") return null;
    const role = product.state.import.bindingRole;
    const resolved = selected
      ? { status: "ok" as const, input: await bindStandaloneFile(selected.file, selected.input), file: selected.file }
      : await resolveStandaloneFile(product.state.bindings[role]);
    if (resolved.status === "missing") throw new Error(
      "The connected source could not be found. Relink it, then try again.",
    );
    return refreshImported({
      ...product.state,
      bindings: { ...product.state.bindings, [role]: resolved.input },
    }, resolved.file);
  }),
  prepareSources: (id, options = {}) => gather(id, options),
  keptOriginals: (id) => gather(id, {}, true),
  // The cover and index are drawn by the previews' own runtime, with the pages each statute the book excerpts
  // keeps, counted where the sources are read.
  excerptPages,
  bookFront: async (product, actions, signal) => {
    const pages = await Promise.race([
      excerptPages(product).catch(() => ({} as Record<string, number | null>)),
      new Promise<Record<string, number | null>>((resolve) => setTimeout(() => resolve({}), 250)),
    ]);
    return (await authoritiesOperation("book-front", { draft: product.state, actions,
      title: product.title, excerptPages: Object.fromEntries(Object.entries(pages)
        .filter(([, count]) => count)) }, { signal }))
      .files!.map(file => new Blob([file.bytes.slice().buffer as ArrayBuffer], { type: file.mimeType }))[0];
  },
  attach: (id, authorityId, selected, language = "en") =>
    attachPdf(id, selected, { authority_id: authorityId, language,
      ...(selected.autoFetched ? { auto_fetched: "true" } : {}) }),
  attachBookPdf: (id, slot, selected) => attachPdf(id, selected, { slot }),
  pdfAuthority: async (product, file) => ((await authoritiesOperation("pdf-authority",
    { draft: product.state, files: [file] })).data as { authorityId: string | null }).authorityId,
  watchedFolder,
  // In the draft's turn: its outputs are saved with the draft they were built from.
  build: (selected, progress, signal) => changes(selected.id, async () => {
    signal?.throwIfAborted();
    for (const controller of speculativeReads) controller.abort();
    const product = await stored(selected.id);
    const form = await buildInputs(product, progress, signal);
    progress?.("Building outputs");
    const response = await authoritiesOperation("build", form, { signal, progress });
    signal?.throwIfAborted();
    const { receipt } = response.data as { receipt: AuthoritiesBuildReceipt };
    const artifacts: StandaloneArtifact[] = Object.entries(receipt.outputs).map(([role, detail]) => {
      const file = response.files?.find(file => file.role === role);
      if (!detail || !file) throw new Error(`The ${role} output is missing.`);
      return { role, ...detail, bytes: file.bytes, receipt };
    });
    signal?.throwIfAborted();
    progress?.("Saving outputs");
    const saved = remember(await saveStandaloneArtifacts(product, artifacts));
    const notice = await writeStandaloneArtifactsToOutputFolder(artifacts);
    return { product: saved, receipt, ...(notice ? { notice } : {}) };
  }),
  async checkQuotes(selected, progress, signal, options) {
    signal?.throwIfAborted();
    const product = await stored(selected.id);
    // The PDFs attached for authorities: their quotations are checked against them.
    const authorityRoles = authoritiesInputPlan(product.state,
      authoritiesProfile(product.state.settings.profileId).requirements)
      .authoritySources.map(({ source }) => source.bindingRole);
    const { files, roles } = await resolveRoleFiles(product, authorityRoles, () => true, signal);
    const form: AuthoritiesRequest = { ...options, draft: product.state, ...(files.length ? { files } : {}), roles };
    return (await authoritiesOperation("quote-check", form, { signal, quoteProgress: (value) => {
      const { completed, total } = value as { completed: number; total: number };
      progress?.(`Checking quotations · ${completed} of ${total}`);
    } })).data;
  },
  download: readStandaloneOutputFile,
  readSource: async (draft, role) => resolveExact(draft.state.bindings[role]),
  sourceQuotes: async (draft, role, quotes, signal) => (await authoritiesOperation('source-quotes', { draft: draft.state, role,
    quotes, files: [await resolveExact(draft.state.bindings[role])] }, { signal })).data as Array<number | null>,
  readSourceText: sourceText,
  async inspectDraft(draft) {
    return { sourceIssues: await findSourceIssues(draft.state) };
  },
  pickFiles: ({ multiple, accept }) => pickRetainedFiles(multiple, accept),
  requestSourceAccess: (draft) => requestStandaloneFileAccess(Object.values(draft.state.bindings)),
  relinkSource: (id, role) => change(id, async (product) => {
    const binding = product.state.bindings[role];
    if (binding?.kind !== "local-file") throw new Error("This source cannot be relinked.");
    const { state: prev } = product;
    const imported = prev.import.kind === "document" && prev.import.bindingRole === role ? prev.import : null;
    const matched = attachedSourceByRole(prev, role);
    const authoritySource = matched?.source;
    const bookSlot = (["cover", "index", "brief"] as const).find((slot) => prev.bookParts[slot]?.bindingRole === role);
    const boundPdf = authoritySource ?? (bookSlot ? prev.bookParts[bookSlot] : undefined);
    const resolved = await relinkStandaloneFile(binding, true, authoritySource || bookSlot ? "pdf" : "source");
    if (resolved.status === "missing") throw new Error("Choose the source file to relink it.");
    if (resolved.input.kind !== "local-file") throw new Error("This source cannot be relinked.");
    const current = resolved.input.lastSeen;
    if (!imported && !boundPdf) throw new Error("This source no longer exists.");
    if (imported) {
      const extension = fileExt(resolved.file);
      if (extension !== imported.fileType) throw new Error(
        `Choose a ${imported.fileType === "pdf" ? "PDF" : "Word document"}.`,
      );
    } else if (!await validPdf(resolved.file)) {
      throw new Error("Choose a valid PDF.");
    }
    const relinked = { filename: resolved.file.name, sourceSha256: current.sha256! };
    const next: AuthoritiesDraft = {
      ...prev,
      bindings: { ...prev.bindings, [role]: { ...resolved.input, lastSeen: current } },
      ...(imported && { import: { ...imported, filename: relinked.filename } }),
      ...(matched && { authorities: { ...prev.authorities, [matched.authority.id]: { ...matched.authority,
        source: matched.authority.source.kind === "attached" ? { ...matched.authority.source,
          sources: matched.authority.source.sources.map((src) => src.bindingRole === role ? { ...src, ...relinked } : src) }
          : matched.authority.source } } }),
      ...(bookSlot && { bookParts: { ...prev.bookParts, [bookSlot]: { ...prev.bookParts[bookSlot]!, ...relinked } } }),
    };
    return imported ? refreshImported(next, resolved.file) : next;
  }),
  outputFolder: {
    get: getStandaloneOutputFolder,
    choose: chooseStandaloneOutputFolder,
    clear: clearStandaloneOutputFolder,
  },
  localStores: standaloneLocalStores,
  offlineLegalData: standaloneOfflineLegalData,
  clearData: clearStandaloneData,
  filingContact: { get: getStandaloneFilingContact, save: setStandaloneFilingContact },
};
