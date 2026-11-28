/** The Authorities operations every app shares: a draft made, imported and refreshed, its sources found and its PDFs
 *  attached, its quotations checked and the verifier's workbook and Word copy written. The book of authorities' own
 *  operations are authoritiesOperations.ts's, which an app that builds no book (the ALR Quote Verifier) never loads. */
import { decodePdfProfileSelection } from "./documentStore";
import { pdfTextLayer, preparePdf } from "./sourceDocument";
import { AUTHORITY_PDF, instrumentReading } from "./authorityPdfText";
import { pdfQuotePages } from "./pdfQuotes";
import { wordToPdfAvailable } from "./convert";
import { reject } from "./applicationError";
import { attachedAuthoritySources, createAuthoritiesDraft, decodeAuthoritiesDraft,
  type AuthoritiesAction, type AuthoritiesDraft } from "./authoritiesDomain";
import { importStandaloneAuthoritiesFile } from "./authoritiesImport";
import { reviewAuthoritiesDiscrepancies } from "./authoritiesDiscrepancy";
import { applyAuthoritiesInitialSettings, applyAuthoritiesUserAction, folderPdfAuthority } from "./authoritiesActions";
import { authorityReferenceText, authoritySourceServices, resolveAuthoritySources,
  type SourceServices } from "./authoritiesSourceResolution";
import { prepareAuthoritiesCorrection } from "./authoritiesCorrection";
import { applyGatheredActions, attachAuthorityFile, correctedAuthoritiesDraft, refreshedAuthoritiesDraft, type KeptPdf } from "./authoritiesCore";
import { sha256 } from "./hash";
import { decodeQuoteLinks } from "./quoteCheck";
import { attachedSourceDocuments, verificationResults, verifyQuotations, writeVerifiedWordCopy,
  type QuoteVerification } from "./quoteVerification/verifier";
import type { AlrModel, AlrWorkbookOptions } from "./quoteVerification/checkedWorkbook";
import type { WordCitation, WordCopy, WordResult } from "./quoteVerification/wordResult";
import { linkPropagationTargets } from "./authoritiesLinkPropagation";
import { withSqliteRun } from "./legalDataPath";
import { decodeAuthoritiesDiscrepancyAction, decodeAuthoritiesInitialSettings,
  decodeAuthoritiesUserAction, text } from "./authoritiesActionContract";
import type { AuthoritiesOperationInput, AuthoritiesRuntimeFile, AuthoritiesRuntimeResult } from "mike/shared/runtime/authoritiesRuntime.mjs";

const verifiedDrafts = new WeakMap<object, AuthoritiesDraft>();
export function draft(value: unknown) {
  if (value && typeof value === "object") {
    const cached = verifiedDrafts.get(value);
    if (cached) return cached;
  }
  const decoded = decodeAuthoritiesDraft({ ...(value as object),
    ledger: (value as { ledger?: unknown })?.ledger ?? null }) ??
    reject(400, "Authorities draft is invalid");
  if (value && typeof value === "object") verifiedDrafts.set(value, decoded);
  verifiedDrafts.set(decoded, decoded);
  return decoded;
}

export function json(value: unknown, label: string) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); }
  catch { return reject(400, `${label} must be JSON`); }
}

function initialSettings(value: unknown) {
  return value === undefined ? undefined : decodeAuthoritiesInitialSettings(
    typeof value === "string" ? json(value, "settings") : value,
  );
}

/** The page keeps every PDF it is handed; here a PDF is known by its hash until the page binds its kept copy. */
export const keptByPage = (filename: string, bytes: Uint8Array, sourceSha256: string, handleId: string): KeptPdf => ({
  binding: { kind: "local-file", handleId, lastSeen: { name: filename, size: bytes.length, modified: 0, sha256: sourceSha256 } } });

