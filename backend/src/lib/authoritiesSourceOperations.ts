/** The Authorities operations every app shares: a draft made, imported and refreshed, its sources found and its PDFs
 *  attached, its quotations checked and the verifier's workbook and Word copy written. The book of authorities' own
 *  operations are authoritiesOperations.ts's, which an app that builds no book (the ALR Quote Verifier) never loads. */
import { decodePdfProfileSelection } from "./documentStore";
import { pdfTextLayer, preparePdf } from "./sourceDocument";
import { AUTHORITY_PDF, applyAuthoritiesInitialSettings, applyAuthoritiesUserAction, applyGatheredActions,
  attachAuthorityFile, attachedAuthoritySources, createAuthoritiesDraft, decodeAuthoritiesDiscrepancyAction,
  decodeAuthoritiesDraft, decodeAuthoritiesInitialSettings, decodeAuthoritiesUserAction, folderPdfAuthority,
  instrumentReading, standaloneReference, text, type AuthoritiesAction, type AuthoritiesDraft, type KeptPdf } from "./authoritiesDraft";
import { pdfQuotePages } from "./pdfQuotes";
import { wordToPdfAvailable } from "./convert";
import { reject } from "./applicationError";
import { correctedAuthoritiesDraft, importStandaloneAuthoritiesFile, refreshedAuthoritiesDraft } from "./authoritiesImport";
import { authorityReferenceText, authoritySourceServices, linkPropagationTargets, prepareAuthoritiesCorrection,
  resolveAuthoritySources, reviewAuthoritiesDiscrepancies, type SourceServices } from "./authoritiesSources";
import { sha256 } from "./hash";
import { bytesToUtf8 } from "mike/shared/bytes.mjs";
import type { BookSourceServices } from "./authoritiesBook";
import { decodeQuoteLinks } from "./quoteCheck";
import { attachedSourceDocuments, verifyQuotations } from "./quoteVerification/verifier";
import type { AlrModel } from "./quoteVerification/checkedWorkbook";
import { withSqliteRun } from "./legalDataPath";
import type { AuthoritiesOperationInput, AuthoritiesRuntimeFile, AuthoritiesRuntimeResult } from "mike/shared/runtime/authoritiesRuntime.mjs";

