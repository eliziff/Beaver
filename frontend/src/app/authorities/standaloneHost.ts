import type { PdfProgress } from "@/app/lib/pdfPreparation";
import { oneAtATime } from "../../../../shared/one-at-a-time.mjs";
import type { PdfRecognizedText } from "@/app/lib/api/documents";
import { attachedAuthoritySources, authoritiesInputPlan, authorityExcerpt } from "../../../../shared/authorities-sources.mjs";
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
import { authoritiesOperation, type AuthoritiesRequest } from "./runtimeClient";
import type { AuthoritiesOperation } from "mike/shared/runtime/authoritiesRuntime.mjs";
import type { WorkProductInput } from "@/app/lib/workProducts";
import type { AuthoritiesAction, AuthoritiesBuildReceipt, AuthoritiesDraft } from "./types";
import { draftChanges, gatheredSaves, renameDraft, type AuthoritiesFile, type AuthoritiesHost, type AuthoritiesSourceIssue,
  type GatheringOptions } from "./host";
import { authoritiesProfile } from "./profiles";
import { prepareAnnotations } from "./annotationPreparation";
import { prepareSourceText, readSourceText, recognitionWaiting } from './standalonePdfText';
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
  const next = product.state === supportedDraft(product.state)
    ? product : { ...product, state: supportedDraft(product.state) };
  savedProducts.set(next.id, next);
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
/** Reads a source as a build of the draft would, so the build finds the pages it recognizes kept.
 *  A failure here is the build's to report; the scan is still recognized for the highlights. */
async function readAsBuild(product: AuthoritiesProduct, role: string, file: File, signal: AbortSignal,
  recognized: (count: number) => void) {
  await readingAhead(() => authoritiesOperation("source-read", { draft: product.state, role, files: [file] }, {
    signal, progress: (message) => {
      const done = Number(message.split("/")[0]);
      if (Number.isFinite(done)) recognized(done);
    },
  }), signal).catch((error) => { if (signal.aborted) throw error; });
}
async function runtimeDraft(operation: AuthoritiesOperation, input: AuthoritiesRequest) {
  return supportedDraft((await authoritiesOperation(operation, input)).data as AuthoritiesDraft);
}
/** The draft's sources gathered in the runtime, each PDF kept in this browser and each step saved as it comes.
 *  Steps gathered under source handling the user has since changed are dropped. */
async function gather(id: string, options: GatheringOptions, keptOnly = false) {
  const product = await stored(id), { sourceMode } = product.state.settings;
  const saves = gatheredSaves((actions) => change(id, async (current) => current.state.settings.sourceMode !== sourceMode
    ? null : runtimeDraft("apply-actions", { draft: current.state, actions })), options);
  // A step's PDF is kept in this browser before the step is saved: its attaching names it as keeping it does
  // (`stored:<hash>`, keptByPage).
  let kept = Promise.resolve();
  await authoritiesOperation("sources", { draft: product.state, authorityId: options.authorityId, keptOnly }, {
    signal: options.signal, progress: options.progress,
    sourceProgress: (step) => {
      kept = kept.then(async () => {
        const pdf = step.attachment;
        if (pdf && (await retainStandaloneFile(new File([pdf.bytes.slice().buffer as ArrayBuffer], pdf.filename,
          { type: "application/pdf", lastModified: 0 }))).lastSeen.sha256 !== pdf.sourceSha256)
          throw new Error(`The downloaded bytes do not match ${pdf.filename}.`);
        saves.step(step.actions, step.found);
      });
    },
  });
  await kept;
  await saves.done();
  return stored(id);
}

async function refreshImported(state: AuthoritiesDraft, file: File, replace = false) {
  const form: AuthoritiesRequest = {}; form["draft"] = state;
  form.files = [file]; form["modified"] = String(file.lastModified);
  if (replace) form["replace"] = "true";
  return runtimeDraft("refresh", form);
}
const validPdf = async (file: File) => await file.slice(0, 5).text() === "%PDF-";

async function buildInputs(product: AuthoritiesProduct, progress?: (message: string) => void,
  signal?: AbortSignal) {
    const plan = authoritiesInputPlan(product.state,
      authoritiesProfile(product.state.settings.profileId).requirements);
    const authorityRoles = new Set(plan.authoritySources.map(({ source }) => source.bindingRole));
    const requiredRoles = new Set([
      ...plan.bookPdfs.map(({ bindingRole }) => bindingRole),
      ...(product.state.import.kind === "document" ? [product.state.import.bindingRole] : []),
    ]);
    const roles: string[] = [];
    const form: AuthoritiesRequest = {}; form["draft"] = product.state;
    form["id"] = product.id; form["revision"] = String(product.revision);
    form["title"] = product.title;
    progress?.("Preparing sources");
    for (const role of plan.byteRoles) {
      signal?.throwIfAborted();
      const file = await resolveExact(product.state.bindings[role],
        !!product.state.settings.allowIncomplete && authorityRoles.has(role) && !requiredRoles.has(role));
      signal?.throwIfAborted();
      if (!file) continue;
      (form.files ??= []).push(file);
      roles.push(role);
    }
    form["roles"] = roles;
    return form;
}