export const sourceBytes = (file: AuthoritiesRuntimeFile) => Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
export const value = (data: unknown): AuthoritiesRuntimeResult => ({ data });
export const fileResult = (data: unknown, files: Array<{ role: string; mimeType: string; bytes: Uint8Array; filename?: string }>): AuthoritiesRuntimeResult => ({ data, files });
/** The authority source a request's PDF is, checked once here, where the page hands the bytes over. */
export function givenSource(state: AuthoritiesDraft, role: string, bytes: Buffer) {
  const authority = Object.values(state.authorities).find(item =>
    attachedAuthoritySources(item.source).some(source => source.bindingRole === role));
  const source = authority && attachedAuthoritySources(authority.source).find(item => item.bindingRole === role);
  if (!authority || !source || sha256(bytes) !== source.sourceSha256)
    return reject(409, "The PDF no longer matches this authority source");
  return { authority, source };
}
/** The attached authority PDF `input.role` names, its bytes checked against it, and the reference it is read under. */
function authoritySource(input: AuthoritiesOperationInput) {
  const state = draft(json(input?.draft, "draft"));
  const bytes = sourceBytes(requiredSource(input)), { authority, source } = givenSource(state, String(input?.role), bytes);
  return { bytes, instrument: instrumentReading(authority), reference: { documentId: `standalone-authority:${source.sourceSha256}`,
    versionId: source.sourceSha256, sourceSha256: source.sourceSha256 } };
}
export function requiredSource(input: AuthoritiesOperationInput): AuthoritiesRuntimeFile { return input.files?.[0] ?? reject(400, "file is required"); }
export async function standaloneSource(input: AuthoritiesOperationInput): Promise<Parameters<typeof importStandaloneAuthoritiesFile>[0]> {
  const file = requiredSource(input), filename = file.filename, extension = filename.split(".").at(-1)?.toLowerCase();
  const fileType = extension === "pdf" || extension === "docx" ? extension : reject(400, "Add a PDF or Word document");
  const modified = Number(input.modified ?? file.modified);
  if (!Number.isSafeInteger(modified) || modified < 0) reject(400, "modified is invalid");
  return { filename, fileType, bytes: sourceBytes(file), modified };
}
/** Each operation reads the local stores through handles it keeps until it ends (legalDataPath.ts withSqliteRun). */
export function inRuns<T extends Record<string, (...args: any[]) => Promise<unknown>>>(operations: T): T {
  return Object.fromEntries(Object.entries(operations).map(([name, operation]) =>
    [name, (...args: unknown[]) => withSqliteRun(() => operation(...args))])) as T;
}
export type OperationContext = { signal: AbortSignal; progress?: (message: string) => void; quoteProgress?: (value: unknown) => void;
  /** Gathering's steps as it makes them, for a host that applies each as it comes. */
  sourceProgress?: (value: unknown) => void };
export async function standalonePdfInput(input: AuthoritiesOperationInput) {
  const current = draft(json(input?.draft, "draft"));
  const { filename, fileType, bytes, modified } = await standaloneSource(input);
  if (!filename.trim() || filename.length > 500 || /[\u0000-\u001f\u007f]/u.test(filename) ||
      fileType !== "pdf" || bytes.subarray(0, 5).toString("ascii") !== "%PDF-") reject(400, "Add a valid PDF");
  return { current, filename, bytes, keep: async () => ({ binding: { kind: "local-file" as const, handleId: "standalone",
    lastSeen: { name: filename, size: bytes.length, modified, sha256: sha256(bytes) } } }) };
}
/** An app's AI run mode for the verifier, from the request it was sent (an app that connects models supplies one). */
type VerifierModel = (request: unknown, progress: (message: string) => void) =>
  { model: AlrModel; stats: unknown } | null;
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
/** What a host gives the operations: its source services (`services`; a book's, authoritiesBookSources.ts) and how
 *  a case the source names differently than cited is met (`citedCases`: flagged and checked, or held for the user). */
export type OperationsOptions = { services?: SourceServices; citedCases?: "resolve" | "warn";
  reviewDiscrepancies?: typeof reviewAuthoritiesDiscrepancies; verifierModel?: VerifierModel };