const verifiedDrafts = new WeakMap<object, AuthoritiesDraft>();
export function draft(value: unknown) {
  const parsed = typeof value === "string" ? json(value, "draft") : value;
  if (parsed && typeof parsed === "object") {
    const cached = verifiedDrafts.get(parsed);
    if (cached) return cached;
  }
  const decoded = decodeAuthoritiesDraft(parsed) ?? reject(400, "Authorities draft is invalid");
  if (parsed && typeof parsed === "object") verifiedDrafts.set(parsed, decoded);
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

export const sourceBytes = (file: AuthoritiesRuntimeFile) => file.bytes;
/** The authority source a request's PDF is, checked once here, where the page hands the bytes over. */
function givenSource(state: AuthoritiesDraft, role: string, bytes: Uint8Array) {
  const authority = Object.values(state.authorities).find(item =>
    attachedAuthoritySources(item.source).some(source => source.bindingRole === role));
  const source = authority && attachedAuthoritySources(authority.source).find(item => item.bindingRole === role);
  if (!authority || !source || sha256(bytes) !== source.sourceSha256)
    return reject(409, "The PDF no longer matches this authority source");
  return { authority, source };
}
/** The attached authority PDF `role` names, its bytes checked against it, and the reference it is read under. */
export function attachedInput(input: AuthoritiesOperationInput, roleKey: "role" | "bindingRole" = "role") {
  const state = draft(input?.draft), role = String(input?.[roleKey]), bytes = sourceBytes(requiredSource(input));
  const { authority, source } = givenSource(state, role, bytes);
  return { state, role, bytes, authority, source, instrument: instrumentReading(authority),
    reference: standaloneReference(source.sourceSha256) };
}
export function requiredSource(input: AuthoritiesOperationInput): AuthoritiesRuntimeFile { return input.files?.[0] ?? reject(400, "file is required"); }
async function standaloneSource(input: AuthoritiesOperationInput): Promise<Parameters<typeof importStandaloneAuthoritiesFile>[0]> {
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
  const current = draft(input?.draft);
  const { filename, fileType, bytes, modified } = await standaloneSource(input);
  if (!filename.trim() || filename.length > 500 || /[\u0000-\u001f\u007f]/u.test(filename) ||
      fileType !== "pdf" || bytesToUtf8(bytes.subarray(0, 5)) !== "%PDF-") reject(400, "Add a valid PDF");
  return { current, filename, bytes, keep: async () => ({ binding: { kind: "local-file" as const, handleId: "standalone",
    lastSeen: { name: filename, size: bytes.length, modified, sha256: sha256(bytes) } } }) };
}
/** An app's AI run mode for the verifier, from the request it was sent (an app that connects models supplies one). */
type VerifierModel = (request: unknown, progress: (message: string) => void) =>
  { model: AlrModel; stats: unknown } | null;
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
/** What a host gives the operations: its source services (`services`; a book's, authoritiesBookSources.ts) and how
 *  a case the source names differently than cited is met (`citedCases`: flagged and checked, or held for the user). */
export type OperationsOptions = { services?: SourceServices | BookSourceServices; citedCases?: "resolve" | "warn";
  reviewDiscrepancies?: typeof reviewAuthoritiesDiscrepancies; verifierModel?: VerifierModel };

export function createAuthoritiesSourceOperations({ services = authoritySourceServices, citedCases = "resolve",
  reviewDiscrepancies = reviewAuthoritiesDiscrepancies }: OperationsOptions = {}) {
  return inRuns({
    capabilities: async () => ({ data: { wordToPdf: wordToPdfAvailable() } }),
    "quote-check": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const state = draft(input.draft), files = input.files ?? [];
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
    "source-quotes": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const { bytes, reference, instrument } = attachedInput(input);
      const quotes = json(input?.quotes, "quotes");
      if (!Array.isArray(quotes) || !quotes.length || quotes.length > 50 ||
          quotes.some(quote => typeof quote !== "string" || !quote || quote.length > 4_000)) reject(400, "Invalid quotations");
      const { document } = await preparePdf({ ...reference, bytes, ...AUTHORITY_PDF, instrument, signal: context.signal });
      return { data: await pdfQuotePages(document, quotes as string[]) };
    },
    "source-text": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const progress = context.progress, { bytes, reference, instrument } = attachedInput(input);
      const pages = input?.pages === undefined ? undefined : json(input.pages, "pages");
      if (pages !== undefined && (!Array.isArray(pages) || !pages.length || pages.length > 1_000 ||
          pages.some(page => !Number.isSafeInteger(page) || page < 1))) reject(400, "Invalid PDF pages");
      if (input?.prepareOnly === "true") {
        // One recognition pass, followed page by page as "recognized/total".
        const prepared = await preparePdf({ ...reference, bytes, ...AUTHORITY_PDF, instrument,
          ocrProvider: "indra", pages, signal: context.signal, ...(progress ? { progress: (value) => {
            if (value.phase === "recognizing") progress(`${value.recognized}/${value.total}`);
          } } : {}) });
        return { data: { pages: await pdfTextLayer(() => bytes, reference, { pdfProfile: prepared, signal: context.signal }) } };
      }
      // Reading a text layer never starts recognition: it restores the source-bound preparation.
      const profile = input?.pdfProfile === undefined ? undefined
        : decodePdfProfileSelection(json(input.pdfProfile, "pdfProfile"));
      if (input?.pdfProfile !== undefined && !profile) return reject(400, "Invalid PDF profile");
      if (pages && pages.length > 16) return reject(400, "Request between 1 and 16 PDF text pages");
      return { data: { pages: profile ? await pdfTextLayer(() => bytes, reference, { pdfProfile: profile, signal: context.signal, pages }) : [] } };
    },
    "create": async (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> =>
      ({ data: applyAuthoritiesInitialSettings(createAuthoritiesDraft({ kind: "manual" }), initialSettings(input?.settings)) }),
    "import": async (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> => {
      const settings = initialSettings(input?.settings);
      return { data: applyAuthoritiesInitialSettings(await importStandaloneAuthoritiesFile({
        ...await standaloneSource(input), sourceMode: settings?.sourceMode, supraLinking: settings?.supraLinking,
      }), settings) };
    },
    "refresh": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const source = await standaloneSource(input), current = draft(input?.draft);
      const imported = current.import.kind === "document" ? current.import : reject(400, "Only an imported document can be refreshed");
      if (input?.replace !== "true" && imported.fileType !== source.fileType)
        reject(400, "The refreshed source type must match the imported document");
      const fresh = await importStandaloneAuthoritiesFile({
        ...source, sourceMode: current.settings.sourceMode, supraLinking: current.settings.supraLinking,
      });
      const currentInput = current.bindings[imported.bindingRole], freshInput = fresh.bindings.source;
      if (currentInput?.kind !== "local-file" || freshInput?.kind !== "local-file")
        return reject(400, "The imported source binding is invalid");
      fresh.bindings.source = { ...freshInput, handleId: currentInput.handleId };
      return { data: await refreshedAuthoritiesDraft(current, fresh, context.signal) };
    },
    "action": async (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> =>
      ({ data: applyAuthoritiesUserAction(draft(input?.draft), decodeAuthoritiesUserAction(input?.action)) }),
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
      return { data: found.stage === current.stage ? found : { ...found, stage: current.stage } };
    },
    // The steps gathering made (its `sourceProgress`), applied to the draft as it is now, which stays at its step as
    // gathering's own draft does.
    "apply-actions": async (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> => {
      const current = draft(input?.draft), actions = json(input?.actions, "actions");
      if (!Array.isArray(actions) || actions.length > 1_000) reject(400, "Invalid actions");
      return { data: applyGatheredActions(current, actions as AuthoritiesAction[]) };
    },
    // The other citations of a citation's authority that a link given to it would carry to (authoritiesLinkPropagation.ts).
    "link-propagation": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> =>
      ({ data: await linkPropagationTargets(draft(input?.draft), text(input?.occurrenceId), text(input?.url, 8192), context.signal) }),
    // The findings as data: the passage each was read from stays with the engine that read it.
    "discrepancies": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> =>
      ({ data: (await reviewDiscrepancies(draft(input?.draft), context.signal)).map(({ citedPassage: _, ...finding }) => finding) }),
    "discrepancies/actions": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const current = draft(input?.draft);
      const action = decodeAuthoritiesDiscrepancyAction(json(input?.request, "request"));
      const prepared = await prepareAuthoritiesCorrection(current, action, async (imported) => {
        const source = await standaloneSource(input), binding = current.bindings[imported.bindingRole];
        if (source.fileType !== "docx" || binding?.kind !== "local-file" ||
            binding.lastSeen.sha256 !== sha256(source.bytes)) {
          reject(409, "The imported Word document changed. Refresh first.");
        }
        return { ...source, filename: imported.filename };
      }, reviewDiscrepancies, context.signal);
      if (prepared.kind === "ignored") return { data: prepared.draft };
      const { bytes, draft: decided } = prepared;
      const filename = prepared.source.filename.replace(/(?: corrected)?\.docx$/iu, " corrected.docx");
      const fresh = await importStandaloneAuthoritiesFile({ filename, fileType: "docx", bytes,
        modified: 0, sourceMode: current.settings.sourceMode, supraLinking: current.settings.supraLinking });
      return { data: { draft: correctedAuthoritiesDraft(decided, fresh, current.stage) }, files: [{ role: "source", filename: "source.docx",
        mimeType: DOCX, bytes }] };
    },
    "pdf": async (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> => {
      const { current, filename, bytes, keep } = await standalonePdfInput(input);
      if (input?.authority_id === undefined) return reject(400, "Choose the authority this PDF is for.");
      const authorityId = typeof input.authority_id === "string" ? input.authority_id
        : reject(400, "This authority no longer exists.");
      const language = (["en", "fr", "bilingual"] as const).find(value => value === input.language)
        ?? reject(400, "Choose the PDF language.");
      return { data: await attachAuthorityFile(current, { authorityId, language, autoFetched: input.auto_fetched === "true",
        filename, bytes, keep }) };
    },
    "pdf-authority": async (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> => {
      const current = draft(input?.draft), file = requiredSource(input);
      return { data: { authorityId: await folderPdfAuthority(current, { filename: file.filename, bytes: sourceBytes(file) },
        (authority) => authorityReferenceText(current, authority)) } };
    },
  });
}
