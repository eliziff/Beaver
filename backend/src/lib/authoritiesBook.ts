import {
  AUTHORITY_PDF,
  applyAuthoritiesUserAction,
  attachedAuthoritySources,
  authorityBytesRequired,
  authoritySourceRequirement,
  bilingualEnactmentRequired,
  authoritiesProfile,
  authorityCitationForms,
  bindingExpectedSha256,
  editAuthoritiesDraft,
  attachSourceAction,
  attachAuthoritiesBookPdf,
  hasPrintedParagraphLocator,
  instrumentReading,
  locatorLabel,
  pageReading,
  sourcePageLabels,
  standaloneReference,
  validateAuthoritiesPdf,
  type AttachedAuthoritySource,
  type AuthoritiesAction,
  type AuthoritiesBuildSettings,
  type AuthoritiesUserAction,
  type AuthorityIdentity,
  type KeptPdf,
  type PageReading,
  type SourcePdfReference,
} from "./authoritiesDraft";
import {
  authorityReferenceText,
  authoritySourceServices,
  canliiHandoffs,
  footnotePropositions,
  lookUpAuthorities,
  markedQuotations,
  singleSourceFootnote,
  type ResolvedSource,
} from "./authoritiesSources";
import { sha256, canonicalJson, canonicalJsonSha256 } from "./hash";
import { structureNative, type NativeDocument } from "./structureNative";
import { authorityCitation, authorityCitations, authorityProcedure, tabNumber, tabReference } from "mike/shared/authorities-order.mjs";
import { authoritiesBookPdfs, authorityReproducedInBook, authorityTabbed, freeDatabaseCase, authoritiesBriefPdf, authorityExcerpt, authoritySourceUrl, courtExtract, excerptContext, STATUTE_EXCERPT_PAGES, authoritiesInputPlan, type AuthoritiesBoundPdf, type AuthoritiesBookSlot } from "mike/shared/authorities-sources.mjs";
import { annotationSetForSource, emptyAnnotationSet } from "mike/shared/pdf-annotations.mjs";
import { ApplicationError, reject } from "./applicationError";
import { openDocument, preparePdf, type PdfPreparationProgress } from "./sourceDocument";
type Prepared = Awaited<ReturnType<typeof preparePdf>>;
import { stableA2AJSourceId } from "./legalSources/a2aj";
import { mapBounded } from "./mapBounded";
import { legislationPdfUrl, publisherOpenUrl, publisherPdfCandidate } from "./legalSourcePresentation";
import { publisherOriginalUrls, PublisherDownloadFailure, type ProviderOriginalPdfRequest } from "./publisherOriginal";
import { asBytes, concatBytes, utf8ToBytes } from "mike/shared/bytes.mjs";
import { docxToPdf, wordToPdfAvailable } from "./convert";
import type { AuthoritiesOutputRole, AuthoritiesBuildReceipt, AuthoritiesDraft, AuthorityOccurrence } from "mike/shared/authorities-contract.d.ts";
import type { BookPart } from "mike/shared/engine-types/BookPart";
import type { DocxAuthorityMark } from "mike/shared/engine-types/DocxAuthorityMark";
import type { WorkProductBuildReceipt, ResolvedWorkProductInput, WorkProductInput } from "./workProduct";
import type { FinalLink } from "mike/shared/engine-types/FinalLink";
import type { PassageGeometry } from "mike/shared/engine-types/PassageGeometry";
import type { BookRow } from "mike/shared/engine-types/BookRow";
import type { PaperCover } from "mike/shared/engine-types/PaperCover";
import type { OutlineEntry } from "mike/shared/engine-types/OutlineEntry";
import type { PassageTarget } from "mike/shared/engine-types/PassageTarget";
import type { PdfProfileSelection } from "./documentStore";

export async function authorityPdfOutline(input: {
  bytes: Uint8Array; documentId?: string; versionId?: string; sourceSha256?: string;
  pdfProfile?: PdfProfileSelection; instrument?: boolean; signal?: AbortSignal;
}) {
  const reference = standaloneReference(input.sourceSha256 ?? sha256(input.bytes), input);
  // Recognized text already retained for the source is read too; nothing new is recognized.
  const prepared = await preparePdf({ ...reference, bytes: input.bytes, signal: input.signal, instrument: input.instrument,
    ...(input.pdfProfile ? { pdfProfile: input.pdfProfile } : AUTHORITY_PDF) });
  return structureNative().documentOutline(prepared.document)
    .flatMap(({ title, ...entry }) => entry.kind === "heading" && title ? [{ ...entry, title }] : []);
}

/** A source PDF as a build reads it: the document its text and passages are read from, recognized as the scan setting
 *  asks; where only some of its pages were recognized, those pages and the unrecognized reading of the rest. Null for
 *  a PDF without pages. */
type AuthorityPdfReading = { document: NativeDocument; native?: NativeDocument; recognizedPages?: number[] };

