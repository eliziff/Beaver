/** The book of authorities built from a draft: its parts attached, its front drawn, its sources' highlights prepared and
 *  the book built. Only a host that builds the book loads this (authoritiesCore.ts holds what every host shares). */
import { reject } from "./applicationError";
import { attachAuthoritiesBookPdf, applyAuthoritiesUserAction, type AuthoritiesUserAction } from "./authoritiesActions";
import { authoritiesBookFront, authorityPassageTargets, buildAuthorities, prepareAuthorityAnnotations,
  type AuthoritiesBuildInput, type StatuteText } from "./authoritiesBuild";
import { authorityStatuteText, bookSourceServices, type BookSourceServices } from "./authoritiesBookSources";
import type { KeptPdf, SourcePdfReference } from "./authoritiesCore";
import { docxToPdf, wordToPdfAvailable } from "./convert";
import { attachedAuthoritySources, type AuthoritiesDraft } from "./authoritiesDomain";
import { authoritiesSourceText, createAuthoritiesPreparation } from "./authoritiesPreparation";
import { AUTHORITY_PDF, instrumentReading, validateAuthoritiesPdf } from "./authorityPdfText";
import type { AuthoritiesBookSlot } from "mike/shared/authorities-sources.mjs";
import { openDocument } from "./sourceDocument";
import type { PdfProfileSelection } from "./documentStore";
import { sha256 } from "./hash";
import { mapBounded } from "./mapBounded";
import type { ResolvedWorkProductInput } from "./workProduct";

/** A PDF for the book itself: its cover, index or brief. */
export async function attachBookFile(current: AuthoritiesDraft, input: {
  slot: AuthoritiesBookSlot; filename: string; bytes: Buffer; keep: () => Promise<KeptPdf>;
}) {
  await validateAuthoritiesPdf(input.bytes);
  const pdf = await input.keep();
  return attachAuthoritiesBookPdf(current, { slot: input.slot }, pdf.binding,
    pdf.filename ?? input.filename, sha256(input.bytes));
}

/** The book's cover and first index page, drawn with `actions` applied to the draft. */
export async function authoritiesBookFrontPdf(current: AuthoritiesDraft, actions: readonly AuthoritiesUserAction[],
  title: string, excerptPages: Record<string, number> = {}) {
  const state = actions.reduce((state, action) => applyAuthoritiesUserAction(state, action), current);
  return authoritiesBookFront(state, title.slice(0, 300), excerptPages);
}

/** A source's highlights for review, prepared before automatic marks are saved: its passages located as a build locates
 *  them. Manual editing never depends on a successful automatic match. A host that recognizes scans in its own queue
 *  (`recognize: false`) has the source read with the recognition it has kept, never recognized here. */
export async function authorityAnnotations(state: AuthoritiesDraft, input: {
  authorityId: string; bindingRole: string; bytes: Buffer; reference?: SourcePdfReference;
  pdfProfile?: PdfProfileSelection; recognize: boolean; signal?: AbortSignal;
}) {
  const authority = state.authorities[input.authorityId];
  const source = authority && attachedAuthoritySources(authority.source).find((item) =>
    item.bindingRole === input.bindingRole);
  if (!authority || !source) return reject(400, "The authority PDF is not attached");
  const reading = input.recognize ? state
    : { ...state, settings: { ...state.settings, scannedPdfPolicy: "page-margin" as const } };
  const read = state.settings.passageMarking !== "none" && authorityPassageTargets(state, authority.id).length
    ? await authoritiesSourceText(reading)(source.bindingRole, { bytes: input.bytes,
      sourceSha256: source.sourceSha256, ...input.reference, pdfProfile: input.pdfProfile, signal: input.signal }) : {};
  input.signal?.throwIfAborted();
  return prepareAuthorityAnnotations(state, authority, source, "reading" in read ? read.reading : undefined, true);
}

/** A source a build reads, as its host holds it. */
export type AuthoritiesBuildFile = { role: string; filename: string; bytes: Buffer; sourceSha256: string;
  reference?: SourcePdfReference; pdfProfile?: PdfProfileSelection; resolved?: ResolvedWorkProductInput };

