import { footnotePropositions, markedQuotations, singleSourceFootnote } from "./authoritiesQuotations";
import type { AuthoritiesBuildReceipt,
  AuthoritiesOutputRole } from "mike/shared/authorities-contract.d.ts";
import {
  authoritiesBookPdfs,
  attachedAuthoritySources,
  authoritiesProfile,
  authorityReproducedInBook,
  authoritySourceRequirement,
  type AttachedAuthoritySource,
  type AuthoritiesBoundPdf,
  type AuthoritiesDraft,
  type AuthorityIdentity,
} from "./authoritiesDomain";
import { authorityCitationForms } from "./authoritiesLedger";
import { annotationSetForSource, emptyAnnotationSet } from "mike/shared/pdf-annotations.mjs";
import { locatorLabel } from "./authoritiesCore";
import type { AuthorityPdfReading } from "./authorityPdfText";
import type { BookPart } from "mike/shared/engine-types/BookPart";
import type { BookRow } from "mike/shared/engine-types/BookRow";
import type { PaperCover } from "mike/shared/engine-types/PaperCover";
import type { PassageGeometry } from "mike/shared/engine-types/PassageGeometry";
import { canonicalJson, canonicalJsonSha256 } from "./hash";
import { structureNative } from "./structureNative";
import type { OutlineEntry } from "mike/shared/engine-types/OutlineEntry";
import type { PassageTarget } from "mike/shared/engine-types/PassageTarget";
import type { ResolvedWorkProductInput, WorkProductBuildReceipt,
  WorkProductInput } from "./workProduct";
import { authorityCitation, authorityProcedure } from "mike/shared/authorities-order.mjs";
import { assembleFinalAuthoritiesPdf, assertBriefPdfMatches, briefOccurrencePages, filingTabText } from "./authoritiesFinalPdf";
import { tabReference } from "mike/shared/authorities-order.mjs";
import { authoritiesBriefPdf, authorityExcerpt, authorityTabbed, courtExtract, excerptContext,
  STATUTE_EXCERPT_PAGES } from "mike/shared/authorities-sources.mjs";