export function createAuthoritiesSourceOperations({ services = authoritySourceServices, citedCases = "resolve",
  reviewDiscrepancies = reviewAuthoritiesDiscrepancies, verifierModel = () => null }: OperationsOptions = {}) {
  return inRuns({
    capabilities: async () => value({ wordToPdf: wordToPdfAvailable() }),
    "quote-check": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const state = draft(json(input.draft, "draft")), files = input.files ?? [];
      const roles = json(input.roles ?? "[]", "roles");
      if (!Array.isArray(roles) || roles.length !== files.length) reject(400, "Each attached PDF needs its source role");
      const asked = json(input.excludedProviders ?? "[]", "excludedProviders");
      if (!Array.isArray(asked)) reject(400, "excludedProviders must be a list");
      // The verifier's check: each option a caller leaves out is the verifier's own (quoteVerification/verifier.ts).
      return { data: await verifyQuotations(state, { links: decodeQuoteLinks(input.links), signal: context.signal,
        attached: await attachedSourceDocuments(state, files.map((file, index) => ({ role: String(roles[index]), bytes: file.bytes })),
          context.signal, true),
        excludedProviders: (asked as unknown[]).map(String),
        ...(input.discoverPdfs === true ? { discoverPdfs: true } : {}),
        ...(input.allCitations === false ? { allCitations: false } : {}),
        quoteContext: input.quoteContext === "sentence" ? "sentence" : "passage",
        ...(input.quotations === "text" ? { quotations: "text" as const } : {}),
        compare: input.compare !== false,
        progress: (completed, total, quote) => context.quoteProgress?.({ completed, total, quote }) }) };
    },
    // A check's "[CHECKED]" workbook, in free mode or the app's AI run mode, and its results on the document's text.
    // The PDFs attached for authorities (`sources`, each with its role; one that no longer matches is left out) give a
    // decision's pinpointed link its passage.
    "verify-workbook": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const state = draft(input.draft);
      if (state.import.kind !== "document") reject(400, "The draft has no imported document.");
      const citation = input.wordCitation ?? "first";
      if (citation !== "first" && citation !== "best") reject(400, "Invalid Word citation choice.");
      const run = verifierModel(input.model, (message) => context.progress?.(message));
      const written = await verificationResults(state.import.kind === "document" ? state.import.filename : "document",
        state, input.check as QuoteVerification, { options: (input.options ?? {}) as AlrWorkbookOptions, model: run?.model,
          attached: await attachedSourceDocuments(state, (input.sources ?? []) as Array<{ role: string; bytes: Uint8Array }>,
            context.signal),
          wordCitation: citation as WordCitation, signal: context.signal, progress: (message) => context.progress?.(message) });
      return { data: { references: written.references, ...run ? { model: run.stats } : {} }, files: [
        { role: "workbook", filename: written.name, mimeType: XLSX, bytes: written.workbook },
        { role: "word", filename: "word.json", mimeType: "application/json", bytes: new TextEncoder().encode(JSON.stringify(written.word)) },
        ...written.sidecar ? [{ role: "sidecar", filename: written.sidecar.name, mimeType: "application/json",
          bytes: new TextEncoder().encode(JSON.stringify(written.sidecar.value, null, 2)) }] : []] };
    },
    // The draft's Word document (unchanged since its import) with a check's results written into it as `copy` says.
    "verify-docx": async (input: AuthoritiesOperationInput, _context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const state = draft(input.draft), file = requiredSource(input);
      const written = await writeVerifiedWordCopy(state, sourceBytes(file), input.word as WordResult, input.copy as WordCopy,
        typeof input.author === "string" && input.author.trim() ? input.author.trim().slice(0, 100) : "Beaver");
      return fileResult({ writes: written.writes, written: written.written }, [{ role: "docx",
        filename: state.import.kind === "document" ? state.import.filename : file.filename, mimeType: DOCX, bytes: written.bytes }]);
    },
    // Where each quotation stands in the PDF as the engine reads it without recognition: its page and rectangles.
    "source-quotes": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const { bytes, reference, instrument } = authoritySource(input);
      const quotes = json(input?.quotes, "quotes");
      if (!Array.isArray(quotes) || !quotes.length || quotes.length > 50 ||
          quotes.some(quote => typeof quote !== "string" || !quote || quote.length > 4_000)) reject(400, "Invalid quotations");
      const { document } = await preparePdf({ ...reference, bytes, ...AUTHORITY_PDF, instrument, signal: context.signal });
      return value(await pdfQuotePages(document, quotes as string[]));
    },
    "source-text": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const progress = context.progress;
    const { bytes, reference, instrument } = authoritySource(input);
    const pages = input?.pages === undefined ? undefined : json(input.pages, "pages");
    if (pages !== undefined && (!Array.isArray(pages) || !pages.length || pages.length > 1_000 ||
        pages.some(page => !Number.isSafeInteger(page) || page < 1))) reject(400, "Invalid PDF pages");
    if (input?.prepareOnly === "true") {
      // One recognition pass, followed page by page as "recognized/total".
      const prepared = await preparePdf({ ...reference, bytes, ...AUTHORITY_PDF, instrument,
        ocrProvider: "indra", pages, signal: context.signal, ...(progress ? { progress: (value) => {
          if (value.phase === "recognizing") progress(`${value.recognized}/${value.total}`);
        } } : {}) });
      const text = await pdfTextLayer(() => bytes, reference,
        {pdfProfile:prepared,signal:context.signal});
      return value({pages:text});
    }
    // Reading a text layer never starts recognition: it restores the source-bound preparation.
    const profile = input?.pdfProfile === undefined ? undefined
      : decodePdfProfileSelection(json(input.pdfProfile, "pdfProfile"));
    if (input?.pdfProfile !== undefined && !profile) return reject(400, "Invalid PDF profile");
    if (pages && pages.length > 16) return reject(400, "Request between 1 and 16 PDF text pages");
    const text = profile ? await pdfTextLayer(() => bytes, reference,
      { pdfProfile: profile, signal: context.signal, pages }) : [];
    return value({ pages: text });
    },
    "create": async (input: AuthoritiesOperationInput, _context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
    return value(applyAuthoritiesInitialSettings(
      createAuthoritiesDraft({ kind: "manual" }), initialSettings(input?.settings),
    ));
    },
    "import": async (input: AuthoritiesOperationInput, _context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
    const settings = initialSettings(input?.settings);
    const imported = await importStandaloneAuthoritiesFile({
      ...await standaloneSource(input), sourceMode: settings?.sourceMode, supraLinking: settings?.supraLinking,
    });
    return value(applyAuthoritiesInitialSettings(imported, settings));
    },
    "refresh": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
    const source = await standaloneSource(input);
    const current = draft(json(input?.draft, "draft"));
    const imported = current.import.kind === "document" ? current.import
      : reject(400, "Only an imported document can be refreshed");
    if (input?.replace !== "true" && imported.fileType !== source.fileType)
      reject(400, "The refreshed source type must match the imported document");
    const fresh = await importStandaloneAuthoritiesFile({
      ...source, sourceMode: current.settings.sourceMode, supraLinking: current.settings.supraLinking,
    });
    const currentInput = current.bindings[imported.bindingRole], freshInput = fresh.bindings.source;
    const currentSource = currentInput?.kind === "local-file" ? currentInput
      : reject(400, "The imported source binding is invalid");
    const freshSource = freshInput?.kind === "local-file" ? freshInput
      : reject(400, "The imported source binding is invalid");
    fresh.bindings.source = { ...freshSource, handleId: currentSource.handleId };
    return value(await refreshedAuthoritiesDraft(current, fresh, context.signal));
    },
    "action": async (input: AuthoritiesOperationInput, _context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
    const current = draft(input?.draft);
    const action = decodeAuthoritiesUserAction(input?.action);
    return value(applyAuthoritiesUserAction(current, action));
    },
    // The authorities looked up, and no PDF fetched or made: a quotation is checked against its provider's text, or a PDF
    // the user attaches. Finding sources is no step the user takes, so the draft stays at its step.
    "sources": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const current = draft(input?.draft);
      const onlyAuthorityId = input?.authorityId === undefined ? undefined : text(input.authorityId, 200);
      // A page that applies each step as it comes is given them as they are made (`sourceProgress`), as a book's
      // gathering gives them: its rows fill as each authority's source is found.
      const step = context.sourceProgress;
      const found = await resolveAuthoritySources(current, services, context.signal, onlyAuthorityId, context.progress,
        citedCases, step && ((actions) => step({ actions })));
      step?.({ actions: [], found: true });
      return value(found.stage === current.stage ? found : { ...found, stage: current.stage });
    },
    // The steps gathering made (its `sourceProgress`), applied to the draft as it is now, which stays at its step as
    // gathering's own draft does.
    "apply-actions": async (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> => {
      const current = draft(input?.draft), actions = json(input?.actions, "actions");
      if (!Array.isArray(actions) || actions.length > 1_000) reject(400, "Invalid actions");
      return value(applyGatheredActions(current, actions as AuthoritiesAction[]));
    },
    // The other citations of a citation's authority that a link given to it would carry to (authoritiesLinkPropagation.ts).
    "link-propagation": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> =>
      value(await linkPropagationTargets(draft(input?.draft), text(input?.occurrenceId), text(input?.url, 8192), context.signal)),
    // The findings as data: the passage each was read from stays with the engine that read it.
    "discrepancies": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> =>
      value((await reviewDiscrepancies(draft(input?.draft), context.signal)).map(({ citedPassage: _, ...finding }) => finding)),
    "discrepancies/actions": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const current = draft(json(input?.draft, "draft"));
      const action = decodeAuthoritiesDiscrepancyAction(json(input?.request, "request"));
      const prepared = await prepareAuthoritiesCorrection(current, action, async (imported) => {
        const source = await standaloneSource(input), binding = current.bindings[imported.bindingRole];
        if (source.fileType !== "docx" || binding?.kind !== "local-file" ||
            binding.lastSeen.sha256 !== sha256(source.bytes)) {
          reject(409, "The imported Word document changed. Refresh first.");
        }
        return { ...source, filename: imported.filename };
      }, reviewDiscrepancies, context.signal);
      if (prepared.kind === "ignored") return value(prepared.draft);
      const { bytes, draft: decided } = prepared;
      const filename = prepared.source.filename.replace(/(?: corrected)?\.docx$/iu, " corrected.docx");
      const fresh = await importStandaloneAuthoritiesFile({ filename, fileType: "docx", bytes,
        modified: 0, sourceMode: current.settings.sourceMode, supraLinking: current.settings.supraLinking });
      const state = correctedAuthoritiesDraft(decided, fresh, current.stage);
      return fileResult({ draft: state }, [{ role: "source", filename: "source.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", bytes }]);
    },
    "pdf": async (input: AuthoritiesOperationInput, _context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const { current, filename, bytes, keep } = await standalonePdfInput(input);
      if (input?.authority_id === undefined) return reject(400, "Choose the authority this PDF is for.");
      const authorityId = typeof input.authority_id === "string" ? input.authority_id
        : reject(400, "This authority no longer exists.");
      const language = (["en", "fr", "bilingual"] as const).find(value => value === input.language)
        ?? reject(400, "Choose the PDF language.");
      return value(await attachAuthorityFile(current, { authorityId, language, autoFetched: input.auto_fetched === "true",
        filename, bytes, keep }));
    },
    "pdf-authority": async (input: AuthoritiesOperationInput, _context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
    const current = draft(json(input?.draft, "draft")), file = requiredSource(input);
    return value({ authorityId: await folderPdfAuthority(current, { filename: file.filename, bytes: sourceBytes(file) },
      (authority) => authorityReferenceText(current, authority)) });
    },
  });
}