/** The draft's outputs, built from the sources the host read. Sources are read in parallel within the native document
 *  working set, so a PDF's text, passages and labels reuse its open document. */
export async function buildAuthoritiesDraft(state: AuthoritiesDraft, options: {
  title: string; workProduct: { id: string; revision: number }; files: readonly AuthoritiesBuildFile[];
  /** Roles the build names without reading them. */
  unread?: Record<string, ResolvedWorkProductInput>;
  sources?: BookSourceServices; statuteText?: StatuteText; finalPdfSource?: AuthoritiesBuildInput["finalPdfSource"];
  builder?: typeof buildAuthorities;
  signal: AbortSignal; progress?: (message: string) => void;
}) {
  const { signal, progress, files } = options;
  let preparation: ReturnType<typeof createAuthoritiesPreparation>;
  // Saved highlights for a PDF that was since replaced are the user's to review, not a server fault.
  try { preparation = createAuthoritiesPreparation(state); }
  catch (error) { return reject(409, error instanceof Error ? error.message : "Authorities could not be built"); }
  const authorityOf = new Map(preparation.authoritySources.map(({ source, authority }) => [source.bindingRole,
    { source, authority }]));
  let read = 0;
  progress?.(`Reading sources · 0 of ${files.length}`);
  const sources: NonNullable<AuthoritiesBuildInput["sources"]> = Object.fromEntries(Object.entries(options.unread ?? {})
    .map(([role, resolved]) => [role, { resolved }]));
  await mapBounded(files, async (file) => {
    signal.throwIfAborted();
    // Recognizing a scan's pages is the long part of reading one: it reports page by page.
    const recognizing = (done: number, total: number) =>
      progress?.(`Recognizing text in ${file.filename} · ${done} of ${total} page${total === 1 ? "" : "s"}`);
    const text = await preparation.prepareText(file.role, { bytes: file.bytes, sourceSha256: file.sourceSha256,
      ...file.reference, pdfProfile: file.pdfProfile, signal, progress: recognizing })
      .catch((error) => {
        if (signal.aborted) throw error;
        // A PDF whose text cannot be read still goes in the book, whole and unmarked: it was attached to be there.
        console.warn("[authorities] source text unread", { filename: file.filename,
          error: error instanceof Error ? error.message : String(error) });
        return {};
      }).finally(() => progress?.(`Reading sources · ${++read} of ${files.length}`));
    // An authority's PDF in the book is placed at its cited printed pages, read plainly where its text was not read.
    const attached = authorityOf.get(file.role);
    const plain = attached && !("reading" in text) && preparation.bookRoles.has(file.role) &&
      authorityPassageTargets(state, attached.authority.id).some(({ locatorKind }) => locatorKind === "page")
      ? await openDocument({ documentId: file.reference?.documentId ?? `standalone-authority:${file.sourceSha256}`,
        versionId: file.reference?.versionId ?? file.sourceSha256, sourceSha256: file.sourceSha256, fileType: "pdf",
        readBytes: () => file.bytes, pdfProfile: file.pdfProfile },
        { ...AUTHORITY_PDF, instrument: instrumentReading(attached.authority) }).then((document) => ({ document, plain: true }),
      (error) => { if (signal.aborted) throw error; return undefined; }) : undefined;
    sources[file.role] = { ...(preparation.byteRoles.has(file.role) ? { bytes: file.bytes } : {}),
      ...text, ...(plain && { reading: plain }), ...(file.resolved ? { resolved: file.resolved } : {}) };
  });
  const built = await (options.builder ?? buildAuthorities)({ draft: state, title: options.title,
    workProduct: options.workProduct, sources, signal, progress,
    statuteText: options.statuteText ?? ((authority, abort) => authorityStatuteText(state, authority, options.sources ?? bookSourceServices, abort)),
    ...(options.finalPdfSource ? { finalPdfSource: options.finalPdfSource }
      : wordToPdfAvailable() ? { finalPdfSource: async (bytes: Uint8Array) => docxToPdf(Buffer.from(bytes)) } : {}),
  }).catch((error) => {
    if (signal.aborted) throw error;
    return reject(409, error instanceof Error ? error.message : "Authorities could not be built");
  });
  return { built };
}