import {
  artifact, authoritySourceLink, citedOf, documentArtifact, filingPdfArtifact,
  freePublicDatabaseReference, groupedEntries, tableArtifact,
  type Entry, type Group,
} from "./authoritiesTableArtifacts";
export type { AuthoritiesBuildReceipt, AuthoritiesOutputRole };
export type AuthoritiesBuildArtifact = {
  role: AuthoritiesOutputRole;
  filename: string;
  mimeType: string;
  bytes: Buffer;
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
export function authorityFilingTargets(draft: AuthoritiesDraft, briefPageText?: string[]): PassageTarget[] {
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
export function bookScanPolicy(draft: AuthoritiesDraft): AuthoritiesDraft["settings"]["scannedPdfPolicy"] {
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
  extraPages = 0) {
  const copy = draft.settings.legislationCopy ?? "length", statute = authority.excerpt ?? (copy === "length" || copy === "excerpt");
  const targets = authorityPassageTargets(draft, authority.id), { pages, firstPage } = excerptContext(draft.settings);
  const placed = draft.settings.finalPdf && draft.settings.linkPinpoints || draft.settings.passageMarking !== "none" ||
    authority.kind === "legislation" || authorityExcerpt(draft, authority);
  return { targets: [...placed ? targets : targets.filter(({ locatorKind }) => locatorKind === "page"),
    ...excerptContextTargets(draft, authority)], citations: authorityCitationForms(draft, authority.id),
    style: draft.settings.passageMarking, requirePrinted: sources.some(({ origin }) => origin === "manual"),
    exclusions: (authority.highlightExclusions ?? []).map(({ kind, label }) => [kind, label] as [string, string]),
    excerpt: authority.kind === "legislation" ? statute ? { rule: "statute" as const,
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
    bytes = [] as Array<Uint8Array | undefined> } = {}) {
  const parts = sources.map((source, index) => {
    const read = attached[source.bindingRole], reading = read?.reading;
    if (placeholders && read?.bytes === undefined) return null;
    const saved = regenerate ? undefined : annotationSetForSource(authority.annotations, source.bindingRole, source.sourceSha256);
    return { ...reading ? { document: reading.document, native: reading.native, recognizedPages: reading.recognizedPages,
      pagesOnly: !!reading.plain } : { pages: source.pageCount, bytes: bytes[index] },
      requirePrinted: source.origin === "manual", ...saved && { saved: saved.marks } };
  });
  return structureNative().authorityReading(parts, authoritySourceRequest(draft, authority, sources, extraPages));
}

/** A source's highlights as a build marks it: as reviewed, else (and `regenerate`) as the engine first places them. */
export async function prepareAuthorityAnnotations(draft: AuthoritiesDraft, authority: AuthorityIdentity,
  source: AttachedAuthoritySource, reading?: AuthorityPdfReading, regenerate = false) {
  const saved = regenerate ? undefined : annotationSetForSource(authority.annotations, source.bindingRole, source.sourceSha256);
  if (saved) return { annotations: saved, pageMarked: [] };
  const [part] = reading ? (await readAuthoritySource(draft, authority, [source], { [source.bindingRole]: { reading } },
    { regenerate: true })).parts : [];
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
    // The engine appends the marks to the source's own bytes (as Authorities-lite exports them); the book takes its
    // pages from that copy.
    return { kind: "pdf", headings: (attached[source.bindingRole]?.outline ?? []).map(({ title, level, pageIndex }) =>
      ({ title, level, pageIndex })), bytes: marks.length
      ? structureNative().pdfWriteAnnotations(item.bytes, marks, source.bindingRole).bytes : item.bytes };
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
/** The cover and the index as a build of the draft draws them. `excerptPages`: the pages each authority the book
 *  excerpts keeps (excerptPageCounts), read in the runtime that reads the sources. */
export async function authoritiesBookFront(draft: AuthoritiesDraft, title: string, excerptPages: Record<string, number> = {}) {
  // A build names a manual book's cover after its title, an imported brief's after nothing else.
  const subtitle = draft.import.kind === "document" ? "" : title;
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
  const authorityRows = groups.flatMap(({ entries }) => entries.filter(({ authority }) =>
    authorityReproducedInBook(draft, authority)));
  const rows: BookRow[] = [...authorityRows.map((entry) => ({
    key: `authority:${entry.authority.id}`, name: entry.name, italic: entry.italic, tab: entry.tab,
    sourceUrl: entry.sourceUrl,
  }))];
  if (!rows.length) throw new Error("Add at least one authority before building the book.");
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
      // Each rebuilt provision is bookmarked where it begins in the rebuilt pages.
      rebuiltBookmarks = missing.map(({ kind, label }, index) => ({ title: locatorLabel(kind, label),
        pageIndex: offset + (rebuilt.starts[index] ?? 0) }));
    }
    // With no placed or manually marked passage and no provider reconstruction, retain the whole Act.
    const pages = read?.wholeUnlessRebuilt && !rebuilt ? null : excerpt;
    // The court's extract names the database holding the decision in full on each page.
    // An authority without a PDF has the one page the book draws naming it.
    return { ...source, pageIndices: pages ?? (!source.parts ? [0] : [...Array(source.pageCount).keys()]),
      databaseReference: pages && courtExtract(draft, source.authority!) ? freePublicDatabaseReference(source.authority!) : null,
      excerpt: !!pages, rebuiltBookmarks };
  }));
  const rowByKey = new Map(rows.map((row) => [row.key, row]));
  const rowGroups = groups.flatMap(({ label, entries }) => {
    const kept = entries.filter(({ authority }) => authorityReproducedInBook(draft, authority))
      .map(({ authority }) => rowByKey.get(`authority:${authority.id}`)!);
    return kept.length ? [{ label, entries: kept }] : [];
  });
  progress?.("Preparing the book");
  return {
    filename, ...front,
    customCover: customCover || undefined, customIndex: customIndex || undefined,
    limits: draft.settings.filingMedium !== "paper" ? profile.requirements?.electronicVolumes : undefined,
    groups: rowGroups,
    sources: sources.map((source) => {
      // A case's link, where the book prints it, atop the case's first page.
      const link = draft.settings.caseLinks && source.authority?.kind === "case" ? authoritySourceLink(source.authority) : null;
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
    const binding = input.draft.bindings[role], supplied = sources[role]?.resolved;
    const bindingSha = binding.kind === "local-file" ? binding.lastSeen.sha256
      : binding.kind === "document" && binding.version !== "latest" ? binding.version.sha256 : undefined;
    return [addInput(role, filename, snapshot?.sha256 ?? supplied?.sha256 ?? bindingSha ?? "")];
  })() : [];
  const inputs = [...imported, ...briefInput ? [{ role: briefInput.role, resolved: briefInput.resolved }] : [],
    ...input.draft.authorityOrder.flatMap((id) => {
      const authority = input.draft.authorities[id];
      return authority.source.kind !== "attached" ? [] : authority.source.sources.flatMap((source) =>
        input.draft.settings.allowIncomplete && sources[source.bindingRole]?.bytes === undefined &&
          sources[source.bindingRole]?.resolved === undefined ? [] : [addInput(source.bindingRole, source.filename, source.sourceSha256)]);
    }), ...wanted.includes("book") ? authoritiesBookPdfs(input.draft).map((part) =>
      addInput(part.bindingRole, part.filename, part.sourceSha256)) : []];
  const cleaned = input.title.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "-")
    .replace(/[. ]+$/u, "").slice(0, 120) || "Authorities";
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
        built.push(artifact("link-report", `${base}.unlinked-citations.txt`, "text/plain", Buffer.from(report), null));
      }
    }
  }
  input.signal?.throwIfAborted();
  const builtAt = new Date().toISOString();
  const settings: WorkProductBuildReceipt["settings"] = {
    profileId: input.draft.settings.profileId, outputMode: input.draft.outputMode,
    stateSha256: canonicalJsonSha256(input.draft),
    settingsSha256: canonicalJsonSha256({
      schemaVersion: "beaver.authorities-build.v1",
      draftSchemaVersion: input.draft.schemaVersion,
      title: input.title,
      outputMode: input.draft.outputMode,
      insertIntoDocument: input.draft.insertIntoDocument,
      settings: input.draft.settings,
      cover: input.draft.cover,
      bookParts: input.draft.bookParts,
      renderers: wanted.map((role) => [role, RENDERERS[role]]),
    }),
    sourceReceiptIds: [...new Set([
      ...(profile.sourceIds ?? []),
      ...Object.values(input.draft.authorities).flatMap(({ evidenceIds }) => evidenceIds),
      ...Object.values(input.draft.occurrences).flatMap(({ evidenceIds }) => evidenceIds),
    ])].sort(),
    audit: { effective: null, valuesJson: canonicalJson({ title: input.title,
      outputMode: input.draft.outputMode, insertIntoDocument: input.draft.insertIntoDocument,
      settings: input.draft.settings, cover: input.draft.cover,
      bookParts: input.draft.bookParts,
      authorityOrder: input.draft.authorityOrder,
      authorities: input.draft.authorityOrder.map((id) => {
        const authority = input.draft.authorities[id];
        return { id, citation: authority.citation, name: authority.name,
          displayName: authority.displayName,
          excluded: authority.excluded,
          source: authority.source };
      }) }) },
  };
  const artifacts = Object.fromEntries(built.map((item) => [item.role, { ...item,
    receipt: { schemaVersion: "beaver.work-product-build.v2", builtAt,
      workProduct: { ...input.workProduct, kind: "authorities" }, inputs, settings,
      steps: item.role === "link-report" ? ["Listed citations needing manual PDF links"]
        : item.role === "final-pdf" ? ["Combined the brief and complete Book of Authorities",
          "Preserved book index links and bookmarks",
          ...(input.draft.settings.linkTabs ? ["Linked citations to book tabs"] : []),
          ...(input.draft.settings.linkPinpoints ? ["Linked verified PDF pinpoints"] : [])]
        : item.role === "table" ? ["Rendered grouped Table of Authorities"]
        : item.role.startsWith("book")
          ? ["Combined attached PDFs", "Added index links and PDF bookmarks"]
          : item.mimeType === "application/pdf"
            ? ["Appended the linked Table of Authorities",
              ...tableGroups.some(({ entries }) => entries.some(({ sourceUrl }) => !sourceUrl))
                ? ["Appended unlinked authority PDFs with bookmarks"] : []]
          : [...!input.draft.insertIntoDocument ? []
            : input.draft.settings.tableDelivery === "linked-append"
              ? ["Appended the linked Table of Authorities to the Word document"]
            : input.draft.settings.tableDelivery === "ruled-append"
              ? ["Appended the Table of Authorities to the Word document as a ruled table"]
              : ["Marked citations with native Word TA fields",
                ...input.draft.settings.tableDelivery === "native-marks" ? []
                  : ["Added a native Word TOA field on a final page"]],
            ...tabbed ? ["Added the tab reference after each citation"] : []],
      output: { role: item.role, filename: item.filename, mimeType: item.mimeType,
        pageCount: item.pageCount, sha256: item.sha256 } },
  }])) as
    AuthoritiesBuildResult["artifacts"];
  const outputs = Object.fromEntries(built.map(({ role, filename, mimeType, sha256, pageCount }) =>
    [role, { filename, mimeType, sha256, pageCount }])) as AuthoritiesBuildReceipt["outputs"];
  const entries = (input.draft.outputMode === "table" ? tableGroups : bookGroups)
    .flatMap(({ entries }) => entries);
  return { artifacts, receipt: {
    schemaVersion: "beaver.authorities-build.v1", builtAt,
    workProduct: { ...input.workProduct, kind: "authorities" }, inputs,
    draft: { schemaVersion: input.draft.schemaVersion, outputMode: input.draft.outputMode,
      settings: structuredClone(input.draft.settings),
      cover: structuredClone(input.draft.cover),
      bookParts: structuredClone(input.draft.bookParts),
      insertIntoDocument: input.draft.insertIntoDocument,
      document: input.draft.import.kind === "document" ? input.draft.import.snapshot : null },
    authorities: entries.map(({ authority, name, tab }) => ({
      id: authority.id, key: authority.key, kind: authority.kind, citation: authority.citation,
      name, tab, excluded: authority.excluded, source: structuredClone(authority.source),
      sourceIdentity: structuredClone(authority.sourceIdentity),
      evidenceIds: [...authority.evidenceIds], locators: structuredClone(authority.locators),
      bindings: attachedAuthoritySources(authority.source).map(({ bindingRole }) =>
        structuredClone(input.draft.bindings[bindingRole])),
    })),
    outputs,
    ...(linkWarnings && { linkWarnings }),
  } };
}