const attachPdf = (id: string, selected: AuthoritiesFile, fields: Record<string, string>) => change(id, async (product) => {
  const form: AuthoritiesRequest = {};
  form["draft"] = product.state; form.files = [selected.file];
  form["modified"] = String(selected.file.lastModified);
  for (const [key, value] of Object.entries(fields)) form[key] = value;
  const state = await runtimeDraft("pdf", form);
  const role = Object.keys(state.bindings).find((role) => {
    const input = state.bindings[role]; return input.kind === "local-file" && input.handleId === "standalone";
  });
  // A PDF is kept as a copy, not by the file it was picked from: a copy is read on every later visit, where a picked
  // file must be allowed again first and is otherwise skipped.
  const binding = await retainStandaloneFile(selected.file);
  if (!role || state.bindings[role].kind !== "local-file" ||
      state.bindings[role].lastSeen.sha256 !== binding.lastSeen.sha256)
    throw new Error("The selected PDF changed while it was being added.");
  state.bindings[role] = binding;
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
  return { excerpted, key: JSON.stringify([product.id, state.settings.passageMarking, state.settings.scannedPdfPolicy,
    state.settings.finalPdf, state.settings.linkPinpoints, state.settings.contextParagraphs, state.settings.contextPages,
    state.settings.excerptFirstPage,
    excerpted.map((authority) => [authority.id, authority.excerpt,
      attachedAuthoritySources(authority.source).map(({ bindingRole, sourceSha256 }) => [bindingRole, sourceSha256]),
      Object.values(state.occurrences).filter(({ authorityId }) => authorityId === authority.id)
        .map(({ id, pinpoints }) => [id, pinpoints]),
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
  excerptCounts.set(product.id, { key, counted });
  // A count that failed is asked for again with the next preview.
  counted.catch(() => { if (excerptCounts.get(product.id)?.counted === counted) excerptCounts.delete(product.id); });
  return counted;
}

export const standaloneAuthoritiesHost: AuthoritiesHost = {
  prepareAnnotations: (product, ...args) =>
    prepareAnnotations({ ...product, state: supportedDraft(product.state) }, ...args),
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
      const extension = source.selected.file.name
        .split(".").at(-1)?.toLowerCase();
      if (extension !== "pdf" && extension !== "docx") throw new Error("Add a PDF or Word document.");
      const form: AuthoritiesRequest = {}; form.files = [source.selected.file];
      form["modified"] = String(source.selected.file.lastModified);
      if (settings) form["settings"] = settings;
      const [imported, binding] = await Promise.all([
        runtimeDraft("import", form), bindStandaloneFile(source.selected.file, source.selected.input),
      ]);
      state = imported;
      state.bindings.source = binding;
    } else state = await runtimeDraft("create", { settings });
    return remember(await standaloneWorkProducts.create<AuthoritiesDraft>({ kind: "authorities", title, state }));
  },
  act: (id, action: AuthoritiesAction) => change(id, (product) => runtimeDraft("action", { draft: product.state, action })),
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
      form["modified"] = String(file.lastModified);
    }
    const response = await authoritiesOperation("discrepancies/actions", form);
    if (!response.files?.length) return response.data as AuthoritiesDraft;
    const state = (response.data as { draft: AuthoritiesDraft }).draft;
    const source = response.files.find(file => file.role === "source"), corrected = state.import;
    if (!source || corrected.kind !== "document" || corrected.fileType !== "docx") throw new Error("The corrected Word document was invalid.");
    const file = new File([source.bytes.slice().buffer as ArrayBuffer], corrected.filename, { type: source.mimeType, lastModified: 0 });
    const binding = await retainStandaloneFile(file), expected = state.bindings[corrected.bindingRole];
    if (expected?.kind !== "local-file" ||
        expected.lastSeen.sha256 !== binding.lastSeen.sha256) {
      throw new Error("The corrected Word document did not match the reviewed source.");
    }
    state.bindings[corrected.bindingRole] = binding;
    return state;
  }),
  refresh: (id, selected) => change(id, async (product) => {
    if (product.state.import.kind !== "document") return null;
    const role = product.state.import.bindingRole, state = structuredClone(product.state);
    if (selected) {
      state.bindings[role] = await bindStandaloneFile(selected.file, selected.input);
      return refreshImported(state, selected.file);
    }
    const resolved = await resolveStandaloneFile(product.state.bindings[role]);
    if (resolved.status === "missing") throw new Error(
      "The connected source could not be found. Relink it, then try again.",
    );
    state.bindings[role] = resolved.input;
    return refreshImported(state, resolved.file);
  }),
  prepareSources: (id, options = {}) => gather(id, options),
  keptOriginals: (id) => gather(id, {}, true),
  // The cover and index are drawn by the previews' own runtime, with the pages each statute the book excerpts
  // keeps, counted where the sources are read.
  excerptPages,
  bookFront: async (product, actions, signal) => (await authoritiesOperation("book-front", { draft: product.state, actions,
    title: product.title, excerptPages: Object.fromEntries(Object.entries(await excerptPages(product))
      .filter(([, pages]) => pages)) }, { signal }))
    .files!.map(file => new Blob([file.bytes.slice().buffer as ArrayBuffer], { type: file.mimeType }))[0],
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
    const product = await stored(selected.id);
    const form = await buildInputs(product, progress, signal);
    progress?.("Building outputs");
    const response = await authoritiesOperation("build", form, { signal, progress });
    signal?.throwIfAborted();
    const { receipt } = response.data as { receipt: AuthoritiesBuildReceipt };
    const artifacts: Omit<StandaloneArtifact, "receipt">[] = await Promise.all(
      Object.entries(receipt.outputs).map(async ([role, detail]) => {
        const file = response.files?.find(file => file.role === role);
        if (!detail || !file) throw new Error(`The ${role} output is missing.`);
        return { role, ...detail, bytes: file.bytes };
      }));
    signal?.throwIfAborted();
    progress?.("Saving outputs");
    const saved = remember(await saveStandaloneArtifacts(product, artifacts.map((artifact) =>
      ({ ...artifact, receipt }))));
    let notice: string | null;
    try { notice = await writeStandaloneArtifactsToOutputFolder(artifacts.map((artifact) =>
      ({ ...artifact, receipt }))); }
    catch { notice = "Built files are ready to download; the output folder could not be used."; }
    return { product: saved, receipt, ...(notice ? { notice } : {}) };
  }),
  async checkQuotes(selected, progress, signal, options) {
    signal?.throwIfAborted();
    const product = await stored(selected.id);
    // The PDFs attached for authorities: their quotations are checked against them.
    const form: AuthoritiesRequest = { ...options, draft: product.state }, roles: string[] = [];
    for (const { source } of authoritiesInputPlan(product.state,
      authoritiesProfile(product.state.settings.profileId).requirements).authoritySources) {
      const file = await resolveExact(product.state.bindings[source.bindingRole], true);
      if (file) { (form.files ??= []).push(file); roles.push(source.bindingRole); }
    }
    form["roles"] = roles;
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
    const state = structuredClone(product.state);
    const imported = state.import.kind === "document" && state.import.bindingRole === role
      ? state.import : null;
    const authoritySource = Object.values(state.authorities).flatMap(({ source }) =>
      source.kind === "attached" ? source.sources : []).find(({ bindingRole }) =>
      bindingRole === role);
    const bookPdf = [state.bookParts.cover, state.bookParts.index, state.bookParts.brief]
      .find((part) => part?.bindingRole === role);
    const boundPdf = authoritySource ?? bookPdf;
    const resolved = await relinkStandaloneFile(binding, true,
      authoritySource || bookPdf ? "pdf" : "source");
    if (resolved.status === "missing") throw new Error("Choose the source file to relink it.");
    if (resolved.input.kind !== "local-file") throw new Error("This source cannot be relinked.");
    const current = resolved.input.lastSeen;
    if (!imported && !boundPdf) throw new Error("This source no longer exists.");
    if (imported) {
      const extension = resolved.file.name.split(".").at(-1)?.toLowerCase();
      if (extension !== imported.fileType) throw new Error(
        `Choose a ${imported.fileType === "pdf" ? "PDF" : "Word document"}.`,
      );
      imported.filename = resolved.file.name;
    } else if (boundPdf) {
      if (!await validPdf(resolved.file)) throw new Error("Choose a valid PDF.");
      boundPdf.filename = resolved.file.name;
      boundPdf.sourceSha256 = current.sha256!;
    }
    state.bindings[role] = { ...resolved.input, lastSeen: current };
    return imported ? refreshImported(state, resolved.file) : state;
  }),
  outputFolder: {
    get: getStandaloneOutputFolder,
    choose: chooseStandaloneOutputFolder,
    clear: clearStandaloneOutputFolder,
  },
  clearData: clearStandaloneData,
  filingContact: { get: getStandaloneFilingContact, save: setStandaloneFilingContact },
};


/** Local legal data for a page whose runtime reads it (built with the localStores option, as the ALR
 *  Quote Verifier is): the file goes to the runtime Worker as it is, read there in place, never copied.
 *  Authorities' own page is built without it and has no such port. */
export const standaloneLocalStores: NonNullable<AuthoritiesHost["localStores"]> = {
  async mount(store, file, options) {
    await globalThis.AUTHORITIES_OPERATIONS!("mount-store" as AuthoritiesOperation,
      { store, file, localOnly: !!options?.localOnly });
  },
};