export async function authorityPdfReading(input: {
  bytes: Uint8Array;
  citations?: string[];
  documentId?: string;
  versionId?: string;
  sourceSha256?: string;
  pdfProfile?: PdfProfileSelection;
  /** The PDF is an instrument (`instrumentReading`). */
  instrument?: boolean;
  /** Provision locators and instrument for single-pass outline-guided sparse extraction. */
  targetLocators?: string[];
  targetInstrument?: string;
  /** The passages a cited-pages scan setting recognizes the pages of. */
  ocrTargets?: PassageTarget[];
  scannedPdfPolicy?: AuthoritiesBuildSettings["scannedPdfPolicy"];
  /** Pages recognized so far, of those this pass reads. */
  progress?: (recognized: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<AuthorityPdfReading | null> {
  const reference = standaloneReference(input.sourceSha256 ?? sha256(input.bytes), input);
  const policy = input.scannedPdfPolicy ?? "page-margin";
  const targets = input.ocrTargets ?? [];
  const options = { ...reference, bytes: input.bytes, instrument: input.instrument, signal: input.signal };
  // A recognized reading is the same reading (AUTHORITY_PDF) with its scanned pages recognized.
  const recognition = { ...options, ...AUTHORITY_PDF,
    ...(input.progress && { progress: (step: PdfPreparationProgress) => {
      if (step.phase === "recognizing") input.progress!(step.recognized, step.total);
    } }) };
  // Inspection never opts a newly uploaded source into recognition. Existing OCR
  // artifacts, including partial OCR, remain usable without expanding coverage. Read as its page numbers were
  // (AUTHORITY_PDF), so that one parse serves both.
  const retained = input.pdfProfile;
  const native = await preparePdf({ ...options, ...(retained ? { pdfProfile: retained } : AUTHORITY_PDF),
    ...(input.targetLocators?.length && { targetLocators: input.targetLocators,
      ...(input.targetInstrument && { targetInstrument: input.targetInstrument }) }) });
  // A retained preparation of another kind of reading (one not read as an instrument) names none of this one's.
  if (retained && retained.profile.profile === native.profile.profile && native.cacheKey !== retained.cacheKey)
    throw new Error("Prepared authority PDF profile changed.");
  if (!native.pageCount) return null;
  const citations = input.citations ?? [];
  let recognized = native;
  let recognizedPages: Set<number> | undefined;
  if (policy === "full" && !native.profile.ocr && native.pagesNeedingOcr.length) {
    recognized = await preparePdf({ ...recognition, ocrProvider: "indra" });
  } else if (policy === "cited-pages") {
    if (targets.length && targets.every(({ locatorKind }) => locatorKind === "page")) {
      // Each pinpoint's PDF pages, zero-based, by the page map of the PDF as `prepared` reads it.
      const locate = (prepared: Prepared) => structureNative().pdfPrintedPages(prepared.document,
        citations, targets.map(target => target.locator)).map(pages => pages.map(page => page - 1));
      let located = locate(native);
      // Cited-page OCR is explicitly requested: establish the reporter offset
      // before resolving its pinpoints, retaining the anchor in the partial pass.
      const openingPages = structureNative().reporterStartPages(citations).length && located.some((pages) => !pages.length)
        ? [1, 2, 3].filter((page) => page <= native.pageCount && recognized.pagesNeedingOcr.includes(page - 1))
        : [];
      if (openingPages.length) {
        recognized = await preparePdf({ ...recognition, ocrProvider: "indra", pages: [...openingPages] });
        located = locate(recognized);
      }
      // A pinpoint no known printed page answers to is read from the whole scan, as a
      // paragraph is below; a PDF with no scanned pages needs no recognition either way.
      if (located.every(pages => pages.length)) {
        recognizedPages = new Set([...located.flat(), ...(retained?.profile.ocr ? native.ocrRoutedPages : [])]);
        openingPages.forEach(page => recognizedPages!.add(page - 1));
      }
    } else if (!targets.length || native.pagesNeedingOcr.length && (await structureNative().pdfPassageGeometry(
      native.document, targets, citations)).targets.every(({ status }) => status === "found")) recognizedPages = new Set();
    // A paragraph or section is placed in the text layer first; one it cannot place may be on a scan, which cannot be
    // located until the scan is read. This fallback is disclosed beside the cited-pages option in the UI.
    if (!native.profile.ocr && recognized.pagesNeedingOcr.some(index => !recognizedPages || recognizedPages.has(index)))
      recognized = await preparePdf({ ...recognition,
      // Recognized pages are held zero-based for indexing; the engine numbers them from one.
      ocrProvider: "indra", ...(recognizedPages
        ? { pages: [...recognizedPages].map((index) => index + 1).sort((a, b) => a - b) } : {}) });
  }
  input.signal?.throwIfAborted();
  return { document: recognized.document, ...(recognizedPages && recognized !== native
    ? { native: native.document, recognizedPages: [...recognizedPages] } : {}) };
}

/** How the book of authorities reads its sources' PDFs. Only a host that builds the book loads this. */

type ReadInput = Parameters<typeof authorityPdfReading>[0];

/** How a draft reads its sources' PDFs: an authority's as its document, the brief's or filing's as its pages' text
 *  and the citations placed on them. */
function sourceReading(draft: AuthoritiesDraft,
  readPdf: typeof authorityPdfReading = authorityPdfReading) {
  const plan = authoritiesInputPlan(draft, authoritiesProfile(draft.settings.profileId).requirements);
  /** All that reading a role's PDF takes besides its bytes. */
  const request = (role: string) => {
    const authority = plan.authoritySources.find(({ source }) => source.bindingRole === role)?.authority;
    const brief = plan.briefPdf?.bindingRole === role;
    const filing = brief || !authority && draft.import.kind === "document" &&
      draft.import.fileType === "pdf" && role === draft.import.bindingRole;
    const ocrTargets = authority ? authorityPassageTargets(draft, authority.id) : [];
    const statuteLocators = authority?.kind === "legislation"
      ? [...new Set(ocrTargets.filter((target) => target.locatorKind !== "page" && target.locatorKind !== "paragraph")
        .map((target) => target.locator))]
      : [];
    const targetInstrument = authority?.kind === "legislation" ? (authority.displayName ?? authority.name)?.trim() || undefined : undefined;
    return { authority, brief, filing,
      // The book nests each authority's own headings and sections under its tab; a final PDF
      // without bookmarks of its own is outlined by the brief's headings.
      outline: authority && plan.bookRoles.has(role) && draft.settings.bookmarks === "headings" || filing && draft.settings.finalPdf,
      text: { scannedPdfPolicy: filing ? "page-margin" as const : bookScanPolicy(draft),
        instrument: instrumentReading(authority),
        citations: authority ? authorityCitationForms(draft, authority.id) : [],
        ocrTargets,
        ...(statuteLocators.length && { targetLocators: statuteLocators, ...(targetInstrument && { targetInstrument }) }) } };
  };
  /** A role's reading as a build takes it. */
  const readText = async (role: string, input: ReadInput) => {
    input.signal?.throwIfAborted();
    const { filing, brief, text } = request(role);
    const reading = await readPdf({ ...text, ...input });
    input.signal?.throwIfAborted();
    if (!filing) return reading ? { reading } : {};
    // A brief's citations are placed by its own text, as the draft reviewed them.
    const native = structureNative(), pageTextByPage = reading ? native.pdfPageTexts(reading.document) : [];
    const targets = !brief ? authorityFilingTargets(draft) : draft.settings.linkTabs || draft.settings.linkPinpoints
      ? authorityFilingTargets(draft, pageTextByPage) : [];
    const passageGeometry = reading && targets.length
      ? await native.pdfPassageGeometry(reading.document, targets, []) : undefined;
    return { pageTextByPage, ...(passageGeometry ? { passageGeometry } : {}) };
  };
  return { plan, request, readText };
}

/** A role's reading as a build takes it, asking nothing of other sources. */
export const authoritiesSourceText = (draft: AuthoritiesDraft) => sourceReading(draft).readText;

/** Same role decisions and reading for Library and standalone. */
export function createAuthoritiesPreparation(draft: AuthoritiesDraft,
  readers?: { reading?: typeof authorityPdfReading; outline?: typeof authorityPdfOutline }) {
  const { plan, request, readText } = sourceReading(draft, readers?.reading);
  const textRoles = authoritiesTextRoles(draft);
  return { ...plan, textRoles,
    async prepareText(role: string, input: ReadInput) {
      input.signal?.throwIfAborted();
      const { outline: outlined, text } = request(role);
      const outline = outlined ? await (readers?.outline ?? authorityPdfOutline)({ ...input, instrument: text.instrument }).catch((error) => {
        if (input.signal?.aborted) throw error;
        return [];
      }) : [];
      return { ...(textRoles.has(role) ? await readText(role, input) : {}),
        ...(outline.length ? { outline } : {}) };
    },
  };
}


/** The book of authorities' sources: every app's lookups (authoritiesSourceResolution.ts), then each authority's PDF
 *  fetched from its publisher or, where there is none, typeset from its provider's text to stand in the book, kept by
 *  the host and attached with its page count and printed page numbers. Only a host that builds a book loads this: a PDF
 *  typeset from a provider's text is never a source anything is checked against. */

export const bookSourceServices = {
  ...authoritySourceServices,
  download: undefined as ((input: ProviderOriginalPdfRequest, signal?: AbortSignal) =>
    Promise<{ bytes: Uint8Array; sourceSha256: string; url: string } | null>) | undefined,
  /** A publisher's original the host has kept, by the address it was fetched at; never fetched here. */
  stored: undefined as ((url: string) => Promise<Uint8Array | null>) | undefined,
  /** A PDF typeset from a provider's text: it stands in the book for an original there is none of. */
  render: undefined as ReturnType<typeof structureNative>["renderSourcePdf"] | undefined,
};
export type BookSourceServices = typeof bookSourceServices;

const safeFilename = (value: string, fallback: string, max: number) =>
  value.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "-").replace(/[. ]+$/u, "").slice(0, max) || fallback;
const pdfFilename = (value: string) => `${safeFilename(value, "Authority", 180)}.pdf`;

type PreparedAuthoritySource = {
  authorityId: string;
  filename: string;
  bytes: Uint8Array;
  sourceSha256: string;
  sourceUrl: string | null;
  origin: "original" | "reconstructed";
  language: "en" | "fr" | "bilingual";
  pageCount?: number;
  reading: PageReading;
};

/** A single-authority retry asks again for a publisher PDF or for a lookup that went unanswered. */
const retryableAuthoritySource = (draft: AuthoritiesDraft, id: string) =>
  !!draft.authorities[id]?.sourceVerificationUrl || !!draft.authorities[id]?.sourceLookupFailure;

/** The first original the host has kept at one of a publisher's addresses: its store is read, nothing is fetched. */
async function keptOriginal(urls: string[], stored: (url: string) => Promise<Uint8Array | null>) {
  for (const url of urls) {
    const kept = await stored(url);
    if (kept) { const bytes = asBytes(kept); return { bytes, sourceSha256: sha256(bytes), url }; }
  }
  return null;
}

/** A reopened draft's decisions rebuilt from text because their publisher blocked the original, each
 *  given the original the host has kept since: the host's store is read, nothing is fetched. */
async function keptOriginals(initial: AuthoritiesDraft, sources: BookSourceServices) {
  const editor = editAuthoritiesDraft(initial), attachments: PreparedAuthoritySource[] = [];
  for (const id of initial.authorityOrder) {
    const authority = initial.authorities[id], rebuilt = attachedAuthoritySources(authority.source);
    if (!sources.stored || !authority.sourceVerificationUrl || !rebuilt.length ||
        rebuilt.some(({ origin }) => origin !== "reconstructed")) continue;
    let found = false;
    for (const source of rebuilt) {
      const kept = await keptOriginal(publisherOriginalUrls(source.sourceUrl ?? authority.sourceIdentity?.externalUrl,
        authority.sourceVerificationUrl), (url) => sources.stored!(url).catch(() => null));
      if (!kept) continue;
      attachments.push({ authorityId: id, filename: source.filename, bytes: kept.bytes, sourceSha256: kept.sourceSha256,
        sourceUrl: kept.url, origin: "original", language: source.language, reading: pageReading(editor.draft, id) });
      found = true;
    }
    if (found) editor.apply({ type: "set-source-verification", authorityId: id, pageUrl: null });
  }
  return { actions: editor.taken(), draft: editor.result(), attachments };
}

/** What gathering decides, step by step (resolveAuthoritiesSources' `report`). */
type GatheringReport = (step: { actions: AuthoritiesAction[] } | { attachment: PreparedAuthoritySource }) => void;

/** Resolves canonical identities and prepares source bytes. `warn` flags a different case while retaining
 *  the cited source for quotation checks; `resolve` waits for the user's choice and looks for the named case. */
export async function resolveAuthoritiesSources(
  initial: AuthoritiesDraft, sources: BookSourceServices = bookSourceServices,
  signal?: AbortSignal,
  onlyAuthorityId?: string,
  progress?: (message: string) => void,
  keptOnly = false,
  citedCases: "resolve" | "warn" = "resolve",
  // What gathering decides, as it decides it: the lookups' actions once they are done, each source as soon as it is
  // here (one language of a bilingual pair with the other, at the end, as they become one), then the closing actions.
  // Applied in order to the draft given, they make the draft returned, its attachments attached.
  report?: GatheringReport,
) {
  if (keptOnly) {
    const kept = await keptOriginals(initial, sources);
    report?.({ actions: kept.actions });
    for (const attachment of kept.attachments) report?.({ attachment });
    return kept;
  }
  if (onlyAuthorityId && !retryableAuthoritySource(initial, onlyAuthorityId))
    throw new ApplicationError(409, "This authority has nothing to retry.");
  const attachments: PreparedAuthoritySource[] = [];
  const reconstruct = !!sources.render && initial.settings.sourceMode !== "manual-originals";
  const originals = initial.settings.sourceMode !== "render";
  const requirements = authoritiesProfile(initial.settings.profileId).requirements;
  const needsPdf = authorityBytesRequired(initial, requirements);
  // Resolution fetches every source a filing could want, whatever this court
  // enforces at build time; an attached PDF is final but for a missing language, and for a
  // rebuild from text whose publisher blocked the original, which a retry asks for again.
  const owed = { completeBookSources: true,
    bilingualEnactments: !!requirements?.bilingualEnactments };
  const { editor, draft, retrying, resolvedSources } = await lookUpAuthorities(initial, sources, signal, onlyAuthorityId,
    progress, citedCases, (draft, authority, id) => (!!onlyAuthorityId || !authority.sourceVerificationUrl) &&
      (!!authoritySourceRequirement(draft, authority, owed) || onlyAuthorityId === id && !!authority.sourceVerificationUrl),
    report && ((actions) => report({ actions })));
  const textOnly = !!draft.settings.sourceText, lookups = { editor, draft, retrying, resolvedSources };
  report?.({ actions: editor.taken() });
  const reported = new Set<PreparedAuthoritySource>();
  const finish = () => {
    report?.({ actions: editor.taken() });
    for (const attachment of attachments) if (!reported.has(attachment)) report?.({ attachment });
    return { draft: editor.result(), attachments };
  };
  if (!needsPdf) {
    if (textOnly) canliiHandoffs(lookups, new Set());
    return finish();
  }
  const unique = new Map<string, { authorityId: string; authority: AuthorityIdentity;
    source: ResolvedSource }>();
  for (const id of draft.authorityOrder) {
    const authority = draft.authorities[id], identity = authority?.sourceIdentity;
    const source = identity ? resolvedSources.get(identity.stableSourceId) : undefined;
    if (authority && ["resolved", "attached"].includes(authority.source.kind) && source &&
        !unique.has(identity!.stableSourceId)) {
      unique.set(identity!.stableSourceId, { authorityId: id, authority, source });
    }
  }
  const languageSources = (await mapBounded([...unique.values()], async (item) => {
    const { authority, source } = item;
    const existing = new Set(attachedAuthoritySources(authority.source)
      .map(({ language }) => language));
    if (!bilingualEnactmentRequired({ kind: authority.kind,
      citation: source.citation || authority.citation }, requirements)) return [{ ...item,
        paired: false }];
    const language = source.language === "en" ? "fr" : "en";
    let companion: ResolvedSource | null = null;
    for (const citation of [source.citation, source.alternateCitation].filter(
      (value): value is string => !!value?.trim())) try {
      const resolved = await sources.resolve(citation, "legislation", signal, language);
      if (resolved?.language === language) { companion = resolved; break; }
    } catch { signal?.throwIfAborted(); }
    const documents = companion ? [source, companion].sort((left, right) =>
      left.language === "en" ? -1 : right.language === "en" ? 1 : 0) : [source];
    return documents.filter(({ language: found }) => !existing.has(found))
      .map((document) => ({ ...item, source: document,
        paired: documents.length === 2 || existing.size > 0 }));
  })).flat();
  const locations = (source: ResolvedSource) => ({ pdfUrl: source.verifiedPdf?.url ?? null, sourceUrl: source.publisherUrl ?? null });
  // A publisher that blocked the downloader, or a download service that refused this page, is not
  // asked again in this run.
  const blockedPublishers = new Map<string, PublisherDownloadFailure["reason"]>();
  let started = 0;
  const prepareSource = async (item: typeof languageSources[number]) => {
    signal?.throwIfAborted();
    const { authority, source } = item;
    const { pdfUrl, sourceUrl } = locations(source);
    started += 1;
    progress?.(`Fetching ${source.name ?? source.citation} · ${started} of ${languageSources.length}`);
    const provider = source.provider ?? "a2aj";
    let publisher: string | undefined;
    let original: Awaited<ReturnType<NonNullable<BookSourceServices["download"]>>> | undefined;
    let stopped: { url: string; reason: PublisherDownloadFailure["reason"] } | undefined;
    // A statute comes as its official PDF wherever its jurisdiction publishes one, as a decision
    // does; one published only as web pages is rebuilt from its text.
    const takesOriginal = authority.kind !== "legislation" || !!(pdfUrl ??
      (sourceUrl && (publisherPdfCandidate(sourceUrl) ?? legislationPdfUrl(sourceUrl))));
    if (originals && takesOriginal && (pdfUrl || sourceUrl)) try {
      publisher = new URL(sourceUrl ?? pdfUrl!).origin;
      const held = blockedPublishers.get(publisher);
      if (held) throw new PublisherDownloadFailure(sourceUrl ?? pdfUrl!, held);
      original = await sources.download?.({ provider,
        identity: source.identity ?? stableA2AJSourceId(source), sourceUrl, pdfUrl,
        source: { provider, id: source.citation, kind: authority.kind as "case" | "legislation",
          citation: source.citation, alternateCitation: source.alternateCitation,
          title: source.name, date: source.date, collection: source.dataset,
          language: source.language, url: source.url },
        filename: pdfFilename(source.name ?? source.citation), title: source.name,
        version: source.date }, signal) ?? undefined;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PublisherDownloadFailure) {
        const url = publisherOpenUrl(sourceUrl ?? error.pageUrl, error.pdfUrl ?? pdfUrl);
        if (url) stopped = { url, reason: error.reason };
        if (publisher && error.reason !== "failed") blockedPublishers.set(publisher, error.reason);
      }
    }
    // A publisher that blocked the download, now or earlier in this run, still yields the original the
    // host kept from an earlier fetch of it; the host's store is read, the publisher never asked.
    if (stopped && !original && sources.stored) try {
      const kept = await keptOriginal(publisherOriginalUrls(sourceUrl, pdfUrl), sources.stored);
      if (kept) { original = kept; stopped = undefined; }
    } catch { signal?.throwIfAborted(); }
    let reconstructed: { bytes: Uint8Array; pageCount: number } | null = null;
    const text = reconstruct && !original ? source.searchText() : "";
    if (text.trim()) try {
      progress?.(`Rendering ${source.name ?? source.citation} · ${started} of ${languageSources.length}`);
      reconstructed = await sources.render!({ kind: authority.kind,
        name: source.name, citation: source.citation, text,
        provider: (source.provider ?? "a2aj") === "a2aj" ? "A2AJ" : source.provider,
        retrieved: new Date().toISOString().slice(0, 10), federal: !!requirements?.federalFormatting });
    } catch { signal?.throwIfAborted(); }
    // A text rebuild stands in for the original, and the row still says why the original is not there. An original's
    // length comes with its page numbers, from the one reading of it.
    return { ...item, original, stopped, bytes: original?.bytes ?? reconstructed?.bytes,
      pageCount: !original ? reconstructed?.pageCount : undefined };
  };
  // A few publishers are fetched at once, each publisher's PDFs one after another: no site is
  // asked more often than before, and one that challenges is not asked again in this run.
  const publishers = new Map<string, number[]>();
  languageSources.forEach(({ source }, index) => {
    const { pdfUrl, sourceUrl } = locations(source);
    let key = `source:${index}`;
    try { if (sourceUrl ?? pdfUrl) key = new URL(sourceUrl ?? pdfUrl!).origin; } catch { /* its own queue */ }
    publishers.set(key, [...publishers.get(key) ?? [], index]);
  });
  type Prepared = Awaited<ReturnType<typeof prepareSource>>;
  const prepared = new Array<Prepared>(languageSources.length), early = new Map<Prepared, PreparedAuthoritySource>();
  const attachmentOf = ({ authorityId, source, paired, original, pageCount }: Prepared, bytes: Uint8Array,
    digest: string): PreparedAuthoritySource => ({ authorityId,
    filename: pdfFilename(`${source.name ?? source.citation}${paired
      ? ` (${source.language === "en" ? "English" : "French"})` : ""}`), bytes,
    sourceSha256: digest, sourceUrl: original
      ? original.url ?? source.verifiedPdf?.url ?? source.publisherUrl ?? source.url
      : source.publisherUrl ?? source.url ?? null,
    origin: original ? "original" : "reconstructed", language: source.language,
    reading: pageReading(draft, authorityId), ...(pageCount && { pageCount }) });
  await mapBounded([...publishers.values()], async (indices) => {
    for (const index of indices) {
      const item = prepared[index] = await prepareSource(languageSources[index]);
      if (report && item.bytes && !item.paired) {
        const attachment = attachmentOf(item, item.bytes, sha256(item.bytes));
        early.set(item, attachment); reported.add(attachment); report({ attachment });
      }
    }
  }, 3);
  for (const item of prepared) {
    const { authorityId, source, paired, original, bytes } = item;
    if (!bytes) continue;
    const reportedEarly = early.get(item);
    if (reportedEarly) { attachments.push(reportedEarly); continue; }
    const digest = sha256(bytes);
    const sameOriginal = original && paired && attachments.find(attached =>
      attached.authorityId === authorityId && attached.origin === "original" &&
      attached.sourceSha256 === digest && attached.language !== source.language);
    if (sameOriginal) {
      sameOriginal.language = "bilingual";
      sameOriginal.filename = pdfFilename(source.name ?? source.citation);
      continue;
    }
    attachments.push(attachmentOf(item, bytes, digest));
  }
  for (const authorityId of new Set(prepared.map(item => item.authorityId))) {
    const stopped = prepared.find(item => item.authorityId === authorityId && item.stopped)?.stopped;
    editor.apply({ type: "set-source-verification", authorityId, pageUrl: stopped?.url ?? null,
      ...(stopped && stopped.reason !== "blocked" ? { reason: stopped.reason } : {}) });
  }
  canliiHandoffs(lookups, new Set(attachments.map(({ authorityId }) => authorityId)));
  return finish();
}

/** The sources the draft's authorities resolve to, each fetched PDF kept by the host and attached with its page count
 *  and printed page numbers, reported a step at a time: the steps applied in order to the draft given are the draft
 *  gathered. The draft keeps its step (stage): gathering is not a step the user takes. */
export async function gatherAuthoritySources(current: AuthoritiesDraft, options: {
  resolve: (draft: AuthoritiesDraft, report: GatheringReport) =>
    Promise<{ draft: AuthoritiesDraft; attachments: PreparedAuthoritySource[] }>;
  keep: (attachment: PreparedAuthoritySource) => Promise<KeptPdf>;
  progress?: (message: string) => void; signal?: AbortSignal;
  /** Each step's actions, with the PDF its attaching keeps where it attaches one. */
  report: (actions: AuthoritiesAction[], attachment?: PreparedAuthoritySource) => Promise<void> | void;
}) {
  const { report } = options;
  let steps = Promise.resolve();
  const enqueue = (make: () => Promise<{ actions: AuthoritiesAction[]; attachment?: PreparedAuthoritySource }>) => {
    steps = steps.then(async () => {
      const { actions, attachment } = await make();
      await report(actions, attachment);
    });
  };
  await options.resolve(current, (made) => "actions" in made ? enqueue(async () => ({ actions: made.actions }))
    : enqueue(async () => {
      const pdf = await options.keep(made.attachment);
      const { attachment } = made;
      const pages = attachment.origin === "reconstructed" && attachment.pageCount
        ? { pageLabels: Array.from({ length: attachment.pageCount }, (_, page) => String(page + 1)), pagesNeedingOcr: [] }
        : undefined;
      const action = attachSourceAction(current, current.authorities[attachment.authorityId], pdf.binding,
        pdf.filename ?? attachment.filename, attachment.sourceSha256, attachment.language,
        { ...attachment, ...pages });
      return { actions: [action], attachment };
    }));
  await steps;
  options.signal?.throwIfAborted();
}



/** Word's sort of a table's entries (ICU's root collation, as the engine's table of authorities sorts them). */
const entryOrder = new Intl.Collator("en", { numeric: false }).compare;

// A draft's citations by authority, read once per draft: a book of 120 authorities read every unit of the brief for each.
const citedIn = new WeakMap<object, ReturnType<typeof authorityCitations>>();
const citedOf = (draft: Parameters<typeof authorityCitations>[0]) =>
  citedIn.get(draft) ?? citedIn.set(draft, authorityCitations(draft)).get(draft)!;

type BareArtifact = {
  role: AuthoritiesOutputRole;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  sha256: string;
  pageCount: number | null;
  receipt?: WorkProductBuildReceipt;
};

export type Entry = {
  authority: AuthorityIdentity;
  name: string;
  /** How many of the name's first characters are italic: its style of cause or title. */
  italic: number;
  citedAt: string;
  tab: string;
  sourceUrl: string | null;
};

export type Group = { label: string; entries: Entry[] };

export function artifact(
  role: AuthoritiesOutputRole, filename: string, mimeType: string,
  bytes: Uint8Array, pageCount: number | null,
): BareArtifact {
  return { role, filename, mimeType, bytes, sha256: sha256(bytes), pageCount };
}

function citedPages(draft: AuthoritiesDraft, authorityId: string) {
  return [...new Set(draft.units.flatMap((unit) => unit.occurrenceIds.some((id) =>
    draft.occurrences[id]?.authorityId === authorityId) ? unit.pageNumbers : []))]
    .sort((left, right) => left - right).join(", ");
}

function citedPinpoints(draft: AuthoritiesDraft, authorityId: string) {
  const labels = Object.values(draft.occurrences).flatMap((occurrence) =>
    occurrence.authorityId === authorityId ? occurrence.pinpoints.map(({ kind, text }) =>
      locatorLabel(kind, text)) : []);
  return [...new Set(labels)].join(", ");
}

function citedAt(draft: AuthoritiesDraft, authorityId: string) {
  const pages = citedPages(draft, authorityId), pinpoints = citedPinpoints(draft, authorityId);
  const value = draft.settings.tableLocation === "pages" ? pages
    : draft.settings.tableLocation === "pinpoints" ? pinpoints
      : [pages, pinpoints].filter(Boolean).join("; ");
  return value || "—";
}

function authoritySourceLink(authority: AuthorityIdentity) {
  const value = authoritySourceUrl(authority);
  if (!value) return null;
  // Same canonicalization every other legal link gets: the Decisia iframe and
  // mobile parameters without which the document text never renders, the
  // CanLII PDF and Justice Laws path rewrites, and the pinpoint anchor when
  // the authority cites exactly one.
  const [locator] = authority.locators;
  const only = authority.locators.length === 1 && locator &&
    ["paragraph", "page", "section"].includes(locator.kind)
    ? structureNative().sourceAnchor(value, locator.kind, [locator.label])[0] ?? undefined
    : undefined;
  return structureNative().sourceUrl(value, only);
}

function freePublicDatabaseReference(authority: AuthorityIdentity) {
  const value = freeDatabaseCase(authority) && authoritySourceLink(authority);
  return value ? { url: value, host: new URL(value).hostname.toLowerCase().replace(/\.+$/u, "") } : null;
}

function groupedEntries(draft: AuthoritiesDraft, purpose: "table" | "book") {
  const planned = authorityProcedure(draft);
  const entry = ({ id, tab }: typeof planned[number]): Entry => {
    const authority = draft.authorities[id], { text, italic } = authorityCitation(draft, authority, citedOf(draft));
    return {
      authority, name: text, italic, citedAt: citedAt(draft, authority.id),
      tab, sourceUrl: authoritySourceLink(authority),
    };
  };
  // A table in alphabetical order lists each group as Word sorts the brief's table: by the full citation.
  const alphabetical = purpose === "table" && draft.settings.tableOrder !== "first-reference";
  return [...new Set(planned.map(({ group }) => group))].map((label): Group => {
    const entries = planned.filter(({ group }) => group === label).map(entry);
    return { label, entries: alphabetical ? entries.sort((left, right) => entryOrder(left.name, right.name)) : entries };
  });
}

const LOCATION_HEADERS = { pages: "Cited at page(s)", pinpoints: "Pinpoint(s)", combined: "Cited at" } as const;

async function tableArtifact(groups: Group[], filename: string, subtitle: string,
  settings: AuthoritiesDraft["settings"], tabs: boolean) {
  const { bytes } = await structureNative().docxStandaloneTableOfAuthorities({
    delivery: settings.tableDelivery, subtitle, tabs, locationHeader: LOCATION_HEADERS[settings.tableLocation],
    groups: groups.map(({ label, entries }) => ({
      label,
      entries: entries.map(({ name, italic, citedAt, tab, sourceUrl }) => ({
        name, italic, citedAt, tab, tabNumber: tabNumber(settings, tab), sourceUrl,
      })),
    })),
  });
  return artifact("table", filename, "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    asBytes(bytes), null);
}

/** Where a citation's tab reference goes: after the short form the brief defines right after it
 *  ("… 2012 SCC 47 [Mabior] [Tab 3]"), whether or not the citation's span takes that bracket in. */
function afterShortForm(text: string, end: number) {
  const bracket = /^ ?\[[^[\]\n]{1,60}\]/u.exec(text.slice(end))?.[0];
  return bracket && !/^ ?\[(?:\d|Tab\b)/u.test(bracket) ? end + bracket.length : end;
}

function nativeMark(draft: AuthoritiesDraft, authority: AuthorityIdentity,
  unitId: string, offset: number): DocxAuthorityMark {
  const citation = authority.citation.trim();
  const shortName = (authority.displayName ?? authority.name ?? citation).trim();
  const { text: longName, italic } = authorityCitation(draft, authority, citedOf(draft));
  return {
    unitId, offset, longName, italic, shortName: shortName || citation,
    category: authority.kind === "case" ? 1 : authority.kind === "legislation" ? 2
      : authority.kind === "commentary" ? 5 : 3,
  };
}

export async function documentArtifact(draft: AuthoritiesDraft, groups: Group[], filename: string,
  bytes: Uint8Array, finalLinks = false) {
  if (!bytes.byteLength) throw new Error("The imported Word document is unavailable.");
  const seen = new Set<string>();
  const tabs = new Map(groups.flatMap(({ entries }) => entries.map(({ authority, tab }) => [authority.id, tab])));
  const marks = draft.units.flatMap((unit) => unit.occurrenceIds.flatMap((id) => {
    const occurrence = draft.occurrences[id], authority = occurrence?.authorityId
      ? draft.authorities[occurrence.authorityId] : null;
    const key = authority && `${unit.id}\0${occurrence.end}\0${authority.id}`;
    if (!authority || !authorityTabbed(draft, authority) || !key || seen.has(key)) return [];
    seen.add(key);
    const tab = tabs.get(authority.id)!;
    // A linked tab needs its reference to click, even where none was chosen.
    const suffix = tabReference(draft.settings, tab) ?? (finalLinks && draft.settings.linkTabs ? `[${tab}]` : null);
    return [{
      ...nativeMark(draft, authority, unit.id, afterShortForm(unit.text, occurrence.end)),
      mark: draft.insertIntoDocument, authorityId: authority.id,
      ...(suffix && {
        suffix: ` ${suffix}`,
        ...(finalLinks && draft.settings.linkTabs && { tabUrl: filingLinkUrl("tab", occurrence.id) }),
      }),
      ...(finalLinks && draft.settings.linkPinpoints && occurrence.pinpointSpan && authority.source.kind === "attached" && {
        pinpointLink: {
          start: occurrence.pinpointSpan.start, end: occurrence.pinpointSpan.end,
          url: filingLinkUrl("pinpoint", occurrence.id),
        },
      }),
    }];
  }));
  // A ruled table gives each authority's tab when there is a book to find it in.
  const linked = groups.flatMap(({ label: group, entries }) => entries.map(({ authority, name, italic, sourceUrl, tab }) =>
    ({
      label: name, italic, url: sourceUrl, authorityId: authority.id, group,
      tab: draft.outputMode === "table" ? undefined : tabNumber(draft.settings, tab),
    })));
  const { bytes: output } = await structureNative().docxTableOfAuthorities(bytes, draft.units, marks,
    draft.insertIntoDocument ? finalLinks && draft.settings.tableDelivery === "native-append"
      ? "linked-append" : draft.settings.tableDelivery : "native-marks", linked);
  return artifact("annotated-document", filename,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    output, null);
}

/** The filing PDF with its table of authorities after it, as the engine lays it out (assembly/book.rs), each
 *  authority without a public link appended after the table. */
async function filingPdfArtifact(groups: Group[], filename: string,
  bytes: Uint8Array, loadParts: (sources: AttachedAuthoritySource[], entry: Pick<Entry, "name" | "italic">) => Promise<BookPart[]>) {
  if (!bytes.byteLength) throw new Error("The imported filing PDF is unavailable.");
  const entries = await Promise.all(groups.flatMap(({ entries: items }) => items).map(async (entry) => {
    const source = entry.authority.source;
    const parts = !entry.sourceUrl && source.kind === "attached"
      ? await loadParts(source.sources, entry) : [];
    return { key: entry.authority.id, name: entry.name, italic: entry.italic, tab: entry.tab, sourceUrl: entry.sourceUrl, parts };
  }));
  const output = await structureNative().renderFilingPdf(bytes, entries);
  return artifact("annotated-document", filename, "application/pdf", output.bytes, output.pageCount);
}



const LINK_PREFIX = "https://beaver-authorities.invalid/";
export const filingLinkUrl = (kind: "tab" | "pinpoint", id: string) =>
  `${LINK_PREFIX}${kind}/${encodeURIComponent(id)}`;
type Book = Pick<AuthoritiesBuildArtifact, "role" | "bytes" | "bookPlacements" | "pageCount">;
type Warnings = NonNullable<AuthoritiesBuildReceipt["linkWarnings"]>;

function filingTabText(unitText: string, occurrence: AuthorityOccurrence, tab?: string) {
  const following = unitText.slice(occurrence.end).trimStart();
  return tab && [`[${tab}]`, `[Book of authorities ${tab}]`].find((text) => following.startsWith(text)) ||
    occurrence.authoritySpan.text;
}

/** The page of each citation in a PDF saved from the Word brief, by its id, as the engine places it on the pages' words
 *  (`briefOccurrencePages`); a citation that cannot be placed gets no page. */
export const briefOccurrencePages = (draft: AuthoritiesDraft, pageTextByPage: string[]) =>
  new Map(Object.entries(structureNative().briefOccurrencePages(pageTextByPage, draft.units, draft.occurrences)));

/** Fails, saying how, when a supplied brief PDF is not a PDF of this brief. */
function assertBriefPdfMatches(draft: AuthoritiesDraft, pageTextByPage: string[], filename: string) {
  const cited = Object.values(draft.occurrences).filter(({ authorityId }) =>
    authorityId && !draft.authorities[authorityId]?.excluded);
  const pages = briefOccurrencePages(draft, pageTextByPage), found = cited.filter(({ id }) => pages.has(id)).length;
  if (found * 2 < cited.length) throw new Error(`${filename} doesn't match this brief: ${found} of ${cited.length} ` +
    `citations are in it. In Word, save ${draft.import.kind === "document" ? draft.import.filename : "the brief"} ` +
    "as PDF and upload that file.");
}

/** The brief and the book as one PDF, as the engine joins them (assembly/book.rs): the brief's links to the book's tabs
 *  and pinpoints go there, links are added over citations the brief's text places, and what cannot be linked is
 *  reported. `read`: each source PDF's cited passages, and where its pages start among its authority's. */
async function assembleFinalAuthoritiesPdf(input: AuthoritiesBuildInput, sourceBytes: Uint8Array, books: Book[],
  read: ReadonlyMap<string, { geometry: PassageGeometry; offset: number }>) {
  const draft = input.draft, sources = input.sources ?? {};
  const filingRole = draft.import.kind !== "document" ? undefined : draft.import.fileType === "pdf"
    ? draft.import.bindingRole : authoritiesBriefPdf(draft)?.bindingRole;
  // Where each authority is in the book: its tab's volume and page, and its source's pages'.
  const destinations = new Map<string, { tab: [number, number]; pages: Map<number, [number, number]> }>();
  books.forEach((output, book) => {
    for (const placement of output.bookPlacements ?? []) {
      if (!placement.key.startsWith("authority:")) continue;
      const id = placement.key.slice("authority:".length);
      const placed = destinations.get(id) ?? { tab: [book, placement.tabPageIndex], pages: new Map() };
      placement.sourcePageIndices.forEach((pageIndex, index) => placed.pages.set(pageIndex, [book, placement.pageIndex + index]));
      destinations.set(id, placed);
    }
  });
  const warnings: Warnings = [], warned = new Set<string>();
  const tabs = new Map(authorityProcedure(draft).map(({ id, tab }) => [id, tab]));
  const unitTexts = new Map(draft.units.map(({ id, text }) => [id, text]));
  const warn = (id: string, reason: Warnings[number]["reason"], pinpoint = false) => {
    const occurrence = draft.occurrences[id], key = `${id}\0${pinpoint}`;
    if (!occurrence || warned.has(key)) return;
    // The pinpoint with its locator as the brief prints it ("para 22", not "22"), to link it by hand.
    const printed = pinpoint ? (occurrence.pinpointPhrase ?? occurrence.pinpointSpan)?.text
      .replace(/^[\s,]*(?:at\s+)?/u, "") : null;
    warned.add(key); warnings.push({ occurrenceId: id, citation: occurrence.authoritySpan.text,
      pinpoint: printed || (pinpoint ? occurrence.pinpointSpan?.text ?? null : null),
      tab: tabs.get(occurrence.authorityId ?? ""), reason });
  };
  type Reason = Warnings[number]["reason"];
  /** Where a citation's pinpoint is in the book, at the top of the passage's first line (or of its page), and the
   *  page of its source it is on; else why it cannot be linked. */
  const pinpointDestination = (occurrence: AuthorityOccurrence): { to: FinalLink["to"]; missing?: Reason; sourcePageNumber?: number } => {
    const authority = draft.authorities[occurrence.authorityId ?? ""];
    const placement = destinations.get(authority?.id ?? "");
    if (!authority || !placement || authority.source.kind !== "attached") return { to: null, missing: "source-missing" };
    // Any PDF the authority has (attached by hand, its publisher's, or rendered from its text): a paragraph is found by
    // the number the page prints for it, which the engine witnessed (hasPrintedParagraphLocator).
    const attached = authority.source.sources;
    if (attached.every(({ bindingRole }) => !sources[bindingRole]?.bytes)) return { to: null, missing: "source-missing" };
    let ambiguous = false;
    for (const source of attached) {
      const { geometry, offset: start = 0 } = read.get(source.bindingRole) ?? {};
      if (!sources[source.bindingRole]?.bytes || !geometry) continue;
      const matching = geometry.targets.filter((target) => occurrence.pinpoints.some(({ kind, text }) =>
        target.locatorKind === kind && target.locator.trim() === text.trim()));
      ambiguous ||= matching.some(({ status }) => status === "ambiguous");
      if (!matching.length || occurrence.pinpoints.some(({ kind, text }) => !matching.some((target) =>
        target.locatorKind === kind && target.locator.trim() === text.trim())) ||
        matching.some(target => target.status !== "found" || !target.pages.length || !hasPrintedParagraphLocator(target))) continue;
      const page = matching.flatMap(({ pages }) => pages).sort((left, right) => left.pageNumber - right.pageNumber)[0];
      const at = placement.pages.get(start + page.pageNumber - 1);
      if (at) return { to: [...at, (page.passageRects[0] ?? [0, 0, 1, 1]) as [number, number, number, number]], sourcePageNumber: page.pageNumber };
    }
    return { to: null, missing: ambiguous ? "pinpoint-ambiguous" : "pinpoint-unlocated" };
  };
  const geometry = filingRole ? sources[filingRole]?.passageGeometry : undefined;
  const links: FinalLink[] = [], linkOf: Array<{ id: string; pinpoint: boolean; sourcePageNumber?: number }> = [];
  for (const occurrence of Object.values(draft.occurrences)) {
    const authority = draft.authorities[occurrence.authorityId ?? ""];
    for (const kind of ["tab", "pinpoint"] as const) {
      if (!(kind === "tab" ? draft.settings.linkTabs : draft.settings.linkPinpoints)) continue;
      const placed = destinations.get(occurrence.authorityId ?? "");
      const { to, missing, sourcePageNumber } = kind === "pinpoint" ? pinpointDestination(occurrence)
        : placed ? { to: [...placed.tab, null] as FinalLink["to"] } : { to: null, missing: "source-missing" as Reason };
      // The citation is linked too, where the brief's text places it.
      const cite = !!authority && !authority.excluded && (kind === "tab" || !!occurrence.pinpointSpan &&
        attachedAuthoritySources(authority.source).length > 0);
      const tab = tabs.get(authority?.id ?? "");
      // A brief saved from the Word output carries its tab reference; link that when present.
      const quoteTexts = kind === "tab" ? [`[${tab}]`, tab && tabReference(draft.settings, tab),
        filingTabText(unitTexts.get(occurrence.unitId) ?? "", occurrence, tab)] : [occurrence.pinpointSpan?.text];
      const target = cite ? geometry?.targets.find(({ id }) => id === `filing:${occurrence.id}`) : undefined;
      const quotes = target?.quotes.filter(({ text }) => quoteTexts.includes(text)) ?? [];
      const quote = quoteTexts.map((text) => quotes.find((item) => item.text === text && item.status === "found"))
        .find(Boolean) ?? quotes[0];
      const fragments = quote?.fragments?.length ? quote.fragments : quote?.pageNumber
        ? [{ pageNumber: quote.pageNumber, rects: quote.rects }] : [];
      const over = quote?.status === "found" && fragments.every(({ pageNumber, rects }) => rects.length &&
        target!.pages.find((page) => page.pageNumber === pageNumber)?.source === "native")
        ? fragments.flatMap(({ pageNumber, rects }) => rects.map((rect) => [pageNumber - 1, rect] as [number, typeof rect])) : null;
      links.push({ uri: filingLinkUrl(kind, occurrence.id), to, missing, cite, over });
      linkOf.push({ id: occurrence.id, pinpoint: kind === "pinpoint", sourcePageNumber });
    }
  }
  input.signal?.throwIfAborted();
  const headings = (filingRole ? sources[filingRole]?.outline ?? [] : []).map(({ title, level, pageIndex }) => ({ title, level, pageIndex }));
  const output = await structureNative().renderFinalPdf(concatBytes([sourceBytes, ...books.map(({ bytes }) => bytes)]), {
    brief: sourceBytes.byteLength, headings, rightHandStarts: draft.settings.rightHandStarts ?? true, prefix: LINK_PREFIX, links,
    books: books.map((book) => ({ bytes: book.bytes.byteLength, title: books.length > 1
      ? `Book of authorities — Volume ${book.role === "book" ? "1" : book.role.slice(5)}` : "Book of authorities" })) });
  for (const [index, reason] of output.warnings) {
    const { id, pinpoint, sourcePageNumber } = linkOf[index];
    warn(id, reason as Reason, pinpoint);
    // A pinpoint whose citation could not be placed says which page of its source to link by hand.
    const row = reason === "citation-location" && sourcePageNumber
      ? warnings.find((row) => row.occurrenceId === id && row.pinpoint !== null) : undefined;
    if (row) row.sourcePageNumber = sourcePageNumber;
  }
  return { bytes: output.bytes, pageCount: output.pageCount, warnings };
}


export type AuthoritiesBuildArtifact = {
  role: AuthoritiesOutputRole;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  sha256: string;
  pageCount: number | null;
  receipt: WorkProductBuildReceipt;
  bookPlacements?: Awaited<ReturnType<ReturnType<typeof structureNative>["renderAuthoritiesBook"]>>[number]["placements"];
};
export type AuthoritiesBuildResult = {
  artifacts: Partial<Record<AuthoritiesOutputRole, AuthoritiesBuildArtifact>>;
  receipt: AuthoritiesBuildReceipt;
};
export type AuthoritiesBuildInput = {
  draft: AuthoritiesDraft;
  title: string;
  workProduct: { id: string; revision: number };
  /** Each source as read: an authority's PDF as its reading (`plain`: read for its pages alone), the brief's or
   *  filing's as its pages' text and the citations placed on them. */
  sources?: Record<string, { bytes?: Uint8Array; resolved?: ResolvedWorkProductInput;
    reading?: AuthorityPdfReading & { plain?: boolean }; pageTextByPage?: string[];
    passageGeometry?: PassageGeometry; outline?: Array<OutlineEntry & { title: string }> }>;
  signal?: AbortSignal;
  finalPdfSource?: (bytes: Uint8Array, filename: string) => Promise<Uint8Array>;
  /** Told what the build is doing, as it starts each part. */
  progress?: (message: string) => void;
  /** A statute's text from its provider, for the cited provisions its PDF does not place. */
  statuteText?: StatuteText;
};
export type StatuteText = (authority: AuthorityIdentity, signal?: AbortSignal) =>
  Promise<{ text: string; provider: string } | null>;

type AuthorityPassageRequest = {
  locators: Array<{ kind: PassageTarget["locatorKind"]; label: string }>;
  exactQuotes: string[];
};

/** Explicit source locators and exact quoted passages tied to each citation context. */
export function authorityPassageRequests(draft: AuthoritiesDraft, authorityId: string) {
  const quoteByFootnote = footnotePropositions(draft.units), requests: AuthorityPassageRequest[] = [];
  const valid = (locator: { kind: string; label: string }): locator is AuthorityPassageRequest["locators"][number] =>
    ["paragraph", "section", "article", "rule", "page"].includes(locator.kind) && !!locator.label.trim();
  const authority = draft.authorities[authorityId];
  const direct = authority?.locators.filter(valid) ?? [];
  if (direct.length) requests.push({ locators: direct, exactQuotes: [] });
  const units = new Map(draft.units.map((unit) => [unit.id, unit]));
  for (const occurrence of Object.values(draft.occurrences)) {
    if (occurrence.authorityId !== authorityId) continue;
    const locators = occurrence.pinpoints.map(({ kind, text }) => ({ kind, label: text }))
      .filter(valid);
    if (!locators.length) continue;
    const unit = units.get(occurrence.unitId);
    requests.push({ locators, exactQuotes: unit?.footnoteId && singleSourceFootnote(draft, unit)?.id === occurrence.id
      ? markedQuotations(quoteByFootnote.get(unit.footnoteId)?.text ?? "") : [] });
  }
  return requests;
}

export function authorityPassageTargets(draft: AuthoritiesDraft, authorityId: string) {
  const grouped = new Map<string, Omit<PassageTarget, "id"> & { quotes: Set<string> }>();
  for (const request of authorityPassageRequests(draft, authorityId)) {
    for (const locator of request.locators) {
      const key = `${locator.kind}\0${locator.label}`;
      const target = grouped.get(key) ?? { locatorKind: locator.kind, locator: locator.label,
        quotes: new Set<string>() };
      request.exactQuotes.forEach((quote) => target.quotes.add(quote)); grouped.set(key, target);
    }
  }
  // A statute's provisions are placed in the Act the brief cites, where its PDF prints several.
  const authority = draft.authorities[authorityId];
  const instrument = authority?.kind === "legislation" ? (authority.displayName ?? authority.name)?.trim() : undefined;
  return [...grouped.values()].flatMap(({ quotes, ...target }) => {
    const values = [...quotes];
    return Array.from({ length: Math.max(1, Math.ceil(values.length / 20)) }, (_, index) =>
      ({ ...target, exactQuotes: values.slice(index * 20, index * 20 + 20),
        ...(instrument && target.locatorKind !== "page" && target.locatorKind !== "paragraph" ? { instrument } : {}) }));
  }).map((target, index) => ({ id: `passage:${index + 1}`, ...target }));
}

/** The paragraphs an excerpted case keeps before and after each cited paragraph, placed as its cited ones are,
 *  under ids of their own ("context:44") that keep them from being marked or bookmarked. The court's extract
 *  keeps its paragraphs 1 and 2 instead: its pages run through the one its reasons begin on, found by either where
 *  the other is printed more than once (a headnote that cites the reasons' paragraph 1). */
function excerptContextTargets(draft: AuthoritiesDraft, authority: AuthorityIdentity): PassageTarget[] {
  const { paragraphs } = excerptContext(draft.settings);
  if (authority.kind !== "case" || !authorityExcerpt(draft, authority)) return [];
  if (courtExtract(draft, authority)) return ["1", "2"].map((locator) =>
    ({ id: `context:${locator}`, locatorKind: "paragraph", locator, exactQuotes: [] }));
  if (!paragraphs) return [];
  const cited = [...authority.locators.map(({ kind, label }) => ({ kind, first: label, last: label })),
    ...Object.values(draft.occurrences).flatMap((occurrence) => occurrence.authorityId === authority.id
      ? occurrence.pinpoints.map(({ kind, text, first, last }) => ({ kind, first: first ?? text, last: last ?? first ?? text })) : [])];
  const numbers = new Set<number>();
  for (const { kind, first, last } of cited) {
    const [from, to] = [Number(first), Number(last)];
    if (kind !== "paragraph" || !Number.isSafeInteger(from) || !Number.isSafeInteger(to)) continue;
    for (let step = 1; step <= paragraphs; step++) { if (from - step >= 1) numbers.add(from - step); numbers.add(to + step); }
  }
  return [...numbers].map((number) => ({ id: `context:${number}`, locatorKind: "paragraph", locator: String(number), exactQuotes: [] }));
}

/** A quote with its neighbouring words, so one citation cited twice on a page stays two. A note
 *  number printed against the first word, or a mark after the last, breaks one side only. */
const inContext = (text: string, start: number, end: number) => [[4, 4], [0, 4], [4, 0]].map(([before, after]) => {
  let from = start, to = end;
  for (let n = 0; n < before && from > 0; n++) from = text.lastIndexOf(" ", from - 2) + 1;
  for (let n = 0; n < after && to < text.length; n++) { const next = text.indexOf(" ", to + 1); to = next < 0 ? text.length : next; }
  return { text: text.slice(from, to), start: start - from, end: end - from };
});

/** Exact reviewed text on known physical filing pages; ambiguity is retained by the parser.
 *  A PDF saved from a Word brief has no recorded pages: its text places each citation. */
function authorityFilingTargets(draft: AuthoritiesDraft, briefPageText?: string[]): PassageTarget[] {
  const tabs = new Map(authorityProcedure(draft).map(({ id, tab }) => [id, tab]));
  const located = briefPageText && briefOccurrencePages(draft, briefPageText);
  return draft.units.flatMap((unit) => unit.occurrenceIds.flatMap((id) => {
    const occurrence = draft.occurrences[id], authority = draft.authorities[occurrence?.authorityId ?? ""];
    const pages = located ? located.has(id) ? [located.get(id)!] : [] : unit.pageNumbers;
    if (!authority || !authorityTabbed(draft, authority) || !pages.length) return [];
    const tab = tabs.get(authority.id), tabText = filingTabText(unit.text, occurrence, tab);
    const tabStart = tabText === occurrence.authoritySpan.text ? occurrence.authoritySpan.start
      : unit.text.indexOf(tabText, occurrence.end), suffixText = tab && tabReference(draft.settings, tab);
    return [{ id: `filing:${id}`, locatorKind: "page" as const, locator: String(pages[0]), physicalPages: pages,
      exactQuotes: draft.settings.linkTabs ? [tabText] : [],
      quoteSelections: [...draft.settings.linkTabs ? inContext(unit.text, tabStart, tabStart + tabText.length) : [],
        // A brief saved from the Word output carries the tab reference that output appended.
        ...located && draft.settings.linkTabs && suffixText ? [{ text: `${occurrence.text} ${suffixText}`,
          start: occurrence.text.length + 1, end: occurrence.text.length + 1 + suffixText.length }] : [],
        // A pinpoint may lie outside its citation's range, so it is found by the words around it.
        ...draft.settings.linkPinpoints && occurrence.pinpointSpan
          ? inContext(unit.text, occurrence.pinpointSpan.start, occurrence.pinpointSpan.end) : []] }];
  }));
}

/** How the book reads its scans. A book built from PDFs cites no page of them, so where only the
 *  cited pages are to be read, every page is: the pages it shows recognizing are the pages it keeps. */
function bookScanPolicy(draft: AuthoritiesDraft): AuthoritiesDraft["settings"]["scannedPdfPolicy"] {
  return draft.import.kind === "manual" && draft.settings.scannedPdfPolicy === "cited-pages"
    ? "full" : draft.settings.scannedPdfPolicy;
}

export function authoritiesTextRoles(draft: AuthoritiesDraft) {
  const brief = authoritiesBriefPdf(draft);
  const filingRoles = brief ? [brief.bindingRole] : draft.settings.finalPdf && (draft.settings.linkTabs ||
    draft.settings.linkPinpoints) && draft.import.kind === "document" && draft.import.fileType === "pdf"
    ? [draft.import.bindingRole] : [];
  if (draft.outputMode === "table" && !draft.settings.finalPdf) return new Set(filingRoles);
  return new Set([...filingRoles, ...Object.values(draft.authorities).flatMap((authority) => {
    if (!authorityTabbed(draft, authority) || authority.source.kind !== "attached") return [];
    const requests = authorityPassageRequests(draft, authority.id);
    const locatorKinds = new Set(requests.flatMap(({ locators }) =>
      locators.map(({ kind }) => kind)));
    const needsOcr = draft.settings.scannedPdfPolicy !== "page-margin";
    const needsLinkGeometry = !!(draft.settings.finalPdf && draft.settings.linkPinpoints && requests.length);
    const needsLocatorText = (draft.settings.passageMarking !== "none" || draft.settings.finalPdf && draft.settings.linkPinpoints) &&
      [...locatorKinds].some((kind) => kind !== "page");
    const needsQuoteText = ["margin", "text"].includes(draft.settings.passageMarking) &&
      requests.some(({ exactQuotes }) => exactQuotes.length);
    // An authority that may go in as an excerpt is read for where its cited passages are; a decision the
    // court's extract takes, for where its reasons begin.
    const excerpt = (!!requests.length || courtExtract(draft, authority)) && authorityExcerpt(draft, authority) !== false;
    return authority.source.sources.flatMap(source => {
      const saved = annotationSetForSource(authority.annotations, source.bindingRole, source.sourceSha256);
      return excerpt || needsOcr || needsLinkGeometry || !saved && (needsLocatorText || needsQuoteText)
        ? [source.bindingRole] : [];
    });
  })]);
}

type RequestedRole = Exclude<AuthoritiesOutputRole, `book-${number}` | "link-report">;
const RENDERERS: Record<RequestedRole, string> = {
  table: "beaver.authorities.table-docx.v1",
  book: "beaver.authorities.book-pdf.v3",
  "annotated-document": "beaver.authorities.filing-output.v2",
  "final-pdf": "beaver.authorities.final-pdf.v1",
};

/** `parts` null: an authority without a PDF, whose page the book draws naming it. `read`: what the engine read of its
 *  source; `pageCount`, all its pages. */
type LoadedBookPdf = BookRow & { parts: BookPart[] | null; read?: Awaited<ReturnType<typeof readAuthoritySource>>;
  pageCount: number; authority: AuthorityIdentity | null };
const FEDERAL_BOOK_ROLE_LABELS = {
  applicant: "Applicant", respondent: "Respondent", joint: "Joint",
  appellant: "Appellant", intervener: "Intervener", plaintiff: "Plaintiff",
  defendant: "Defendant", "moving-party": "Moving Party",
  "responding-party": "Responding Party",
} as const;
const FEDERAL_APPEAL_PAPER_COVERS: Record<string, PaperCover> = {
  joint: { rgb: [128 / 255, 0, 32 / 255], dark: true },
  appellant: { rgb: [245 / 255, 245 / 255, 220 / 255], dark: false },
  respondent: { rgb: [169 / 255, 209 / 255, 142 / 255], dark: false },
  intervener: { rgb: [159 / 255, 197 / 255, 220 / 255], dark: false },
};

/** An attached PDF's bytes, as attached; the engine counts its pages where it joins it. */
function boundPdf(part: AuthoritiesBoundPdf, label: string, attached: NonNullable<AuthoritiesBuildInput["sources"]>) {
  const bytes = attached[part.bindingRole]?.bytes;
  if (!bytes?.byteLength) throw new Error(`The attached PDF is unavailable for ${label}.`);
  return bytes;
}

/** What the engine reads an authority's source for (assembly/authority.rs): the passages to place in its PDFs (a
 *  source whose passages are neither marked, linked nor excerpted has its cited pages alone placed), how they are
 *  marked, and how its excerpt is cut (a statute by its length, which the engine counts, where nothing else decides). */
function authoritySourceRequest(draft: AuthoritiesDraft, authority: AuthorityIdentity, sources: AttachedAuthoritySource[],
  extraPages = 0, marksOnly = false) {
  const copy = draft.settings.legislationCopy ?? "length", statute = authority.excerpt ?? (copy === "length" || copy === "excerpt");
  const targets = authorityPassageTargets(draft, authority.id), { pages, firstPage } = excerptContext(draft.settings);
  const placed = draft.settings.finalPdf && draft.settings.linkPinpoints || draft.settings.passageMarking !== "none" ||
    authority.kind === "legislation" || authorityExcerpt(draft, authority);
  return { targets: [...placed ? targets : targets.filter(({ locatorKind }) => locatorKind === "page"),
    ...marksOnly ? [] : excerptContextTargets(draft, authority)], citations: authorityCitationForms(draft, authority.id),
    style: draft.settings.passageMarking, requirePrinted: sources.some(({ origin }) => origin === "manual"),
    exclusions: (authority.highlightExclusions ?? []).map(({ kind, label }) => [kind, label] as [string, string]),
    excerpt: marksOnly ? null : authority.kind === "legislation" ? statute ? { rule: "statute" as const,
      ...authority.excerpt === undefined && copy === "length" && { longerThan: STATUTE_EXCERPT_PAGES } } : null
      : !authorityExcerpt(draft, authority) ? null : courtExtract(draft, authority) ? { rule: "extract" as const }
        : { rule: "source" as const, pages, firstPage },
    ocr: bookScanPolicy(draft) !== "page-margin", extraPages };
}

/** An authority's source as the engine reads it for the book: each PDF by its reading, else by its count of pages
 *  (`pages`, its text unread), with its marks where reviewed (none, `regenerate`); a PDF not there (`placeholders`) is
 *  the page the book holds in its place. */
function readAuthoritySource(draft: AuthoritiesDraft, authority: AuthorityIdentity, sources: AttachedAuthoritySource[],
  attached: NonNullable<AuthoritiesBuildInput["sources"]>, { placeholders = false, regenerate = false, extraPages = 0,
    marksOnly = false, bytes = [] as Array<Uint8Array | undefined> } = {}) {
  const parts = sources.map((source, index) => {
    const read = attached[source.bindingRole], reading = read?.reading;
    if (placeholders && read?.bytes === undefined) return null;
    const saved = regenerate ? undefined : annotationSetForSource(authority.annotations, source.bindingRole, source.sourceSha256);
    return { ...reading ? { document: reading.document, native: reading.native, recognizedPages: reading.recognizedPages,
      pagesOnly: !!reading.plain } : { pages: source.pageCount, bytes: bytes[index] },
      requirePrinted: source.origin === "manual", ...saved && { saved: saved.marks } };
  });
  return structureNative().authorityReading(parts, authoritySourceRequest(draft, authority, sources, extraPages, marksOnly));
}

/** A source's highlights as a build marks it: as reviewed, else (and `regenerate`) as the engine first places them. */
export async function prepareAuthorityAnnotations(draft: AuthoritiesDraft, authority: AuthorityIdentity,
  source: AttachedAuthoritySource, reading?: AuthorityPdfReading, regenerate = false) {
  const saved = regenerate ? undefined : annotationSetForSource(authority.annotations, source.bindingRole, source.sourceSha256);
  if (saved) return { annotations: saved, pageMarked: [] };
  const [part] = reading ? (await readAuthoritySource(draft, authority, [source], { [source.bindingRole]: { reading } },
    { regenerate: true, marksOnly: true })).parts : [];
  return { annotations: { ...emptyAnnotationSet(source.sourceSha256), marks: part?.marks ?? [] },
    pageMarked: part?.pageMarked ?? [] };
}

/** An authority's PDFs as the book joins them, each with its marks written in (`editing`: what the engine read of the
 *  source); one whose bytes are not there (allowIncomplete) is a page naming it. */
async function loadAuthorityPdf(
  sources: AttachedAuthoritySource[], label: Pick<Entry, "name" | "italic">,
  attached: NonNullable<AuthoritiesBuildInput["sources"]>,
  editing?: { draft: AuthoritiesDraft; authority: AuthorityIdentity; extraPages?: number },
  allowIncomplete = !!editing?.draft.settings.allowIncomplete,
) {
  const loaded = sources.map((source) => allowIncomplete && attached[source.bindingRole]?.bytes === undefined ? null
    : { bytes: boundPdf(source, label.name, attached) });
  // A PDF whose text was not read is counted where the engine joins it.
  // The engine reads this authority's PDFs here first: one it cannot open is named by its authority.
  const read = editing && await readAuthoritySource(editing.draft, editing.authority, sources, attached,
    { placeholders: allowIncomplete, extraPages: editing.extraPages, bytes: loaded.map((item) => item?.bytes) })
    .catch(() => { throw new Error(`Attached PDF could not be opened for ${label.name}.`); });
  const parts = loaded.map((item, index): BookPart => {
    const source = sources[index];
    if (!item) return { kind: "missing", federal: false, ...(sources.length > 1
      ? { detail: `${source.language === "fr" ? "French" : "English"} version` } : {}) };
    const marks = read?.parts[index]?.marks ?? [];
    return { kind: "pdf", headings: (attached[source.bindingRole]?.outline ?? []).map(({ title, level, pageIndex }) =>
      ({ title, level, pageIndex })), bytes: item.bytes, marks, role: source.bindingRole };
  });
  return { parts, read };
}
/** What the book's front is drawn from: the court, the titles, the cover and how the index is laid out. */
function bookFront(draft: AuthoritiesDraft, subtitle: string) {
  const profile = authoritiesProfile(draft.settings.profileId);
  const federal = !!profile.requirements?.federalFormatting;
  const role = draft.settings.bookRole;
  const bookTitle = profile.bookTitle ??
    (draft.import.kind === "manual" ? subtitle : "Book of Authorities");
  return { subtitle, documentTitle: draft.cover.title || bookTitle, bookTitle, federal,
    alberta: !!profile.requirements?.albertaCover,
    indexShows: draft.settings.indexShows ?? "tabs",
    indexLinks: !!draft.settings.indexLinks,
    tabPages: draft.settings.tabPages ?? true,
    rightHandStarts: draft.settings.rightHandStarts ?? true,
    electronic: draft.settings.filingMedium === "electronic",
    court: profile.courtId === "fca" ? "FEDERAL COURT OF APPEAL" : federal ? "FEDERAL COURT"
      : profile.label.toUpperCase(),
    cover: draft.cover,
    coverLine: federal && role ? role === "joint" ? "Filed jointly" : `Filed by ${FEDERAL_BOOK_ROLE_LABELS[role]}` : null,
    paperCover: profile.requirements?.appealPaperCovers && draft.settings.filingMedium === "paper" &&
      role && role in FEDERAL_APPEAL_PAPER_COVERS
      ? FEDERAL_APPEAL_PAPER_COVERS[role as keyof typeof FEDERAL_APPEAL_PAPER_COVERS] : null,
  };
}

/** A source's text, pages and passages as a build reads them; null where it has not been read. */
export type BuildSourceText = (source: AttachedAuthoritySource) => Promise<NonNullable<AuthoritiesBuildInput["sources"]>[string] | null>;
/** The pages a build keeps of each authority the book excerpts, by authority, as the engine reads its PDFs with the
 *  passages marked in them (`only`: that authority alone). An authority whose PDFs are not all read is left out, as is
 *  one that goes in whole. */
export async function excerptPageCounts(draft: AuthoritiesDraft, readText: BuildSourceText, only?: string) {
  const excerpts: Record<string, number> = {};
  await Promise.all(Object.values(draft.authorities).filter(({ id }) => !only || id === only).map(async (authority) => {
    const sources = attachedAuthoritySources(authority.source);
    if (authority.excluded || !authorityReproducedInBook(draft, authority) || !sources.length ||
      sources.some(({ pageCount }) => !pageCount) || !authorityExcerpt(draft, authority, sources.map(({ pageCount }) => pageCount))) return;
    const read = await Promise.all(sources.map((source) => readText(source).catch(() => null)));
    if (read.some((text) => !text?.reading)) return;
    const { pages } = await readAuthoritySource(draft, authority, sources,
      Object.fromEntries(sources.map(({ bindingRole }, index) => [bindingRole, read[index]!])));
    if (pages) excerpts[authority.id] = pages.length;
  }));
  return excerpts;
}
/** The cover and the index as a build of the draft draws them, with `actions` applied. `excerptPages`: the pages each
 *  excerped authority keeps (excerptPageCounts), read in the runtime that reads the sources. */
export async function authoritiesBookFrontPdf(current: AuthoritiesDraft, actions: readonly AuthoritiesUserAction[],
  title: string, excerptPages: Record<string, number> = {}) {
  const draft = actions.reduce((state, action) => applyAuthoritiesUserAction(state, action), current);
  // A build names a manual book's cover after its title, an imported brief's after nothing else.
  const subtitle = draft.import.kind === "document" ? "" : title.slice(0, 300);
  const listed: AuthoritiesDraft = { ...draft, settings: { ...draft.settings, missingSourcePolicy: "placeholder" } };
  const groups = groupedEntries(listed, "book").map(({ label, entries }) => ({ label,
    entries: entries.filter(({ authority }) => !authority.excluded).map(({ authority, name, italic, tab, sourceUrl }) =>
      ({ key: authority.id, name, italic, tab, sourceUrl })) })).filter(({ entries }) => entries.length);
  const drawn = bookFront(listed, subtitle), profile = authoritiesProfile(draft.settings.profileId);
  // Each authority takes the pages its attached PDFs had when they were attached, and a missing language's
  // page where the book adds one; one without a PDF yet stands in a page, as a build's placeholder does.
  // An authority in the book as an excerpt keeps the pages a build keeps of it.
  const pagesOf = (authority: AuthorityIdentity) => {
    const sources = attachedAuthoritySources(authority.source);
    if (!sources.length) return 1;
    const own = excerptPages[authority.id] ?? sources.reduce((sum, { pageCount }) => sum + (pageCount && pageCount > 0 ? pageCount : 1), 0);
    return own + (draft.settings.allowIncomplete &&
      authoritySourceRequirement(draft, authority, profile.requirements) === "incomplete-enactment" ? 1 : 0);
  };
  const authorities = new Map(groups.flatMap(({ entries }) => entries).map(({ key }) => [key, draft.authorities[key]]));
  // Only the cover and the index are drawn: the authorities' pages are counted, not copied.
  const [book] = await structureNative().renderAuthoritiesBook({ filename: "front.pdf", ...drawn,
    frontOnly: true, groups, sources: groups.flatMap(({ entries }) => entries).map((row) =>
      ({ ...row, parts: [], pageIndices: [...Array(pagesOf(authorities.get(row.key)!)).keys()] })) });
  return book.bytes;
}

/** The book's plan, its sources read by the engine; each source's cited passages placed go to `placed`, by role. */
async function prepareAuthorityBook(
  draft: AuthoritiesDraft, groups: Group[], filename: string, subtitle: string,
  attached: NonNullable<AuthoritiesBuildInput["sources"]>, placed: Map<string, { geometry: PassageGeometry; offset: number }>, signal?: AbortSignal,
  progress?: (message: string) => void, statuteText?: StatuteText,
) {
  signal?.throwIfAborted();
  const profile = authoritiesProfile(draft.settings.profileId);
  const front = bookFront(draft, subtitle), { federal } = front, role = draft.settings.bookRole;
  if (federal && !draft.bookParts.cover && !role) {
    throw new Error("Choose who is filing the Federal Court book.");
  }
  if (federal && !draft.bookParts.cover && (!draft.cover.courtFileNumber ||
      draft.cover.partyGroups.length < 2 || draft.cover.partyGroups.some(({ role, parties }) =>
        !role || !parties.length || parties.some((party) => !party)))) {
    throw new Error("Add the Court file number and complete party names and roles for the Federal Form 66 cover.");
  }
  const authorityRows = groups.flatMap(({ entries }) => entries.filter(({ authority }) => authorityReproducedInBook(draft, authority)));
  if (!authorityRows.length) throw new Error("Add at least one authority before building the book.");
  let marked = 0;
  const marking = () => progress?.(`Marking passages · ${marked} of ${authorityRows.length}`);
  marking();
  const [authoritySources, customCover, customIndex] = await Promise.all([
    Promise.all(authorityRows.map(async (entry): Promise<LoadedBookPdf> => {
      const source = entry.authority.source;
      // An enactment missing one of its languages has a page naming it after its PDFs.
      const missingLanguage = source.kind === "attached" && draft.settings.allowIncomplete &&
        authoritySourceRequirement(draft, entry.authority, profile.requirements) === "incomplete-enactment"
        ? source.sources.some(({ language }) => language === "en") ? "French" : "English" : null;
      const loaded = source.kind === "attached" ? await loadAuthorityPdf(source.sources, entry, attached,
        { draft, authority: entry.authority, extraPages: missingLanguage ? 1 : 0 }) : null;
      // Each PDF's placed passages, and where its pages start among the authority's.
      let start = 0;
      if (source.kind === "attached") loaded?.read?.parts.forEach((part, index) => {
        if (part?.geometry) placed.set(source.sources[index].bindingRole, { geometry: part.geometry, offset: start });
        start += part?.pageCount ?? 1;
      });
      if (loaded && missingLanguage) loaded.parts.push({ kind: "missing", detail: `${missingLanguage} version`, federal });
      marked += 1; marking();
      return { key: `authority:${entry.authority.id}`, name: entry.name, italic: entry.italic, tab: entry.tab,
        sourceUrl: entry.sourceUrl, authority: entry.authority, parts: loaded?.parts ?? null, read: loaded?.read,
        pageCount: (loaded?.read?.parts.reduce((sum, part) => sum + (part?.pageCount ?? 1), 0) ?? 0) + (missingLanguage ? 1 : 0) };
    })),
    draft.bookParts.cover && boundPdf(draft.bookParts.cover, "the custom cover", attached),
    draft.bookParts.index && boundPdf(draft.bookParts.index, "the custom index", attached),
  ]);
  const sources = await Promise.all(authoritySources.map(async (source) => {
    const read = source.read, excerpt = read?.pages ? [...read.pages] : null;
    const missing = (read?.missing ?? []).map(([kind, label]) => ({ kind, label }) as AuthorityPassageRequest["locators"][number]);
    // What the PDF does not place is rebuilt from the statute's text, after the pages it does.
    const rebuilt = missing.length && source.authority
      ? await rebuiltProvisions(source.authority, source.name, missing, statuteText, signal,
        !!profile.requirements?.federalFormatting) : null;
    let rebuiltBookmarks: Array<{ title: string; pageIndex: number }> | undefined;
    if (rebuilt && source.parts) {
      const offset = source.pageCount;
      source.parts.push({ kind: "pdf", bytes: rebuilt.bytes, headings: [] });
      excerpt!.push(...Array.from({ length: rebuilt.pageCount }, (_, index) => offset + index));
      rebuiltBookmarks = missing.map(({ kind, label }, index) => ({ title: locatorLabel(kind, label),
        pageIndex: offset + (rebuilt.starts[index] ?? 0) }));
    }
    const pages = read?.wholeUnlessRebuilt && !rebuilt ? null : excerpt;
    return { ...source, pageIndices: pages ?? (!source.parts ? [0] : [...Array(source.pageCount).keys()]),
      databaseReference: pages && courtExtract(draft, source.authority!) ? freePublicDatabaseReference(source.authority!) : null,
      excerpt: !!pages, rebuiltBookmarks };
  }));
  const rowById = new Map(authorityRows.map((entry) => [entry.authority.id, {
    key: `authority:${entry.authority.id}`, name: entry.name, italic: entry.italic, tab: entry.tab, sourceUrl: entry.sourceUrl }]));
  const rowGroups = groups.flatMap(({ label, entries }) => {
    const kept = entries.flatMap(({ authority }) => rowById.has(authority.id) ? [rowById.get(authority.id)!] : []);
    return kept.length ? [{ label, entries: kept }] : [];
  });
  progress?.("Preparing the book");
  return {
    filename, ...front,
    customCover: customCover || undefined, customIndex: customIndex || undefined,
    limits: draft.settings.filingMedium !== "paper" ? profile.requirements?.electronicVolumes : undefined,
    groups: rowGroups,
    sources: sources.map((source) => {
      // The authority's source URL, where the book prints it, atop the authority's first page.
      const link = draft.settings.caseLinks && source.authority ? authoritySourceLink(source.authority) : null;
      return { key: source.key, name: source.name, italic: source.italic, tab: source.tab, sourceUrl: source.sourceUrl,
        // An excerpt that leaves out the page saying how current the statute is says it atop its first page.
        ...(source.excerpt && source.read?.header && { header: source.read.header }), ...(link && { link }),
        parts: source.parts ?? [], pageIndices: source.pageIndices, databaseReference: source.databaseReference,
        // Preparation already selects OCR pages, including a whole-scan fallback for an unlocated pinpoint; that layer
        // is kept even when the pinpoint could not be placed after recognition.
        ocrTextByPage: source.read?.ocrTextByPage ?? undefined,
        // One bookmark per cited passage, where it begins, and each rebuilt provision's, in the order of the pages.
        bookmarks: [...source.read?.bookmarks ?? [], ...source.rebuiltBookmarks ?? []].sort((left, right) => left.pageIndex - right.pageIndex),
        // Under its tab, an authority's marked passages alone, unless its own headings are asked for.
        outline: !source.authority || draft.settings.bookmarks === "headings" };
    }),
  };
}

/** The book's volumes as the engine assembles them from its prepared plan. */
async function bookArtifacts(plan: Awaited<ReturnType<typeof prepareAuthorityBook>>) {
  return (await structureNative().renderAuthoritiesBook(plan)).map((item) => ({ ...artifact(item.role as AuthoritiesOutputRole,
    item.filename, "application/pdf", item.bytes, item.pageCount), bookPlacements: item.placements }));
}

/** The cited provisions a statute's PDF does not place, rebuilt from its provider's text (each with everything under
 *  it) with the page each begins on. Null where the text cannot be had or holds none of them. */
async function rebuiltProvisions(authority: AuthorityIdentity, name: string,
  wanted: AuthorityPassageRequest["locators"], statuteText?: StatuteText, signal?: AbortSignal, federal = false) {
  const found = await statuteText?.(authority, signal);
  if (!found?.text.trim()) return null;
  return structureNative().renderStatuteProvisions({ kind: "legislation", name: authority.name ?? name, citation: authority.citation,
    text: found.text, provider: found.provider, retrieved: new Date().toISOString().slice(0, 10), federal }, wanted.map(({ label }) => label));
}

function resolvedInput(
  role: string, binding: WorkProductInput, filename: string, sourceSha256: string,
  supplied?: ResolvedWorkProductInput,
): ResolvedWorkProductInput {
  const resolved = supplied ?? (binding.kind === "local-file" &&
    binding.lastSeen.sha256 === sourceSha256
    ? { kind: "local-file" as const, handleId: binding.handleId, filename,
      size: binding.lastSeen.size, modified: binding.lastSeen.modified, sha256: sourceSha256 }
    : binding.kind === "document" && binding.version !== "latest" &&
      binding.version.sha256 === sourceSha256
      ? { kind: "document" as const, documentId: binding.documentId,
        versionId: binding.version.versionId, filename, sha256: sourceSha256 }
      : null);
  if (!resolved) throw new Error(`Resolve the exact current input for ${role} before building.`);
  return resolved;
}

export async function buildAuthorities(input: AuthoritiesBuildInput): Promise<AuthoritiesBuildResult> {
  input.signal?.throwIfAborted();
  const tableGroups = groupedEntries(input.draft, "table");
  const bookGroups = groupedEntries(input.draft, "book");
  const sources = input.sources ?? {}, placed = new Map<string, { geometry: PassageGeometry; offset: number }>();
  const wanted: RequestedRole[] = input.draft.outputMode === "both"
    ? ["table", "book"] : [input.draft.outputMode];
  if (input.draft.settings.finalPdf && !wanted.includes("book")) wanted.push("book");
  const profile = authoritiesProfile(input.draft.settings.profileId);
  const strictBook = wanted.includes("book") && !input.draft.settings.allowIncomplete;
  const requirements = {
    completeBookSources: strictBook && !!profile.requirements?.completeBookSources,
    bilingualEnactments: strictBook && !!profile.requirements?.bilingualEnactments,
    unlinkedPdfTableSources: !input.draft.settings.allowIncomplete && !!profile.requirements?.unlinkedPdfTableSources,
  };
  const owed = (authority: AuthorityIdentity) => authorityCitation(input.draft, authority, citedOf(input.draft)).text;
  const sourceMessage = {
    missing: (authority: AuthorityIdentity) =>
      `Attach a complete PDF or exclude ${owed(authority)} before building this ${profile.label} book.`,
    "incomplete-enactment": (authority: AuthorityIdentity) =>
      `Attach one bilingual PDF or both English and French PDFs for ${owed(authority)}.`,
    unlinked: (authority: AuthorityIdentity) => input.draft.import.kind === "document" &&
      input.draft.import.fileType === "docx" && authority.source.kind === "attached"
      ? `Add a publicly accessible source link for ${owed(authority)}. To append an unlinked authority, use the final filing PDF.`
      : `Add a publicly accessible source link or PDF for ${owed(authority)}.`,
  };
  // Book obligations are reported in the user's book order, the table's link
  // obligation in the order the court reads the table.
  for (const [reason, order] of [["missing", "book"], ["incomplete-enactment", "book"],
    ["unlinked", "table"]] as const) {
    const owing = (order === "book"
      ? input.draft.authorityOrder.map((id) => input.draft.authorities[id])
      : tableGroups.flatMap(({ entries }) => entries).map(({ authority }) => authority))
      .find((authority) => authoritySourceRequirement(input.draft, authority, requirements) === reason);
    if (owing) throw new Error(sourceMessage[reason](owing));
  }
  // A Word brief's copy carries the chosen marks, its tab references, or both.
  const tabbed = (input.draft.settings.citationSuffix ?? "none") !== "none" &&
    input.draft.import.kind === "document" && input.draft.import.fileType === "docx";
  if (input.draft.insertIntoDocument || tabbed) wanted.push("annotated-document");
  const brief = authoritiesBriefPdf(input.draft), briefSource = brief ? sources[brief.bindingRole] : undefined;
  // A Word brief reaches the final PDF through the host's converter or a PDF the user saved from Word;
  // until that PDF is added the final PDF waits for it, and the other outputs build without it.
  const briefInput = input.draft.import.kind === "document" && input.draft.settings.finalPdf &&
    input.draft.import.fileType === "docx" && (briefSource?.bytes || !input.finalPdfSource)
    ? ((filename: string) => {
      if (!brief) return null;
      if (!briefSource?.bytes) throw new Error(`${brief.filename} is unavailable. In Word, save ${filename} as PDF, then add it again.`);
      assertBriefPdfMatches(input.draft, briefSource.pageTextByPage ?? [], brief.filename);
      return { role: brief.bindingRole, bytes: briefSource.bytes, resolved: resolvedInput(brief.bindingRole,
        input.draft.bindings[brief.bindingRole], brief.filename, brief.sourceSha256, briefSource.resolved) };
    })(input.draft.import.filename) : undefined;
  const addInput = (role: string, filename: string, sha: string) => ({
    role, resolved: resolvedInput(role, input.draft.bindings[role], filename, sha, sources[role]?.resolved),
  });
  const imported = input.draft.import.kind === "document" ? (() => {
    const { bindingRole: role, filename, snapshot } = input.draft.import;
    const supplied = sources[role]?.resolved;
    return [addInput(role, filename, snapshot?.sha256 ?? supplied?.sha256 ?? bindingExpectedSha256(input.draft.bindings[role]) ?? "")];
  })() : [];
  const inputs = [...imported, ...briefInput ? [{ role: briefInput.role, resolved: briefInput.resolved }] : [],
    ...input.draft.authorityOrder.flatMap((id) => {
      const authority = input.draft.authorities[id];
      return authority.source.kind !== "attached" ? [] : authority.source.sources.flatMap((source) =>
        input.draft.settings.allowIncomplete && sources[source.bindingRole]?.bytes === undefined &&
          sources[source.bindingRole]?.resolved === undefined ? [] : [addInput(source.bindingRole, source.filename, source.sourceSha256)]);
    }), ...wanted.includes("book") ? authoritiesBookPdfs(input.draft).map((part) =>
      addInput(part.bindingRole, part.filename, part.sourceSha256)) : []];
  const cleaned = safeFilename(input.title, "Authorities", 120);
  const base = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/iu
    .test(cleaned) ? `_${cleaned}` : cleaned;
  // The brief's name, as a reader knows it: never its file extension.
  // A manual book's title is its subtitle; a brief's file name is printed nowhere.
  const subtitle = input.draft.import.kind === "document" ? "" : input.title;
  const bookName = (profile.bookTitle ?? "Book of Authorities").toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
  input.progress?.(wanted.includes("book") ? "Preparing the book" : "Building the table");
  const built = (await Promise.all(wanted.map(async (role) => role === "table"
    ? [await tableArtifact(tableGroups, `${base}.table-of-authorities.docx`, subtitle,
      input.draft.settings, wanted.includes("book"))]
    : role === "book"
      ? bookArtifacts(await prepareAuthorityBook(input.draft, bookGroups, `${base}.${bookName}.pdf`, subtitle,
        sources, placed, input.signal, input.progress, input.statuteText).then((plan) => {
          input.progress?.("Assembling the book"); return plan;
        }))
      : input.draft.import.kind === "document" && input.draft.import.fileType === "pdf"
        ? [await filingPdfArtifact(tableGroups, `${base}.with-table-of-authorities.pdf`,
          sources[input.draft.import.bindingRole]?.bytes ?? new Uint8Array(),
          (attachedSources, entry) => loadAuthorityPdf(attachedSources, entry, sources, undefined, !!input.draft.settings.allowIncomplete).then(({ parts }) => parts))]
        : [await documentArtifact(input.draft, tableGroups,
          `${base}.${!input.draft.insertIntoDocument ? "with-tab-references"
            : input.draft.settings.tableDelivery === "native-marks" ? "marked-authorities" : "with-table-of-authorities"}.docx`,
          sources[input.draft.import.kind === "document"
            ? input.draft.import.bindingRole : "source"]?.bytes ?? new Uint8Array())]))).flat();
  let linkWarnings: AuthoritiesBuildReceipt["linkWarnings"];
  if (input.draft.settings.finalPdf && input.draft.import.kind === "document" && briefInput !== null) {
    input.signal?.throwIfAborted();
    const importedFilename = input.draft.import.filename;
    const source = sources[input.draft.import.bindingRole]?.bytes ?? new Uint8Array();
    if (!source.byteLength) throw new Error("The imported document is unavailable for final PDF export.");
    input.progress?.("Assembling the final PDF");
    const sourcePdf = input.draft.import.fileType === "pdf" ? source : briefInput?.bytes ?? await (async () => {
      if (!input.finalPdfSource) throw new Error("Word-to-PDF conversion is unavailable for final export.");
      if (!input.draft.insertIntoDocument && (!input.draft.settings.citationSuffix || input.draft.settings.citationSuffix === "none") &&
          !input.draft.settings.linkTabs && !input.draft.settings.linkPinpoints)
        return input.finalPdfSource(source, importedFilename);
      const document = await documentArtifact(input.draft, tableGroups,
        importedFilename, source, true);
      return input.finalPdfSource(document.bytes, importedFilename);
    })();
    const filename = `${base}.final.pdf`;
    const combined = await assembleFinalAuthoritiesPdf(input, sourcePdf,
      built.filter(({ role }) => role.startsWith("book")), placed);
    built.push(artifact("final-pdf", filename, "application/pdf", combined.bytes, combined.pageCount));
    wanted.push("final-pdf");
    if (input.draft.settings.linkTabs || input.draft.settings.linkPinpoints) {
      linkWarnings = combined.warnings;
      if (linkWarnings.length) {
        const reasons = { "citation-location": "Citation location could not be verified",
          "source-missing": "Source PDF unavailable", "pinpoint-unlocated": "Pinpoint not located",
          "pinpoint-ambiguous": "Pinpoint is ambiguous", "web-link": "The brief already links it to a web page" };
        const one = linkWarnings.length === 1;
        const report = [filename, `${linkWarnings.length} link${one ? " wasn't" : "s weren't"} added. Add ${one ? "it" : "them"} in a PDF editor.`, "",
          ...linkWarnings.map((row) => `${row.citation}${row.pinpoint ? ` — ${row.pinpoint}` : ""}` +
            `${row.tab ? ` [${row.tab}]` : ""}${row.sourcePageNumber ? `, source PDF page ${row.sourcePageNumber}` : ""}` +
            `: ${reasons[row.reason]}.`)].join("\n");
        built.push(artifact("link-report", `${base}.unlinked-citations.txt`, "text/plain", utf8ToBytes(report), null));
      }
    }
  }
  input.signal?.throwIfAborted();
  return buildReceiptAndArtifacts(input, built, wanted, profile, inputs, tableGroups, bookGroups, tabbed, linkWarnings);
}

function outputSteps(role: string, mimeType: string, settings: AuthoritiesDraft["settings"],
  insertIntoDocument: boolean, tabbed: boolean, tableGroups: ReturnType<typeof groupedEntries>) {
  if (role === "link-report") return ["Listed citations needing manual PDF links"];
  if (role === "final-pdf") return ["Combined the brief and complete Book of Authorities", "Preserved book index links and bookmarks",
    ...settings.linkTabs ? ["Linked citations to book tabs"] : [],
    ...settings.linkPinpoints ? ["Linked verified PDF pinpoints"] : []];
  if (role === "table") return ["Rendered grouped Table of Authorities"];
  if (role.startsWith("book")) return ["Combined attached PDFs", "Added index links and PDF bookmarks"];
  if (mimeType === "application/pdf") return ["Appended the linked Table of Authorities",
    ...tableGroups.some(({ entries }) => entries.some(({ sourceUrl }) => !sourceUrl))
      ? ["Appended unlinked authority PDFs with bookmarks"] : []];
  const deliverySteps = {
    "linked-append": ["Appended the linked Table of Authorities to the Word document"],
    "ruled-append": ["Appended the Table of Authorities to the Word document as a ruled table"],
    "native-marks": ["Marked citations with native Word TA fields"],
    "native-append": ["Marked citations with native Word TA fields", "Added a native Word TOA field on a final page"],
  }[settings.tableDelivery];
  return [...insertIntoDocument ? deliverySteps : [], ...tabbed ? ["Added the tab reference after each citation"] : []];
}

function buildReceiptAndArtifacts(
  input: AuthoritiesBuildInput, built: ReturnType<typeof artifact>[], wanted: RequestedRole[],
  profile: ReturnType<typeof authoritiesProfile>, inputs: WorkProductBuildReceipt["inputs"],
  tableGroups: ReturnType<typeof groupedEntries>, bookGroups: ReturnType<typeof groupedEntries>,
  tabbed: boolean, linkWarnings: AuthoritiesBuildReceipt["linkWarnings"],
): AuthoritiesBuildResult {
  const { draft } = input, builtAt = new Date().toISOString();
  const settings: WorkProductBuildReceipt["settings"] = {
    profileId: draft.settings.profileId, outputMode: draft.outputMode,
    stateSha256: canonicalJsonSha256(draft),
    settingsSha256: canonicalJsonSha256({
      schemaVersion: "beaver.authorities-build.v1", draftSchemaVersion: draft.schemaVersion,
      title: input.title, outputMode: draft.outputMode, insertIntoDocument: draft.insertIntoDocument,
      settings: draft.settings, cover: draft.cover, bookParts: draft.bookParts,
      renderers: wanted.map((role) => [role, RENDERERS[role]]),
    }),
    sourceReceiptIds: [...new Set([
      ...(profile.sourceIds ?? []),
      ...Object.values(draft.authorities).flatMap(({ evidenceIds }) => evidenceIds),
      ...Object.values(draft.occurrences).flatMap(({ evidenceIds }) => evidenceIds),
    ])].sort(),
    audit: { effective: null, valuesJson: canonicalJson({ title: input.title,
      outputMode: draft.outputMode, insertIntoDocument: draft.insertIntoDocument,
      settings: draft.settings, cover: draft.cover, bookParts: draft.bookParts, authorityOrder: draft.authorityOrder,
      authorities: draft.authorityOrder.map((id) => {
        const { citation, name, displayName, excluded, source } = draft.authorities[id];
        return { id, citation, name, displayName, excluded, source };
      }) }) },
  };
  const artifacts = Object.fromEntries(built.map((item) => [item.role, { ...item,
    receipt: { schemaVersion: "beaver.work-product-build.v2", builtAt,
      workProduct: { ...input.workProduct, kind: "authorities" }, inputs, settings,
      steps: outputSteps(item.role, item.mimeType, draft.settings, draft.insertIntoDocument, tabbed, tableGroups),
      output: { role: item.role, filename: item.filename, mimeType: item.mimeType,
        pageCount: item.pageCount, sha256: item.sha256 } },
  }])) as AuthoritiesBuildResult["artifacts"];
  const outputs = Object.fromEntries(built.map(({ role, filename, mimeType, sha256, pageCount }) =>
    [role, { filename, mimeType, sha256, pageCount }])) as AuthoritiesBuildReceipt["outputs"];
  const entries = (draft.outputMode === "table" ? tableGroups : bookGroups).flatMap(({ entries }) => entries);
  return { artifacts, receipt: {
    schemaVersion: "beaver.authorities-build.v1", builtAt,
    workProduct: { ...input.workProduct, kind: "authorities" }, inputs,
    draft: { schemaVersion: draft.schemaVersion, outputMode: draft.outputMode,
      settings: draft.settings, cover: draft.cover, bookParts: draft.bookParts,
      insertIntoDocument: draft.insertIntoDocument,
      document: draft.import.kind === "document" ? draft.import.snapshot : null },
    authorities: entries.map(({ authority, name, tab }) => ({
      id: authority.id, key: authority.key, kind: authority.kind, citation: authority.citation,
      name, tab, excluded: authority.excluded, source: authority.source,
      sourceIdentity: authority.sourceIdentity,
      evidenceIds: [...authority.evidenceIds], locators: authority.locators,
      bindings: attachedAuthoritySources(authority.source).map(({ bindingRole }) => draft.bindings[bindingRole]),
    })),
    outputs,
    ...(linkWarnings && { linkWarnings }),
  } };
}


/** The book of authorities built from a draft: its parts attached, its front drawn, its sources' highlights prepared and
 *  the book built. Only a host that builds the book loads this (authoritiesCore.ts holds what every host shares). */

/** A PDF for the book itself: its cover, index or brief. */
export async function attachBookFile(current: AuthoritiesDraft, input: {
  slot: AuthoritiesBookSlot; filename: string; bytes: Uint8Array; keep: () => Promise<KeptPdf>;
}) {
  await validateAuthoritiesPdf(input.bytes);
  const pdf = await input.keep();
  return attachAuthoritiesBookPdf(current, { slot: input.slot }, pdf.binding,
    pdf.filename ?? input.filename, sha256(input.bytes));
}

/** A source's highlights for review, prepared before automatic marks are saved: its passages located as a build locates
 *  them. Manual editing never depends on a successful automatic match. A host that recognizes scans in its own queue
 *  (`recognize: false`) has the source read with the recognition it has kept, never recognized here. */
export async function authorityAnnotations(state: AuthoritiesDraft, input: {
  authorityId: string; bindingRole: string; bytes: Uint8Array; reference?: SourcePdfReference;
  pdfProfile?: PdfProfileSelection; recognize: boolean; signal?: AbortSignal;
}) {
  const authority = state.authorities[input.authorityId];
  const source = authority && attachedAuthoritySources(authority.source).find((item) =>
    item.bindingRole === input.bindingRole);
  if (!authority || !source) return reject(400, "The authority PDF is not attached");
  const reading = input.recognize ? state
    : { ...state, settings: { ...state.settings, scannedPdfPolicy: "page-margin" as const } };
  const targets = state.settings.passageMarking !== "none" ? authorityPassageTargets(state, authority.id) : [];
  const caseParaLocators = authority.kind === "case" && input.bytes.byteLength > 100_000 && targets.length &&
      targets.every((target) => target.locatorKind === "paragraph")
    ? [...new Set(targets.map((target) => `para:${target.locator}`))]
    : [];
  const readSource = authoritiesSourceText(reading);
  const run = async (extra?: { targetLocators?: string[] }) => {
    const read = targets.length
      ? await readSource(source.bindingRole, { bytes: input.bytes,
        sourceSha256: source.sourceSha256, ...input.reference, pdfProfile: input.pdfProfile,
        ...extra, signal: input.signal }) : {};
    input.signal?.throwIfAborted();
    return prepareAuthorityAnnotations(state, authority, source, "reading" in read ? read.reading : undefined, true);
  };
  const result = await run(caseParaLocators.length ? { targetLocators: caseParaLocators } : undefined);
  if ((caseParaLocators.length || authority.kind === "legislation") && targets.length && !result.annotations.marks.length) {
    return run({ targetLocators: [] });
  }
  return result;
}

/** A source a build reads, as its host holds it. */
export type AuthoritiesBuildFile = { role: string; filename: string; bytes: Uint8Array; sourceSha256: string;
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
      ? await openDocument({ ...standaloneReference(file.sourceSha256, file.reference), fileType: "pdf",
        readBytes: () => file.bytes, pdfProfile: file.pdfProfile },
        { ...AUTHORITY_PDF, instrument: instrumentReading(attached.authority) }).then((document) => ({ document, plain: true }),
      (error) => { if (signal.aborted) throw error; return undefined; }) : undefined;
    sources[file.role] = { ...(preparation.byteRoles.has(file.role) ? { bytes: file.bytes } : {}),
      ...text, ...(plain && { reading: plain }), ...(file.resolved ? { resolved: file.resolved } : {}) };
  });
  const built = await (options.builder ?? buildAuthorities)({ draft: state, title: options.title,
    workProduct: options.workProduct, sources, signal, progress,
    statuteText: options.statuteText ?? (async (authority, abort) => {
      const text = await authorityReferenceText(state, authority, options.sources ?? bookSourceServices, abort, "legislation");
      return text ? { text, provider: "A2AJ" } : null;
    }),
    ...(options.finalPdfSource ? { finalPdfSource: options.finalPdfSource }
      : wordToPdfAvailable() ? { finalPdfSource: async (bytes: Uint8Array) => docxToPdf(bytes) } : {}),
  }).catch((error) => {
    if (signal.aborted) throw error;
    return reject(409, error instanceof Error ? error.message : "Authorities could not be built");
  });
  return { built };
}
