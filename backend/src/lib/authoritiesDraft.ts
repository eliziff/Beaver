import { ApplicationError, reject } from "./applicationError";
import { decodeAnnotationSet } from "mike/shared/pdf-annotations.mjs";
import { isJsonRecord, closed, dictionary, flag, hash, integer as checkInteger, jsonRecord, list, literal, natural, maybe, nonempty, nullable, oneOf, plain as checkPlain, tagged, text as checkText, trimmed, type Check, type FieldTable } from "./value";
import { attachedAuthoritySources, authorityPdfRequired, type AuthoritiesBookSlot, type AuthoritySourceLanguage, type AttachedAuthoritySource, type AuthoritySourceDecision, type AuthoritiesBoundPdf, type AuthoritiesBookParts } from "mike/shared/authorities-sources.mjs";
import { AUTHORITIES_PROFILES, authoritiesProfileIds, same, exactSourceHash, isObservedSourceUrl, canliiCasePage, canliiCasePdfUrl, dismiss, authoritiesReview, createDraftStateEngine, type AuthoritiesFreshReview, type AuthoritiesInitialSettings, type AuthoritiesAction } from "mike/shared/authorities-draft.mjs";
import { sha256, canonicalJsonSha256 } from "./hash";
import { a2ajStorePath } from "./legalDataPath";
import { structureNative, pdfFailureKind } from "./structureNative";
import { headerIdentities, matchFolderPdf, verifyIdentity } from "mike/shared/folder-pdf-match.mjs";
import { openDocument, preparePdf } from "./sourceDocument";
import { decodeWorkProductBindings, type WorkProductInput } from "./workProduct";
import type { AuthorityKind, AuthoritiesSourceMode, AuthoritiesProfileId, AuthoritiesBuildSettings, AuthoritiesSettings, AuthoritiesDocumentSnapshot, AuthoritiesImport, AuthoritiesCover, AuthoritySourceIdentity, AuthorityHighlightExclusion, AuthorityIdentity, AuthoritiesReviewUnit, AuthorityNotePart, AuthorityTextSpan, AuthorityCitationLedger, AuthorityOccurrence, AuthoritiesDiscrepancyAction, AuthoritiesDiscrepancyRequest, AuthoritiesDraft, AuthoritiesDismissedOccurrence, AuthoritySourceLookupFailure, AuthorityCitedCase, AuthoritiesDiscrepancyCorrectionRecord, AuthoritiesUserAction } from "mike/shared/authorities-contract.d.ts";
import type { Citation } from "mike/shared/engine-types/Citation";
import type { CitationOccurrence } from "mike/shared/engine-types/CitationOccurrence";
import type { NoteRange } from "mike/shared/engine-types/NoteRange";
import type { PassageGeometry } from "mike/shared/engine-types/PassageGeometry";

/** The decoders every Authorities request field is read through, route included. */
export const bad = (): never => reject(400, "Invalid Authorities request");
export const object = (value: unknown) => isJsonRecord(value) ? value : bad();
export function text(value: unknown, max = 500) {
  if (typeof value !== "string") return bad();
  const result = value.trim();
  return result && result.length <= max ? result : bad();
}
const nullableText = (value: unknown, max = 500) =>
  value === null ? null : text(value, max);
const plain = (value: unknown, max = 500) => {
  if (typeof value !== "string" || value.length > max ||
      /[\u0000-\u001f\u007f]/u.test(value)) return bad();
  return value.trim();
};
const lines = (value: unknown, max: number) => typeof value === "string" && value.length <= max
  ? value.split(/\r?\n/u).map((line) => plain(line, max)).join("\n").trim() : bad();
export function integer(value: unknown, min = 0) {
  if (!Number.isSafeInteger(value) || Number(value) < min) return bad();
  return Number(value);
}
const bool = (value: unknown) => typeof value === "boolean" ? value : bad();
export function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  return typeof value === "string" && choices.includes(value as T) ? value as T : bad();
}
const AUTHORITIES_BOOK_ROLES = ["applicant", "respondent", "joint", "appellant",
  "intervener", "plaintiff", "defendant", "moving-party", "responding-party"] as const;
export { authoritiesProfileIds };
export const authorityKinds = ["case", "legislation", "commentary", "other"] as const;
export const AUTHORITIES_ACTION_CHOICES = {
  reference: ["short", "supra", "ibid"], locator: ["paragraph", "section", "page"],
  pinpoint: ["paragraph", "page", "section", "subsection", "rule", "article", "schedule", "footnote", "clause"],
  outputMode: ["table", "book", "both"], slot: ["cover", "index", "brief"],
  stage: ["citations", "sources", "highlights", "build"],
  discrepancy: ["ignore", "pinpoint", "pinpoint_extend", "quote_exact", "quote_editorial", "use_named_case", "keep_cited_case", "use_cited_name"],
} as const;
export const AUTHORITIES_TOOL_ACTIONS = [
    "set-authority-span", "set-pinpoint-span", "clear-pinpoint", "add-occurrence",
    "split-occurrence", "merge-occurrence",
    "remove-occurrence", "restore-occurrence", "relink-occurrence", "set-reference", "add-authority",
    "remove-authority", "exclude-authority",
    "rename-authority", "clear-authority-source", "set-profile", "set-settings",
    "set-output-mode", "set-document-output", "set-cover", "clear-book-part",
    "set-highlight-exclusion",
  ] as const;
export const AUTHORITIES_SETTINGS_CHOICES = {
  sourceMode: ["automatic", "manual-originals", "render"], tabStyle: ["numeric", "alpha", "lower-alpha", "roman", "lower-roman"],
  tableOrder: ["first-reference", "alphabetical", "custom"],
  grouping: ["none", "cases-first", "legislation-first"],
  indexShows: ["tabs", "tabs-and-pages"],
  bookmarks: ["highlights", "headings"],
  tableDelivery: ["native-marks", "native-append", "linked-append", "ruled-append"],
  citationSuffix: ["none", "tab", "custom"],
  tableLocation: ["pages", "pinpoints", "combined"],
  passageMarking: ["none", "margin", "paragraph", "text", "sidelined"],
  scannedPdfPolicy: ["page-margin", "cited-pages", "full"],
  missingSourcePolicy: ["placeholder", "omit"],
  filingMedium: ["electronic", "paper"],
  bookRole: AUTHORITIES_BOOK_ROLES,
  subsequentHistory: ["omit", "include"],
  caseCopy: ["whole", "excerpt"],
  otherCopy: ["whole", "excerpt"],
  legislationCopy: ["length", "whole", "excerpt"],
  supraLinking: ["safest", "safe", "moderate", "aggressive"],
} as const;

const AUTHORITIES_BOOLEAN_SETTINGS = [
  "allowIncomplete", "finalPdf", "linkTabs", "linkPinpoints", "tabPages",
  "rightHandStarts", "sourceText", "foreignCaseLookup", "excerptFirstPage",
  "caseLinks", "indexLinks",
] as const;

const COVER_LIMITS = { courtFileNumber: 100, applicationUnder: 2_000, title: 500, judicialCentre: 100,
  role: 100, address: 1_000, contact: 300, maxParties: 50 } as const;
const SETTINGS_LIMITS = { tabStart: 10_000, tabPrefix: 80, citationSuffixLabel: 120 } as const;

export function decodeAuthoritiesInitialSettings(value: unknown): AuthoritiesInitialSettings {
  return settings(value, true);
}
function settings(value: unknown, initial: true): AuthoritiesInitialSettings;
function settings(value: unknown, initial?: false): Partial<AuthoritiesBuildSettings>;
function settings(value: unknown, initial = false) {
  const item = object(value), allowed = new Set([
    ...Object.keys(AUTHORITIES_SETTINGS_CHOICES), "tabStart", "tabPrefix", "citationSuffixLabel",
    "contextParagraphs", "contextPages", ...AUTHORITIES_BOOLEAN_SETTINGS,
    ...(initial ? ["profileId", "outputMode", "insertIntoDocument"] : []),
  ]);
  if (Object.keys(item).some((key) => !allowed.has(key))) return bad();
  const result: Record<string, unknown> = {};
  for (const [key, values] of Object.entries(AUTHORITIES_SETTINGS_CHOICES))
    if (item[key] !== undefined) result[key] = choice(item[key], values);
  if (item.tabStart !== undefined && (result.tabStart = integer(item.tabStart, 1)) as number > SETTINGS_LIMITS.tabStart) return bad();
  for (const key of ["contextParagraphs", "contextPages"]) if (item[key] !== undefined) result[key] = integer(item[key]);
  if (item.tabPrefix !== undefined) {
    // Preserve intentional trailing spaces in the prefix.
    plain(item.tabPrefix, SETTINGS_LIMITS.tabPrefix); result.tabPrefix = item.tabPrefix;
  }
  if (item.citationSuffixLabel !== undefined) result.citationSuffixLabel = text(item.citationSuffixLabel, SETTINGS_LIMITS.citationSuffixLabel);
  for (const key of AUTHORITIES_BOOLEAN_SETTINGS) if (item[key] !== undefined) result[key] = bool(item[key]);
  if (initial) {
    if (item.profileId !== undefined) result.profileId = choice(item.profileId, authoritiesProfileIds) as AuthoritiesProfileId;
    if (item.outputMode !== undefined) result.outputMode = choice(item.outputMode, AUTHORITIES_ACTION_CHOICES.outputMode);
    if (item.insertIntoDocument !== undefined) result.insertIntoDocument = bool(item.insertIntoDocument);
  }
  return Object.keys(result).length ? result as AuthoritiesInitialSettings : bad();
}

function decodeReference(value: unknown): AuthorityOccurrence["reference"] {
  if (value === null) return null;
  const item = object(value);
  return { kind: choice(item.kind, AUTHORITIES_ACTION_CHOICES.reference),
    targetAuthorityId: text(item.targetAuthorityId) };
}

const CONTACT_FIELDS = ["name", "address", "phone", "fax", "email"] as const;
function cover(value: unknown): AuthoritiesCover {
  const item = object(value), keys = ["courtFileNumber", "partyGroups", "applicationUnder", "title", "judicialCentre", "contact"];
  if (Object.keys(item).some((key) => !keys.includes(key)) ||
      !Array.isArray(item.partyGroups) || item.partyGroups.length > COVER_LIMITS.maxParties) return bad();
  const contact = item.contact === undefined ? undefined : object(item.contact);
  if (contact && Object.keys(contact).some((key) => !(CONTACT_FIELDS as readonly string[]).includes(key))) return bad();
  return { courtFileNumber: plain(item.courtFileNumber, COVER_LIMITS.courtFileNumber),
    applicationUnder: plain(item.applicationUnder, COVER_LIMITS.applicationUnder), title: plain(item.title, COVER_LIMITS.title),
    ...(item.judicialCentre !== undefined && { judicialCentre: plain(item.judicialCentre, COVER_LIMITS.judicialCentre) }),
    // An address keeps its lines.
    ...(contact && { contact: Object.fromEntries(CONTACT_FIELDS.map((key) => [key, key === "address"
      ? lines(contact[key] ?? "", COVER_LIMITS.address) : plain(contact[key] ?? "", COVER_LIMITS.contact)])) as NonNullable<AuthoritiesCover["contact"]> }),
    partyGroups: item.partyGroups.map((value) => {
      const group = object(value);
      if (Object.keys(group).some((key) => !["role", "parties"].includes(key)) ||
          !Array.isArray(group.parties) || group.parties.length > COVER_LIMITS.maxParties) return bad();
      return { role: plain(group.role, COVER_LIMITS.role),
        parties: group.parties.map((party) => plain(party, COVER_LIMITS.title)) };
    }) };
}

export function decodeAuthoritiesUserAction(value: unknown): AuthoritiesUserAction {
  const item = object(value), type = text(item.type, 60);
  if (type === "remove-authority" || type === "use-named-case" || type === "keep-cited-case" || type === "clear-authority-source")
    return { type, authorityId: text(item.authorityId) };
  if (type === "merge-occurrence" || type === "remove-occurrence" || type === "restore-occurrence" || type === "clear-pinpoint")
    return { type, occurrenceId: text(item.occurrenceId) };
  if (type === "set-authority-span" || type === "set-citation-range" || type === "set-pinpoint-span")
    return { type, occurrenceId: text(item.occurrenceId), start: integer(item.start), end: integer(item.end, 1) };
  switch (type) {
    case "add-authority":
      return item.authority !== undefined ? bad() : { type, kind: choice(item.kind, authorityKinds), citation: text(item.citation, 2_000),
        ...(item.name !== undefined && { name: nullableText(item.name, 2_000) }) };
    case "set-stage": return { type, stage: choice(item.stage, AUTHORITIES_ACTION_CHOICES.stage) };
    case "move-authority": return { type, authorityId: text(item.authorityId), toIndex: integer(item.toIndex) };
    case "exclude-authority": return { type, authorityId: text(item.authorityId), excluded: bool(item.excluded) };
    case "set-authority-excerpt": return { type, authorityId: text(item.authorityId), excerpt: bool(item.excerpt) };
    case "set-annotations": {
      if (!Array.isArray(item.entries) || !item.entries.length || item.entries.length > 2_000) return bad();
      return { type, entries: item.entries.map(value => {
        const entry = object(value);
        try { return { authorityId: text(entry.authorityId), bindingRole: text(entry.bindingRole, 300),
          annotations: decodeAnnotationSet(entry.annotations) }; } catch { return bad(); }
      }) };
    }
    case "set-highlight-exclusion": {
      const loc = object(item.locator);
      return { type, authorityId: text(item.authorityId),
        locator: { kind: choice(loc.kind, AUTHORITIES_ACTION_CHOICES.locator), label: text(loc.label, 500) },
        excluded: bool(item.excluded) };
    }
    case "edit-authority": return { type, authorityId: text(item.authorityId),
      kind: choice(item.kind, authorityKinds), citation: text(item.citation, 2_000), name: nullableText(item.name, 2_000) };
    case "rename-authority": return { type, authorityId: text(item.authorityId), displayName: nullableText(item.displayName, 2_000) };
    case "set-authority-tab-label": return { type, authorityId: text(item.authorityId), label: item.label === null ? null : plain(item.label, 100) };
    case "set-authority-link": return { type, authorityId: text(item.authorityId), url: nullableText(item.url, 8192) };
    case "begin-canlii-handoff": return item.pageUrl !== undefined ? bad() : { type, authorityId: text(item.authorityId) };
    case "split-occurrence": return { type, occurrenceId: text(item.occurrenceId), cursor: integer(item.cursor, 1) };
    case "set-pinpoints": {
      if (!Array.isArray(item.pinpoints) || item.pinpoints.length > 50) return bad();
      return { type, occurrenceId: text(item.occurrenceId), ...(item.manual !== undefined && { manual: bool(item.manual) }),
        pinpoints: item.pinpoints.map((v) => { const p = object(v);
          return { start: integer(p.start), end: integer(p.end, 1), ...(p.kind !== undefined && { kind: choice(p.kind, AUTHORITIES_ACTION_CHOICES.pinpoint) }) };
        }) };
    }
    case "add-occurrence": return { type, unitId: text(item.unitId), start: integer(item.start), end: integer(item.end, 1) };
    case "relink-occurrence": return { type, occurrenceId: text(item.occurrenceId), authorityId: nullableText(item.authorityId) };
    case "set-reviewed": return { type, occurrenceId: text(item.occurrenceId), reviewed: bool(item.reviewed) };
    case "set-occurrence-links": {
      if (!Array.isArray(item.links) || !item.links.length || item.links.length > 5_000) return bad();
      return { type, links: item.links.map((v) => { const link = object(v);
        return { occurrenceId: text(link.occurrenceId), url: nullableText(link.url, 8192) }; }) };
    }
    case "set-reference": return { type, occurrenceId: text(item.occurrenceId), reference: decodeReference(item.reference) };
    case "clear-book-part": return { type, slot: choice(item.slot, AUTHORITIES_ACTION_CHOICES.slot) };
    case "set-cover": return { type, cover: cover(item.cover) };
    case "set-profile": return { type, profileId: choice(item.profileId, authoritiesProfileIds) };
    case "set-settings": return { type, settings: settings(item.settings) };
    case "set-output-mode": return { type, outputMode: choice(item.outputMode, AUTHORITIES_ACTION_CHOICES.outputMode) };
    case "set-document-output": return { type, enabled: bool(item.enabled) };
    default: return bad();
  }
}

export function decodeAuthoritiesDiscrepancyAction(value: unknown): {
  id: string; action: AuthoritiesDiscrepancyRequest;
} {
  const item = object(value);
  if (Object.keys(item).sort().join(",") !== "action,id") return bad();
  return { id: text(item.id, 64), action: choice(item.action,
    [...AUTHORITIES_ACTION_CHOICES.discrepancy, "reopen"] as const) };
}

export type { AuthoritiesBuildSettings, AuthoritiesCover, AuthoritiesDocumentSnapshot, AuthoritiesDraft, AuthoritiesImport, AuthoritiesSourceMode, AuthorityCitedCase, AuthorityIdentity, AuthorityOccurrence, AuthoritySourceIdentity, AuthoritySourceLookupFailure, AuthorityTextSpan, AuthoritiesDiscrepancyAction, AuthorityCitationLedger, AuthoritiesUserAction };
export { attachedAuthoritySources, authorityBytesRequired, authoritySourceRequirement, bilingualEnactmentRequired } from "mike/shared/authorities-sources.mjs";
export type { AuthoritySourceLanguage, AttachedAuthoritySource } from "mike/shared/authorities-sources.mjs";
export { same, canliiCasePage, canliiCasePdfUrl, dismiss, authoritiesReview, type AuthoritiesFreshReview, type AuthoritiesInitialSettings, type AuthoritiesAction };

export class AuthoritiesDomainError extends ApplicationError {
  constructor(message: string, status = 400) { super(status, message); }
}

const sourceHash: Check = (value) => typeof value === "string" && exactSourceHash(value);
const strings = list(50_000, checkText);
const pair: Check = (value) => Array.isArray(value) && value.length === 2 &&
  Array.from(value).every(checkInteger);
const linkSpan: Check = (value) => Array.isArray(value) && value.length === 3 && checkInteger(value[0]) && checkInteger(value[1]) &&
  checkText(value[2]);

const choiceCheck = (key: keyof typeof AUTHORITIES_SETTINGS_CHOICES): Check =>
  oneOf(AUTHORITIES_SETTINGS_CHOICES[key]);
const maybeFlag = maybe(flag);
const booleanSettings = Object.fromEntries(AUTHORITIES_BOOLEAN_SETTINGS.map((key) => [key, maybeFlag])) as unknown as Record<
  typeof AUTHORITIES_BOOLEAN_SETTINGS[number], typeof maybeFlag
>;

const settingsShape = closed<AuthoritiesSettings>({
  profileId: checkText, sourceMode: choiceCheck("sourceMode"), tabStyle: choiceCheck("tabStyle"),
  tabStart: maybe((value) => checkInteger(value) && Number(value) >= 1 && Number(value) <= SETTINGS_LIMITS.tabStart),
  tabPrefix: maybe((value) => typeof value === "string" && value.length <= SETTINGS_LIMITS.tabPrefix && !/[\u0000-\u001f\u007f]/u.test(value)),
  tableOrder: choiceCheck("tableOrder"), grouping: maybe(choiceCheck("grouping")),
  indexShows: maybe(choiceCheck("indexShows")), bookmarks: maybe(choiceCheck("bookmarks")),
  citationSuffix: maybe(choiceCheck("citationSuffix")), citationSuffixLabel: maybe(nonempty(SETTINGS_LIMITS.citationSuffixLabel)),
  tableDelivery: choiceCheck("tableDelivery"), tableLocation: choiceCheck("tableLocation"),
  passageMarking: choiceCheck("passageMarking"), scannedPdfPolicy: choiceCheck("scannedPdfPolicy"),
  missingSourcePolicy: choiceCheck("missingSourcePolicy"), filingMedium: maybe(choiceCheck("filingMedium")),
  bookRole: maybe(choiceCheck("bookRole")), subsequentHistory: maybe(choiceCheck("subsequentHistory")),
  caseCopy: maybe(choiceCheck("caseCopy")), otherCopy: maybe(choiceCheck("otherCopy")),
  legislationCopy: maybe(choiceCheck("legislationCopy")), contextParagraphs: maybe(natural), contextPages: maybe(natural),
  supraLinking: maybe(choiceCheck("supraLinking")),
  ...booleanSettings,
});
/** Settings the chosen profile actually offers. */
const buildSettings: Check = (item) => {
  if (!settingsShape(item)) return false;
  const profile = AUTHORITIES_PROFILES.get(item.profileId);
  const filingMedia = profile?.options?.filingMedium?.map(({ value }) => value);
  const bookRoles = profile?.options?.bookRole?.map(({ value }) => value);
  const context = filingMedia
    ? oneOf(filingMedia)(item.filingMedium) : !Object.hasOwn(item, "filingMedium");
  const roleContext = bookRoles
    ? profile?.id === "federal-court" && !Object.hasOwn(item, "bookRole") ||
      oneOf(bookRoles)(item.bookRole)
    : !Object.hasOwn(item, "bookRole");
  return !!profile && !!context && !!roleContext &&
    !(profile.requirements?.markedPassages && item.passageMarking === "none");
};

const boundPdfFields = { bindingRole: trimmed(200), filename: trimmed(500),
  sourceSha256: hash } satisfies FieldTable<AuthoritiesBoundPdf>;
const boundPdf = closed<AuthoritiesBoundPdf>(boundPdfFields);
const bookParts = closed<AuthoritiesBookParts>({ cover: nullable(boundPdf),
  index: nullable(boundPdf), brief: maybe(nullable(boundPdf)) });

const partyGroup = closed<AuthoritiesCover["partyGroups"][number]>({ role: checkPlain(COVER_LIMITS.role),
  parties: list(COVER_LIMITS.maxParties, checkPlain(COVER_LIMITS.title)) });
const contactLines: Check = (value) => typeof value === "string" && value.length <= COVER_LIMITS.address &&
  value.split("\n").every((line) => checkPlain(COVER_LIMITS.address)(line));
const authoritiesCover = closed<AuthoritiesCover>({ courtFileNumber: checkPlain(COVER_LIMITS.courtFileNumber),
  applicationUnder: checkPlain(COVER_LIMITS.applicationUnder), title: checkPlain(COVER_LIMITS.title), partyGroups: list(COVER_LIMITS.maxParties, partyGroup),
  judicialCentre: maybe(checkPlain(COVER_LIMITS.judicialCentre)), contact: maybe(closed<NonNullable<AuthoritiesCover["contact"]>>({
    name: checkPlain(COVER_LIMITS.contact), address: contactLines, phone: checkPlain(COVER_LIMITS.contact),
    fax: checkPlain(COVER_LIMITS.contact), email: checkPlain(COVER_LIMITS.contact) })) });

const authorityKind = oneOf(authorityKinds);
const pinpoint = closed<AuthorityOccurrence["pinpoints"][number]>({
  kind: checkText, text: checkText, start: maybe(checkInteger), end: maybe(checkInteger), first: maybe(checkText), last: maybe(checkText) });
const locator = closed<AuthorityHighlightExclusion>({ kind: checkText, label: checkText });
const snapshot = closed<AuthoritiesDocumentSnapshot>({ documentId: nonempty(200),
  versionId: nonempty(200), sha256: sourceHash });
const importedDocument = tagged<AuthoritiesImport>({ manual: {},
  document: { bindingRole: literal("source"), filename: nonempty(500),
    fileType: oneOf(["docx", "pdf"]), snapshot: nullable(snapshot) } });

const sourceIdentity = closed<AuthoritySourceIdentity>({ provider: checkText, stableSourceId: checkText,
  sourceSha256: sourceHash, version: nullable(checkText), externalUrl: nullable(checkText),
  citationForms: maybe(list(50, nonempty(2000))), canliiUrl: maybe(nullable(checkText)) });
const attachedSource = closed<AttachedAuthoritySource>({ bindingRole: checkText, filename: checkText,
  sourceSha256: hash, sourceUrl: nullable(checkText),
  origin: oneOf(["manual", "original", "reconstructed"]),
  language: oneOf(["en", "fr", "bilingual"]), pageCount: maybe((value) => checkInteger(value) && Number(value) > 0),
  pageLabels: maybe(list(100_000, nullable(checkText))),
  pagesNeedingOcr: maybe(list(100_000, (value) => checkInteger(value) && Number(value) > 0)) });
const decisionShape = tagged<AuthoritySourceDecision>({ unresolved: {}, resolved: {},
  attached: { sources: list(50_000, attachedSource) },
  "pending-canlii": { authorityKey: checkText, pageUrl: checkText } });
/** One source per language, and a bilingual source stands alone. */
const sourceDecision: Check = (value) => {
  if (!decisionShape(value)) return false;
  if (value.kind !== "attached") return true;
  const languages = value.sources.map(({ language }) => language);
  return languages.length > 0 && languages.length <= 2 &&
    new Set(languages).size === languages.length &&
    (!languages.includes("bilingual") || languages.length === 1);
};

const citedCase = closed<AuthorityCitedCase>({ id: hash, citation: checkText, name: checkText,
  named: nullable(closed<NonNullable<AuthorityCitedCase["named"]>>({ citation: checkText, name: checkText })) });
const authorityShape = closed<AuthorityIdentity>({ id: checkText, key: checkText, kind: authorityKind,
  sourceVerificationUrl: maybe((value) => typeof value === "string" && value.startsWith("https:") && isObservedSourceUrl(value)),
  sourceDownloadFailure: maybe(oneOf(["refused", "failed"])),
  sourceLookupFailure: maybe(closed<AuthoritySourceLookupFailure>({
    reason: oneOf(["rate-limited", "error", "timeout", "unreachable", "defect"]),
    retryAfter: nullable((value) => typeof value === "string" && Number.isFinite(Date.parse(value))),
    detail: maybe(checkText), provider: maybe(checkText) })),
  sourceUrl: maybe(isObservedSourceUrl),
  shortNames: maybe(strings), mentionedAs: maybe(checkText),
  citedCase: maybe(citedCase), citationFormat: maybe(oneOf(["database", "docket"])),
  citation: checkText, name: nullable(checkText), displayName: nullable(checkText), tabLabel: maybe(checkText), evidenceIds: strings,
  locators: list(50_000, locator), sourceIdentity: nullable(sourceIdentity), excluded: flag,
  source: sourceDecision, highlightExclusions: maybe(list(500, locator)),
  annotations: maybe(isJsonRecord), excerpt: maybe(flag), userAdded: maybe(literal(true)),
  scanOnly: maybe(literal(true)), historyOf: maybe(checkText), canlii: maybe(list(500, isJsonRecord)) });
/** Import provenance and hand entry are exclusive: one authority is only ever one of them. */
const authority: Check = (value) =>
  authorityShape(value) && !(value.scanOnly && value.userAdded);

const spanFields = { start: checkInteger, end: checkInteger, text: checkText } satisfies FieldTable<AuthorityTextSpan>;
const authoritySpan = closed<AuthorityTextSpan>(spanFields);
const unitSource = closed<NonNullable<AuthoritiesReviewUnit["source"]>>({
  documentId: checkText, textSha256: checkText, coordinateSpace: oneOf(["source_utf16"]),
  nodeIds: strings, lineIds: strings,
  ranges: list(100_000, closed<{ start: number; end: number }>({ start: checkInteger, end: checkInteger })),
  mappings: list(100_000, closed<NonNullable<AuthoritiesReviewUnit["source"]>["mappings"][number]>({ start: checkInteger, end: checkInteger, sourceStart: checkInteger, sourceEnd: checkInteger, lineId: checkText })),
});
const unitFields = { source: maybe(unitSource), id: checkText, kind: oneOf(["body", "footnote"]), ordinal: checkInteger,
  footnoteId: nullable(checkInteger), noteNumber: maybe(checkInteger), noteMark: maybe(checkText),
  restartSequence: maybe(checkInteger), path: maybe(list(1_000, checkInteger)),
  links: maybe(list(50_000, linkSpan)), footnoteRefs: list(50_000, pair),
  pageNumbers: list(50_000, checkInteger), text: checkText,
} satisfies FieldTable<Omit<AuthoritiesReviewUnit, "occurrenceIds" | "parts">>;
const notePart = closed<AuthorityNotePart>({ start: checkInteger, end: checkInteger, text: checkText, reference: checkText, firstPage: maybe(checkText),
  anchors: maybe(strings), resolvedUrl: maybe(checkText), jurisdictionPriority: maybe(strings),
  anchorSpans: maybe(list(1_000, pair)),
  fields: closed<AuthorityNotePart["fields"]>({ status: maybe(checkText), corrected: checkText, kind: checkText, link_candidate: maybe(checkText),
    pinpoint_fragments: strings, page_pinpoints: strings, bare_citation: checkText, citation_with_style: checkText, short_form: checkText,
    reasons: maybe(strings) }) });
const reviewUnit = closed<AuthoritiesReviewUnit>({ ...unitFields, occurrenceIds: strings, parts: maybe(list(50_000, notePart)) });
const referenceCheck = closed<NonNullable<AuthorityOccurrence["reference"]>>({
  kind: oneOf(AUTHORITIES_ACTION_CHOICES.reference), targetAuthorityId: checkText, originId: maybe(checkText),
  namedId: maybe(checkText) });
const occurrence = closed<AuthorityOccurrence>({ id: checkText, unitId: checkText, ...spanFields,
  authoritySpan, coreSpan: authoritySpan, pinpointSpan: nullable(authoritySpan),
  pinpointPhrase: maybe(authoritySpan), kind: (value) => authorityKind(value) || value === "reference", citation: checkText,
  key: maybe(checkText), authorityId: nullable(checkText), reference: nullable(referenceCheck),
  referenceKind: maybe(oneOf(AUTHORITIES_ACTION_CHOICES.reference)),
  pinpoints: list(50_000, pinpoint), pinpointManual: maybe(literal(true)), evidenceIds: strings,
  sourceTextSha256: checkText, localOrdinal: checkInteger, reviewed: flag, link: maybe(isObservedSourceUrl) });

const draftShape = closed<AuthoritiesDraft>({
  schemaVersion: literal("beaver.authorities-draft.v1"), import: importedDocument,
  bindings: (value) => !!decodeWorkProductBindings(value),
  outputMode: oneOf(AUTHORITIES_ACTION_CHOICES.outputMode),
  stage: maybe(oneOf(AUTHORITIES_ACTION_CHOICES.stage)),
  settings: buildSettings, cover: authoritiesCover, bookParts,
  insertIntoDocument: flag, units: list(50_000, reviewUnit),
  occurrences: dictionary(occurrence), authorities: dictionary(authority),
  authorityOrder: list(50_000, nonempty(200)),
  discrepancyDecisions: dictionary(oneOf(AUTHORITIES_ACTION_CHOICES.discrepancy), hash),
  discrepancyCorrections: maybe(dictionary(closed<AuthoritiesDiscrepancyCorrectionRecord>({
    revisions: list(10_000, checkInteger),
    authority: maybe(closed<NonNullable<AuthoritiesDiscrepancyCorrectionRecord["authority"]>>({ id: checkText, citation: checkText, name: nullable(checkText),
      citedCase })) }))),
  dismissedOccurrences: maybe(dictionary(closed<AuthoritiesDismissedOccurrence>({
    occurrence, authority: nullable(authority) }))),
});

/** Rejects malformed generic JSON before it can enter the typed Authorities reducer. */
export function decodeAuthoritiesDraft(stored: unknown): AuthoritiesDraft | null {
  try {
    return draftShape(stored) && !checkDraftValidation(stored, false).length ? stored : null;
  } catch { return null; }
}

const hasDuplicates = <T,>(items: readonly T[]) => new Set(items).size !== items.length;
/** What the draft's schema cannot say: its settings against its court, and how its parts refer to one another. */
export function validateAuthoritiesDraft(draft: AuthoritiesDraft): string[] {
  return checkDraftValidation(draft, true);
}

function checkDraftValidation(draft: AuthoritiesDraft, checkSettingsShape: boolean): string[] {
  const errors: string[] = [];
  const check = (ok: boolean, message: string) => { if (!ok) errors.push(message); };
  if (checkSettingsShape) check(buildSettings(draft.settings), "Invalid Authorities settings.");
  const profile = AUTHORITIES_PROFILES.get(draft.settings?.profileId as AuthoritiesProfileId);
  check(!profile?.locked?.outputMode || draft.outputMode === profile.locked.outputMode, "Output mode conflicts with the court profile.");
  check(!profile?.locked?.settings || !Object.entries(profile.locked.settings).some(
    ([key, value]) => draft.settings[key as keyof AuthoritiesBuildSettings] !== value), "Output settings conflict with the court profile.");
  check(!draft.insertIntoDocument || draft.import.kind === "document", "Filing output requires an imported document.");
  check(draft.settings.citationSuffix !== "custom" || !!draft.settings.citationSuffixLabel?.trim(), "Type the words before the tab number.");
  check(!draft.settings.finalPdf || draft.import.kind === "document", "Final PDF export requires an imported document.");
  check(draft.import.kind !== "document" || !!draft.bindings[draft.import.bindingRole], "Imported document binding is missing.");
  const usedBindings = new Set<string>(draft.import.kind === "document" ? [draft.import.bindingRole] : []);
  const claim = (role: string, missingMessage: string) => {
    check(!!draft.bindings[role], missingMessage);
    check(!usedBindings.has(role), `Binding is assigned more than once: ${role}`);
    usedBindings.add(role);
  };
  for (const [slot, label] of [["cover", "the custom cover"], ["index", "the custom index"], ["brief", "the brief PDF"]] as const) {
    const part = draft.bookParts[slot];
    if (part) claim(part.bindingRole, `Binding is missing for ${label}.`);
  }
  const authorityCount = Object.keys(draft.authorities).length;
  check(draft.authorityOrder.length === authorityCount && !hasDuplicates(draft.authorityOrder) &&
    draft.authorityOrder.every((id) => Object.hasOwn(draft.authorities, id)),
    "Authority order must contain every authority exactly once.");
  const keys = new Set<string>();
  for (const [id, authority] of Object.entries(draft.authorities)) {
    check(id === authority.id && !!authority.key && !keys.has(authority.key) && !!authority.citation.trim(),
      `Invalid or duplicate authority identity: ${id}`);
    check(!hasDuplicates(authority.evidenceIds) && !hasDuplicates(authority.locators.map(({ kind, label }) => `${kind}\0${label}`)),
      `Invalid evidence receipts for authority: ${id}`);
    check(!authority.highlightExclusions || !hasDuplicates(authority.highlightExclusions.map(({ kind, label }) => `${kind}\0${label}`)),
      `Invalid highlight exclusions for authority: ${id}`);
    if (authority.annotations !== undefined) try {
      const values = jsonRecord(authority.annotations);
      if (!values || Object.keys(values).length > 100) throw new Error();
      for (const [role, value] of Object.entries(values)) {
        if (!role.trim() || role.length > 300) throw new Error();
        decodeAnnotationSet(value);
      }
    } catch { errors.push(`Invalid annotations for authority: ${id}`); }
    keys.add(authority.key);
    const identity = authority.sourceIdentity;
    check(authority.source.kind !== "resolved" || !!identity, `Resolved source identity is missing for authority: ${id}`);
    check(authority.source.kind !== "unresolved" || !identity, `Unresolved authority has a grounded source identity: ${id}`);
    check(authority.source.kind !== "pending-canlii" || authority.source.authorityKey === authority.key, `Invalid CanLII handoff for authority: ${id}`);
    if (authority.source.kind === "attached")
      for (const source of authority.source.sources) claim(source.bindingRole, `Attached source binding is missing for authority: ${id}`);
  }
  for (const role of Object.keys(draft.bindings)) check(usedBindings.has(role), `Unused binding: ${role}`);
  const seenUnits = new Set<string>(), seenOccurrences = new Set<string>();
  for (const unit of draft.units) {
    check(!!unit.id && !seenUnits.has(unit.id), `Duplicate review unit: ${unit.id}`);
    seenUnits.add(unit.id);
    check(!unit.pageNumbers.some((page) => page < 1) && !hasDuplicates(unit.pageNumbers), `Invalid review-unit pages: ${unit.id}`);
    check(!unit.footnoteRefs.some(([footnoteId, offset]) => footnoteId < 0 || offset < 0 || offset > unit.text.length),
      `Invalid footnote reference anchor: ${unit.id}`);
    if (unit.source) {
      const source = unit.source, lineIds = new Set(source.lineIds);
      let prior = 0;
      const invalid = source.mappings.some((mapping, index) => {
        const range = source.ranges[index];
        const badMapping = mapping.start < prior || mapping.end <= mapping.start || mapping.end > unit.text.length ||
          mapping.sourceStart < 0 || mapping.sourceEnd - mapping.sourceStart !== mapping.end - mapping.start ||
          !lineIds.has(mapping.lineId) || range?.start !== mapping.sourceStart || range?.end !== mapping.sourceEnd;
        prior = mapping.end;
        return badMapping;
      });
      check(!invalid && source.ranges.length === source.mappings.length && !!source.documentId && !!source.textSha256,
        `Invalid review-unit source mapping: ${unit.id}`);
    }
    let end = -1;
    for (const id of unit.occurrenceIds) {
      const occurrence = draft.occurrences[id];
      if (!occurrence || seenOccurrences.has(id) || occurrence.id !== id || occurrence.unitId !== unit.id) {
        errors.push(`Invalid occurrence membership: ${id}`); continue;
      }
      seenOccurrences.add(id);
      check(occurrence.start >= end && occurrence.start >= 0 && occurrence.end > occurrence.start &&
        occurrence.text === unit.text.slice(occurrence.start, occurrence.end), `Invalid occurrence span: ${id}`);
      const inUnit = ({ start, end }: { start?: number; end?: number }) => Number.isInteger(start) &&
        Number.isInteger(end) && start! >= 0 && end! > start! && start! < unit.text.length;
      const pinned = [...(occurrence.pinpointSpan ? [occurrence.pinpointSpan] : []),
        ...(occurrence.pinpointPhrase ? [occurrence.pinpointPhrase] : [])];
      check(![occurrence.authoritySpan, occurrence.coreSpan, ...pinned].some((span) => !inUnit(span) ||
          span.text !== unit.text.slice(span.start, span.end)) &&
        ![occurrence.authoritySpan, occurrence.coreSpan].some((span) =>
          span.start < occurrence.start || span.end > occurrence.end) &&
        !occurrence.pinpoints.some((item) => (item.start !== undefined || item.end !== undefined) && !inUnit(item)) &&
        occurrence.coreSpan.start >= occurrence.authoritySpan.start && occurrence.coreSpan.end <= occurrence.authoritySpan.end,
      `Invalid reviewed citation boundaries: ${id}`);
      end = occurrence.end;
      check(!occurrence.authorityId || !!draft.authorities[occurrence.authorityId], `Unknown authority on occurrence: ${id}`);
      check(!occurrence.reference || (occurrence.reference.targetAuthorityId === occurrence.authorityId &&
        !!draft.authorities[occurrence.reference.targetAuthorityId]), `Invalid reference target: ${id}`);
      check(!!occurrence.sourceTextSha256 && occurrence.localOrdinal >= 0, `Invalid carry-forward identity: ${id}`);
    }
  }
  for (const id of Object.keys(draft.occurrences)) check(seenOccurrences.has(id), `Occurrence is outside a review unit: ${id}`);
  return errors;
}



const sharedDraft = createDraftStateEngine({
  DomainError: AuthoritiesDomainError, sha256, validateDraft: validateAuthoritiesDraft,
});
export const {
  authoritiesProfile, createAuthoritiesDraft, editAuthoritiesDraft,
  reduceAuthoritiesDraft, updateAuthoritiesDraft,
  applyAuthoritiesInitialSettings, applyGatheredActions, applyPureAuthoritiesAction,
  refresh, authoritySeedFromReceipts, authorityCitationForms, citationForms,
} = sharedDraft;
const { reviewItem, placePinpoints, removeUnusedDetections } = sharedDraft;



export const authorityCitationServices = {
  key: (value: string) => structureNative().citationLookupKeys([value])[0],
  occurrences: (value: string, offset?: number) => structureNative().citationOccurrencesInText(value, offset),
  references: (value: string, offset?: number) => structureNative().authorityReferencesInText(value, offset),
};
type CitationServices = typeof authorityCitationServices;

type AttachOptions = { origin?: "manual" | "original" | "reconstructed"; sourceUrl?: string | null; pageCount?: number;
  pageLabels?: Array<string | null>; pagesNeedingOcr?: number[] };
export function attachAuthorityPdf(draft: AuthoritiesDraft, authority: AuthorityIdentity,
  binding: WorkProductInput, filename: string, sourceSha256: string, language: AuthoritySourceLanguage, options: AttachOptions = {}) {
  return updateAuthoritiesDraft(draft, attachSourceAction(draft, authority, binding, filename, sourceSha256, language, options));
}

/** The action that attaches a PDF to an authority, as its language's source (replacing it where there is one). */
export function attachSourceAction(draft: AuthoritiesDraft, authority: AuthorityIdentity,
  binding: WorkProductInput, filename: string,
  sourceSha256: string, language: AuthoritySourceLanguage, { origin = "manual",
    sourceUrl = authority.source.kind === "pending-canlii" ? authority.source.pageUrl
      : attachedAuthoritySources(authority.source).find(source => source.language === language)?.sourceUrl
        ?? authority.sourceIdentity?.externalUrl ?? null, pageCount, pageLabels, pagesNeedingOcr }: AttachOptions = {}): AuthoritiesAction {
  return { type: "attach-source", authorityId: authority.id, bindingRole:
    attachedAuthoritySources(authority.source).find(source => source.language === language)?.bindingRole
      ?? unusedRole(draft, `authority:${sha256(authority.key).slice(0, 24)}:${language}`),
    binding, filename, sourceSha256, sourceUrl, language, origin, pageCount, pageLabels, pagesNeedingOcr };
}

/** A merged-away authority keeps its role inside the survivor, so the same key can recur. */
function unusedRole(draft: AuthoritiesDraft, role: string) {
  let candidate = role;
  for (let index = 2; Object.hasOwn(draft.bindings, candidate); index += 1) candidate = `${role}:${index}`;
  return candidate;
}

/** The style of cause a decision prints before its own citation, as a CanLII PDF opens:
 *  "Citation: Pell v Marlow Holdings, 2030 ABKB 12" gives "Pell v Marlow Holdings". `keys` name
 *  the decision. A caption that is not a plain "Name, citation" (a label such as "Neutral
 *  citation:" or a heading's bracket read into the name) names nothing. */
const captionStyleOfCause = (text: string, keys: readonly string[]) => structureNative().captionStyleOfCause(text, keys);

/** The parties a decision's caption names, as its outline reads the matter before its reasons: each block of lines
 *  ending at a party's role ("Appellant", "Respondents"), from the line after the previous role or a "Between:", or
 *  from the first caption line after a label, whose own lines run on below it ("CORAM: A J.A." over "B J.A."). The
 *  bench and counsel come under labels or after the last role, outside every block. */
function captionParties(text: string) {
  const parties: string[] = [];
  let block: string[] | null = null;
  for (const entry of structureNative().textOutline(text, "cases")) {
    if (entry.kind === "paragraph") break;
    const words = entry.text ?? "";
    if (entry.role === "party") { parties.push(...block ?? []); block = []; }
    else if (entry.role === "labelled" || entry.role === "counsel" || entry.kind === "heading") block = null;
    else if (words.trimEnd().endsWith(":")) block = [];
    else if (block || entry.role === "caption") (block ??= []).push(words);
  }
  return parties;
}

/** A source whose parties share no distinctive name with the manuscript's case: neither its title nor, where its
 *  text is given, any party its caption names. A title can name a few of many parties (A2AJ's "msi Spergel Inc. v.
 *  I.F. Propco Holdings" for the case cited as "Dilollo, Re", whose caption names "the Estate of Cosimo Dilollo"). */
export function caseNameMismatch(authority: AuthorityIdentity,
  source: { citation: string; name: string | null; searchText?: () => string }): AuthorityCitedCase | null {
  const styled = authority.mentionedAs || authority.name;
  if (authority.kind !== "case" || !source.name || !styled?.trim()) return null;
  const agreement = (other: string) => structureNative().caseNamesAgree([styled, ...authority.shortNames ?? []], other);
  if (agreement(source.name).agrees) return null;
  const parties = source.searchText ? captionParties(source.searchText()) : [];
  // A caption whose parties give no distinctive name (the Crown alone) tells nothing.
  const caption = parties.length ? agreement(parties.join("\n")) : null;
  return caption?.agrees && caption.other.length ? null : otherCase(authority, source.citation, source.name);
}
/** The other case an authority's citation or PDF names, as a decision to make. */
const otherCase = (authority: AuthorityIdentity, citation: string, name: string): AuthorityCitedCase =>
  ({ id: canonicalJsonSha256(["beaver.authorities-cited-case.v1", authority.id, citation, name]), citation, name, named: null });

/** The case still without a PDF that a PDF found in the watched folder is, when exactly one: by
 *  the citation its native opening prints, else by exact agreement
 *  with A2AJ's text of the decision (`reference`); a scan by its file name alone. */
export async function folderPdfAuthority(draft: AuthoritiesDraft, { filename, bytes }: { filename: string; bytes: Uint8Array },
  reference: (authority: AuthorityIdentity) => Promise<string>) {
  const requirements = authoritiesProfile(draft.settings.profileId).requirements;
  const records = Object.values(draft.authorities).filter((authority) => authority.kind === "case" &&
    !authority.excluded && authority.source.kind !== "attached" && authorityPdfRequired(draft, authority, requirements))
    .map((authority) => ({ authority, citation: authority.citation, aliases: authorityCitationForms(draft, authority.id) }));
  if (!records.length) return null;
  const native = structureNative(), opening = await native.pdfOpening(bytes);
  if (opening.pageCount > 2_000) throw new ApplicationError(400, "This PDF exceeds the 2,000-page inspection limit.");
  const match = await matchFolderPdf(filename, opening.pages, records, native, ({ authority }) => reference(authority));
  return match?.record.authority.id ?? null;
}

/** The other case a PDF opens with, as the watched folder's matcher reads its opening citation, named by its caption
 *  where it prints one; null where it opens with the case's own citation or with none that can be read (a scan). A
 *  case awaiting its CanLII or publisher PDF is that citation; any other case's PDF may open with a parallel citation
 *  of the same decision, so it is another case only where its caption shares no party's name with the case's. */
function openingOtherCase(draft: AuthoritiesDraft, authority: AuthorityIdentity, pages: string[]) {
  const opening = pages.map((page) => ({ lines: page.split("\n").map((text) => ({ text })) }));
  const native = structureNative(), identities = headerIdentities(opening, native);
  if (!identities.length) return null;
  try { verifyIdentity(opening, { citation: authority.citation, aliases: authorityCitationForms(draft, authority.id) }, native); }
  catch {
    const own = identities.find(({ family }) => family === "neutral") ?? identities[0];
    // A citation the engine reads no lookup key of (its key is null) names no case to match the caption against.
    const name = captionStyleOfCause(pages[0] ?? "", own.key ? [own.key] : []);
    if (authority.source.kind === "pending-canlii" || authority.sourceVerificationUrl)
      return { citation: own.text, name: name ?? own.text };
    return name && caseNameMismatch(authority, { citation: own.text, name, searchText: () => pages.join("\n") })
      ? { citation: own.text, name } : null;
  }
  return null;
}

/** A PDF whose opening citation or caption names another case is flagged as a different case; its caption fills a
 *  missing style of cause. Auto-fetch only fills authorities still without PDFs; manual uploads may replace them. */
async function authorityPdfCaption(draft: AuthoritiesDraft, authorityId: string, bytes: Uint8Array, autoFetched = false) {
  const authority = draft.authorities[authorityId];
  if (autoFetched && authority?.source.kind === "attached")
    throw new ApplicationError(400, `${authority.citation} already has a PDF; it was not replaced.`);
  if (!authority || authority.kind !== "case") return draft;
  const pages = structureNative().pdfPageTexts((await plainAuthorityPdf(bytes)).document).slice(0, 2);
  const other = openingOtherCase(draft, authority, pages);
  const native = structureNative();
  const name = other ? null : captionStyleOfCause(pages[0] ?? "", native.a2ajAliasGroups(a2ajStorePath(),
    native.citationLookupKeys(authorityCitationForms(draft, authorityId))).flatMap(({ keys }) => keys));
  if (!other && !name) return draft;
  const mismatch = other ? otherCase(authority, other.citation, other.name)
    : caseNameMismatch(authority, { citation: authority.citation, name, searchText: () => pages.join("\n") });
  const checked = mismatch || authority.citedCase
    ? updateAuthoritiesDraft(draft, { type: "set-cited-case", authorityId, citedCase: mismatch }) : draft;
  return name && !authority.name && !authority.displayName
    ? updateAuthoritiesDraft(checked, { type: "rename-authority", authorityId, displayName: name }) : checked;
}

export function attachAuthoritiesBookPdf(draft: AuthoritiesDraft, input: {
  slot: AuthoritiesBookSlot;
}, binding: WorkProductInput, filename: string,
sourceSha256: string) {
  if (input.slot === "brief" && (draft.import.kind !== "document" || draft.import.fileType !== "docx")) {
    throw new ApplicationError(400, "Only a Word brief takes a separate brief PDF");
  }
  const pdf = { bindingRole: draft.bookParts[input.slot]?.bindingRole ?? `book:${input.slot}:${input.slot}`, filename,
    sourceSha256 };
  return updateAuthoritiesDraft(draft, { type: "set-book-part", slot: input.slot, pdf, binding });
}

const sameValue = (values: unknown[]) => values.length > 0 && values.every((value) => same(value, values[0]));
const parsedKind = ({ kind }: CitationOccurrence): AuthorityKind => kind === "statute"
  ? "legislation" : kind === "journal" || kind === "book" ? "commentary"
  : kind === "parliamentary" ? "other" : kind;
const lookupKey = (sources: CitationServices, text: string) => {
  try { return sources.key(text).trim(); } catch { return ""; }
};
/**
 * An authority is keyed by its core citation, as the scan keys it: "R. v. Grant,
 * 2009 SCC 32" and "2009 SCC 32" are one authority, not two. Any citation text a
 * user or the assistant supplies goes through the same core extraction the
 * detector uses, so manual and detected identities cannot drift apart.
 */
const citationKey = (sources: CitationServices, citation: string) => {
  const matches = sources.occurrences(citation);
  return lookupKey(sources, matches.length === 1 ? matches[0].spans.coreSpan.text : citation);
};
/** The authority a citation key already names, whatever citation form listed it. */
const knownAuthority = (draft: AuthoritiesDraft, key: string, sources: CitationServices) => {
  if (!key) return null;
  const authorities = Object.values(draft.authorities);
  return authorities.find((item) => item.key === key) ??
    authorities.find((item) => citationKey(sources, item.citation) === key) ?? null;
};
const textKey = (kind: AuthorityKind, citation: string) => `manual:${sha256(`${kind}\0${citation}`).slice(0, 24)}`;
const textAuthority = (citation: string): AuthorityIdentity => ({
  id: textKey("other", citation), key: textKey("other", citation), kind: "other", citation, name: null,
  displayName: null, excluded: false, evidenceIds: [], locators: [], sourceIdentity: null,
  source: { kind: "unresolved" }, scanOnly: true,
});
/** The name a citation's style of cause gives it, where the brief styles it as a name. */
const styledName = (match: CitationOccurrence) =>
  match.reasons.includes("same_text_style") ? match.shortForm?.trim() || null : null;
const parsedAuthority = (match: CitationOccurrence, key: string): AuthorityIdentity => ({
  id: key, key, kind: parsedKind(match), citation: match.spans.coreSpan.text,
  ...(["database", "docket"].includes(match.format ?? "")
    ? { citationFormat: match.format as "database" | "docket" } : {}),
  name: styledName(match), displayName: null, excluded: false, evidenceIds: [], locators: [],
  sourceIdentity: null,
  source: { kind: "unresolved" }, scanOnly: true,
});

function trimBounds(text: string, start: number, end: number) {
  while (start < end && /\s/u.test(text[start])) start += 1;
  while (end > start && /\s/u.test(text[end - 1])) end -= 1;
  return { start, end };
}

function manualOccurrence(draft: AuthoritiesDraft, unit: AuthoritiesDraft["units"][number],
  rawStart: number, rawEnd: number, donors: AuthorityOccurrence[], sources: CitationServices) {
  const { start, end } = trimBounds(unit.text, rawStart, rawEnd);
  if (start >= end) throw new ApplicationError(400, "The edit must leave citation text on both sides");
  const text = unit.text.slice(start, end);
  const matches = sources.occurrences(text, start), match = matches.length === 1 ? matches[0] : null;
  const key = match ? lookupKey(sources, match.spans.coreSpan.text) : "";
  const authority = knownAuthority(draft, key, sources);
  const donorIds = donors.map(({ authorityId }) => authorityId);
  const parsed = sources.references(text, start);
  const selectedReference = !matches.length && parsed.length === 1 ? parsed[0] : null;
  const donorReferences = donors.map(({ reference }) => reference);
  const reference = selectedReference && sameValue(donorReferences) && donorReferences[0] &&
    donors.every((donor) => {
      const [prior, ...more] = sources.references(donor.text, donor.start);
      return donor.authorityId === donor.reference?.targetAuthorityId && prior && !more.length &&
        prior.spans.coreSpan.start === selectedReference.spans.coreSpan.start &&
        prior.kind === selectedReference.kind && prior.spans.coreSpan.text === selectedReference.spans.coreSpan.text &&
        prior.noteNumber === selectedReference.noteNumber;
    }) ? structuredClone(donorReferences[0]) : null;
  // A supra, ibid or short form keeps only the target its donors resolved for it: split out of
  // another citation, it does not inherit that citation's authority.
  const authorityId = match ? authority?.id ?? (sameValue(donorIds) &&
      donors.every(({ citation }) => citation === match.spans.coreSpan.text) ? donorIds[0] : null)
    : selectedReference || donors.some(({ kind }) => kind === "reference") ? reference?.targetAuthorityId ?? null
    : sameValue(donorIds) ? donorIds[0] : null;
  const read = match ?? selectedReference;
  const occurrence: AuthorityOccurrence = {
    id: `${unit.id}:manual:${start}:${end}`, unitId: unit.id, start, end, text,
    ...read?.spans ?? { authoritySpan: { start, end, text }, coreSpan: { start, end, text }, pinpointSpan: null },
    kind: selectedReference ? "reference" : match ? parsedKind(match)
      : sameValue(donors.map(({ kind }) => kind)) ? donors[0].kind : "other",
    citation: read?.spans.coreSpan.text ??
      (sameValue(donors.map(({ citation }) => citation)) ? donors[0].citation : text.trim()),
    authorityId, reference, referenceKind: selectedReference?.kind,
    pinpoints: read?.pinpoints ?? [],
    evidenceIds: [...new Set(donors.flatMap(({ evidenceIds }) => evidenceIds))].sort(),
    // A unit's own text hash, except where donors carry the hash the import recorded.
    sourceTextSha256: donors[0]?.sourceTextSha256 ?? unit.occurrenceIds
      .map((id) => draft.occurrences[id]?.sourceTextSha256).find(Boolean) ?? sha256(unit.text),
    localOrdinal: start, reviewed: true,
  };
  const discovered = match && key && !authority ? parsedAuthority(match, key) : null;
  if (discovered) occurrence.authorityId = discovered.id;
  return { occurrence, discovered, parsedName: match && styledName(match) };
}

/** The authority each reference names, as the engine resolves the brief, its notes numbered as the brief numbers them:
 *  the full citation its chain ends at, else the citation found in the note's part it names (a report or a book the
 *  engine reads no citation in, added by hand). */
function referenceTargets(draft: AuthoritiesDraft, references: AuthorityOccurrence[], sources: CitationServices) {
  let text = "";
  const notes: NoteRange[] = [], starts = new Map<string, number>();
  for (const item of draft.units) {
    starts.set(item.id, text.length);
    if (item.kind === "footnote" && typeof item.noteNumber === "number")
      notes.push({ number: item.noteNumber, start: text.length, end: text.length + item.text.length, sequence: 0 });
    text += `${item.text}\n\n`;
  }
  const { citations, sourceParts, resolutions = [] } = structureNative().citationExtract(text, { resolve: true, notes }, "utf16");
  return new Map(references.map((occurrence) => {
    const at = starts.get(occurrence.unitId) ?? 0, { start, end } = occurrence.coreSpan;
    const index = citations.findIndex(({ form, span }) => form !== "full" && span.start < at + end && at + start < span.end);
    let target: Citation | undefined = citations[index];
    while (target && target.form !== "full") target = target.antecedent == null ? undefined : citations[target.antecedent];
    const part = sourceParts[resolutions.find((resolution) => resolution.index === index)?.sourcePart ?? -1];
    const named = part && Object.values(draft.occurrences).find((item) => item.authorityId && !item.referenceKind &&
      part.start <= (starts.get(item.unitId) ?? -1) + item.start && (starts.get(item.unitId) ?? -1) + item.start < part.end);
    return [occurrence.id, target?.key ? knownAuthority(draft, target.key, sources)
      : named ? draft.authorities[named.authorityId!] ?? null : null] as const;
  }));
}

function trimmedRange(unit: AuthoritiesDraft["units"][number], rawStart: number, rawEnd: number) {
  if (!Number.isSafeInteger(rawStart) || !Number.isSafeInteger(rawEnd) ||
      rawStart < 0 || rawEnd <= rawStart || rawEnd > unit.text.length) {
    throw new ApplicationError(400, "Select text inside this citation unit");
  }
  const { start, end } = trimBounds(unit.text, rawStart, rawEnd);
  if (start === end) throw new ApplicationError(400, "Select citation text");
  return { start, end, text: unit.text.slice(start, end) };
}

function copyPinpoints(target: AuthorityOccurrence, source: Pick<AuthorityOccurrence, "pinpoints" | "pinpointSpan" | "pinpointPhrase" | "pinpointManual">) {
  Object.assign(target, { pinpoints: structuredClone(source.pinpoints), pinpointSpan: source.pinpointSpan ?? null },
    source.pinpointManual && { pinpointManual: source.pinpointManual });
  if (source.pinpointPhrase) target.pinpointPhrase = source.pinpointPhrase;
  else delete target.pinpointPhrase;
}

function selectedRange(draft: AuthoritiesDraft, occurrenceId: string, start: number, end: number) {
  const { occurrence, unit } = reviewItem(draft, occurrenceId);
  return { occurrence, unit, ...trimmedRange(unit, start, end) };
}

const intersects = (start: number, end: number, span: { start: number; end: number }) =>
  start < span.end && span.start < end;

function correctionDonors(draft: AuthoritiesDraft,
  selected: ReturnType<typeof selectedRange>) {
  const siblings = selected.unit.occurrenceIds.flatMap((id) => {
    const item = draft.occurrences[id];
    return item && id !== selected.occurrence.id &&
      intersects(selected.start, selected.end, item) ? [item] : [];
  });
  if (siblings.some(({ start, end }) => start < selected.start || end > selected.end)) {
    throw new ApplicationError(400, "Select the complete overlapping citation");
  }
  return { donors: [selected.occurrence, ...siblings],
    absorbedIds: siblings.map(({ id }) => id) };
}

function chosenAuthorityMatch(matches: CitationOccurrence[], occurrence: AuthorityOccurrence,
  draft: AuthoritiesDraft, sources: CitationServices) {
  const routed = matches.filter(({ kind, reasons }) =>
    kind === "case" && reasons.includes("provider_routing"));
  if (routed.length > 1) throw new ApplicationError(400,
    "Select one complete authority citation");
  if (routed.length === 1) return routed[0];
  if (matches.length === 1) return matches[0];
  if (!matches.length) return null;
  const current = draft.authorities[occurrence.authorityId ?? ""];
  const matching = matches.filter((match) => match.spans.coreSpan.text === occurrence.citation ||
    !!current && lookupKey(sources, match.spans.coreSpan.text) === current.key);
  const keys = new Set(matches.map((match) => lookupKey(sources, match.spans.coreSpan.text))
    .filter(Boolean));
  if (matching.length === 1) return matching[0];
  if (keys.size === 1) return matches.find((match) =>
    lookupKey(sources, match.spans.coreSpan.text) === [...keys][0])!;
  throw new ApplicationError(400, "Select one complete authority citation");
}

function correctOccurrenceSpan(draft: AuthoritiesDraft,
  action: Extract<AuthoritiesUserAction, { type: "set-authority-span" | "set-pinpoint-span" }>,
  sources: CitationServices) {
  const selected = selectedRange(draft, action.occurrenceId, action.start, action.end);
  const occurrence = structuredClone(selected.occurrence);
  if (action.type === "set-pinpoint-span") {
    // The pinpoints written in the selection replace the citation's; its range stays as it is.
    // Those the citation's own grammar reads after it come first, then any the words around give.
    if (intersects(selected.start, selected.end, occurrence.authoritySpan))
      throw new ApplicationError(400, "Select the pinpoint without the authority");
    const from = Math.min(occurrence.authoritySpan.start, selected.start);
    const stretch = selected.unit.text.slice(from, Math.max(occurrence.authoritySpan.end, selected.end));
    const match = sources.occurrences(stretch, from).find((item) => lookupKey(sources, item.spans.coreSpan.text) ===
      draft.authorities[occurrence.authorityId ?? ""]?.key);
    const chosen = (item: { start: number; end: number }) => item.end > selected.start && item.start < selected.end;
    const owner = (match ? [match] : occurrence.kind === "reference" ? sources.references(stretch, from) : [])
      .find((item) => item.pinpoints.some(chosen));
    const pinpoints = owner ? owner.pinpoints.filter(chosen)
      : pinpointsAt(selected.unit.text, selected.start, selected.end, true);
    if (!pinpoints.length) throw new ApplicationError(400, "Select a complete pinpoint for this authority");
    return placePinpoints(draft, occurrence, selected.unit, pinpoints);
  }
  if (!intersects(selected.start, selected.end, occurrence)) {
    throw new ApplicationError(400, "Select the citation being corrected");
  }
  const { donors, absorbedIds } = correctionDonors(draft, selected);
  const evidenceIds = [...new Set(donors.flatMap((item) => item.evidenceIds))].sort();
  if (occurrence.pinpointSpan && intersects(selected.start, selected.end,
    occurrence.pinpointSpan)) throw new ApplicationError(400,
    "Select the authority without its pinpoint");
  const previousPinpoint = occurrence.pinpointSpan ? { span: occurrence.pinpointSpan,
    values: occurrence.pinpoints, phrase: occurrence.pinpointPhrase } : null;
  const match = chosenAuthorityMatch(sources.occurrences(selected.text, selected.start), occurrence,
    draft, sources);
  const key = match ? lookupKey(sources, match.spans.coreSpan.text) : "";
  const editor = editAuthoritiesDraft(draft);
  let basis = { start: selected.start, end: selected.end };
  if (match && key) {
    const known = knownAuthority(draft, key, sources);
    const discovered = known ?? parsedAuthority(match, key);
    if (!known) editor.apply({ type: "add-authority", authority: discovered });
    const selectedName = styledName(match);
    if (known && selectedName && !known.name && !known.displayName) editor.apply(
      { type: "rename-authority", authorityId: known.id, displayName: selectedName });
    Object.assign(occurrence, match.spans, {
      kind: parsedKind(match), citation: match.spans.coreSpan.text,
      authorityId: discovered.id, reference: null, pinpoints: [], reviewed: true });
  } else {
    const manual = manualOccurrence(draft, selected.unit, selected.start,
      selected.end, donors, sources).occurrence;
    Object.assign(occurrence, manual,
      { id: occurrence.id, localOrdinal: occurrence.localOrdinal });
    basis = { start: manual.start, end: manual.end };
  }
  occurrence.evidenceIds = evidenceIds;
  occurrence.authoritySpan = { start: selected.start, end: selected.end, text: selected.text };
  // The pinpoints stay the citation's wherever they lie; the range is the authority alone.
  copyPinpoints(occurrence, {
    pinpointSpan: previousPinpoint?.span ?? null, pinpoints: previousPinpoint?.values ?? [],
    pinpointPhrase: previousPinpoint?.phrase, pinpointManual: occurrence.pinpointManual,
  });
  Object.assign(occurrence, basis, { text: selected.unit.text.slice(basis.start, basis.end) });
  editor.apply({ type: "replace-occurrences", occurrenceIds: [occurrence.id, ...absorbedIds], replacements: [occurrence] });
  removeUnusedDetections(editor, donors, occurrence.authorityId);
  return editor.result();
}

const placed = (item: AuthorityOccurrence["pinpoints"][number]): item is Pinpoint =>
  item.start !== undefined && item.end !== undefined;
type Pinpoint = AuthorityOccurrence["pinpoints"][number] & { start: number; end: number };
/** The pinpoints written in [start, end) of a unit's text, each with its kind and place. The engine
 *  reads them as it reads an ibid's: the locator words before them ("at para", "s", "pp"), up to
 *  three words back, give their kind. Unless `strict`, a value with no such words is a page. */
const pinpointsAt = (text: string, start: number, end: number, strict = false): Pinpoint[] =>
  structureNative().pinpointsAt(text, start, end, strict);

/** The reviewer's pinpoints, at most three, each a place in the citation's unit: one already the
 *  citation's keeps its value, and a new one takes the value and kind written there. A kind given
 *  replaces the one found. */
function setPinpoints(draft: AuthoritiesDraft, action: Extract<AuthoritiesUserAction, { type: "set-pinpoints" }>) {
  const { occurrence: current, unit } = reviewItem(draft, action.occurrenceId);
  const pinpoints = action.pinpoints.flatMap(({ start, end, kind }) => {
    if (start < 0 || end > unit.text.length || end <= start)
      throw new ApplicationError(400, "Select the pinpoint in this citation's paragraph or footnote");
    const known = current.pinpoints.filter(placed).find((pin) => pin.start === start && pin.end === end);
    const found = known ? [known] : pinpointsAt(unit.text, start, end);
    return found.map((pin) => ({ ...pin, ...(kind && { kind }) }));
  });
  if (action.manual !== false && pinpoints.length > Math.max(3, current.pinpoints.length))
    throw new ApplicationError(400, "A citation takes at most three pinpoints");
  return placePinpoints(draft, current, unit, pinpoints, action.manual ?? true);
}

/** A whole citation selection owns its range; partially overlapped neighbours keep
 * their outside text. All replacements are validated before the host saves once. Pinpoints are
 * the citation's wherever they lie: the new range's own replace those found before, and pinpoints
 * set by hand stay. */
function setCitationRange(draft: AuthoritiesDraft,
  action: Extract<AuthoritiesUserAction, { type: "set-citation-range" }>, sources: CitationServices) {
  const selected = selectedRange(draft, action.occurrenceId, action.start, action.end);
  if (!intersects(selected.start, selected.end, selected.occurrence))
    throw new ApplicationError(400, "Select the citation being corrected");
  const donors = selected.unit.occurrenceIds.map(id => draft.occurrences[id])
    .filter(item => item.id === action.occurrenceId || intersects(selected.start, selected.end, item));
  const replacement = manualOccurrence(draft, selected.unit, selected.start, selected.end, donors, sources);
  const { pinpoints, pinpointSpan } = selected.occurrence, next = replacement.occurrence;
  next.id = selected.occurrence.id;
  if ((selected.occurrence.pinpointManual || !next.pinpoints.length) && ![pinpointSpan, ...pinpoints.filter(placed)]
    .some((span) => span && intersects(span.start, span.end, next.authoritySpan))) {
    copyPinpoints(next, selected.occurrence);
  }
  const replacements = [replacement];
  for (const donor of donors) {
    if (donor.id === action.occurrenceId) continue;
    for (const [start, end] of [[donor.start, selected.start], [selected.end, donor.end]]) {
      if (start < end && selected.unit.text.slice(start, end).trim())
        replacements.push(manualOccurrence(draft, selected.unit, start, end, [donor], sources));
    }
  }
  const editor = editAuthoritiesDraft(draft);
  addDiscovered(editor, replacements);
  editor.apply({ type: "replace-occurrences", occurrenceIds: donors.map(({ id }) => id),
    replacements: replacements.map(({ occurrence }) => occurrence) });
  for (const { occurrence, parsedName } of replacements) {
    const authority = occurrence.authorityId && editor.draft.authorities[occurrence.authorityId];
    if (!authority || !parsedName) continue;
    // An expanded manuscript name must not replace a publisher's name or the reviewer's label.
    authority.mentionedAs = parsedName;
    if (!authority.sourceIdentity && !authority.userAdded) authority.name = parsedName;
  }
  removeUnusedDetections(editor, donors, replacement.occurrence.authorityId);
  return editor.result();
}

/** Adds any authorities discovered by replacement citations into `editor`. */
function addDiscovered(editor: ReturnType<typeof editAuthoritiesDraft>, replacements: ReturnType<typeof manualOccurrence>[]) {
  for (const { discovered } of replacements) if (discovered && !editor.draft.authorities[discovered.id])
    editor.apply({ type: "add-authority", authority: discovered });
}

/** "Use selection as citation" for a citation no detector found: a unit's free text. */
function addOccurrence(draft: AuthoritiesDraft,
  action: Extract<AuthoritiesUserAction, { type: "add-occurrence" }>, sources: CitationServices) {
  const unit = draft.units.find(({ id }) => id === action.unitId);
  if (!unit) throw new ApplicationError(400, "Select text inside this citation unit");
  const range = trimmedRange(unit, action.start, action.end);
  const { occurrence, discovered } = manualOccurrence(draft, unit, range.start, range.end,
    [], sources);
  if (!occurrence.pinpoints.length) Object.assign(occurrence, followingPinpoints(draft, unit, occurrence, sources));
  if (occurrence.referenceKind && !occurrence.reference) {
    const target = referenceTargets(draft, [occurrence], sources).get(occurrence.id);
    if (target) Object.assign(occurrence, { authorityId: target.id,
      reference: { kind: occurrence.referenceKind, targetAuthorityId: target.id } });
  }
  // Text the engine reads no citation in names its own authority, keyed as an added authority is,
  // so it is listed, tabbed and tabled like any other.
  const named = discovered ?? (occurrence.authorityId || sources.occurrences(occurrence.text).length ||
    sources.references(occurrence.text).length ? null : textAuthority(occurrence.citation));
  if (named) occurrence.authorityId = named.id;
  const editor = editAuthoritiesDraft(draft);
  if (named && !draft.authorities[named.id]) editor.apply({ type: "add-authority", authority: named });
  editor.apply({ type: "add-occurrence", occurrence });
  // The ibids and supras naming nothing that name the new authority's part (an "Ibid at 50" after a report) name it.
  if (named) for (const [id, target] of referenceTargets(editor.draft, Object.values(editor.draft.occurrences)
    .filter((item) => item.referenceKind && !item.authorityId), sources)) {
    const reference = editor.draft.occurrences[id];
    if (target?.id !== named.id) continue;
    editor.apply({ type: "set-reference", occurrenceId: id, reference: { kind: reference.referenceKind!, targetAuthorityId: named.id } });
    editor.apply({ type: "set-reviewed", occurrenceId: id, reviewed: !!reference.reviewed });
  }
  return editor.result();
}

/** The pinpoints a citation selected without them goes on to write ("R v Jordan, 2016 SCC 27"
 *  selected, then "at para 105"): the engine reads on to the next citation in the unit, and the
 *  pinpoints it finds there are the citation's, outside its range. */
function followingPinpoints(draft: AuthoritiesDraft, unit: AuthoritiesDraft["units"][number],
  occurrence: AuthorityOccurrence, sources: CitationServices) {
  const next = Math.min(unit.text.length, ...unit.occurrenceIds.map((id) => draft.occurrences[id]?.start ?? Infinity)
    .filter((start) => start >= occurrence.end));
  const stretch = unit.text.slice(occurrence.start, next);
  const owner = [...sources.occurrences(stretch, occurrence.start), ...sources.references(stretch, occurrence.start)]
    .filter((item) => item.start < occurrence.end && item.pinpoints.length && item.pinpoints.every((pin) => pin.start >= occurrence.end))
    .sort((left, right) => left.start - right.start)[0];
  if (!owner) return {};
  const { pinpointSpan, pinpointPhrase } = owner.spans;
  return { pinpoints: owner.pinpoints, pinpointSpan, ...(pinpointPhrase && { pinpointPhrase }) };
}

/** The one citation, or failing that the one supra, ibid or short form, detected in a stretch of text. */
function detectedSpan(text: string, start: number, end: number, sources: CitationServices) {
  const stretch = text.slice(start, end), citations = sources.occurrences(stretch, start);
  const references = citations.length ? [] : sources.references(stretch, start);
  const [only] = citations.length === 1 ? citations : references.length === 1 ? references : [];
  return only && { start: only.start, end: only.end };
}

function editOccurrences(draft: AuthoritiesDraft,
  action: Extract<AuthoritiesUserAction,
    { type: "split-occurrence" | "merge-occurrence" }>, sources: CitationServices) {
  // Body sentences hold several citations as often as footnotes do: same rules, either unit.
  const { occurrence, unit } = reviewItem(draft, action.occurrenceId);
  let replacements: ReturnType<typeof manualOccurrence>[], ids: [string, string];
  if (action.type === "split-occurrence") {
    if (!Number.isSafeInteger(action.cursor) || action.cursor <= occurrence.start ||
        action.cursor >= occurrence.end) throw new ApplicationError(400,
      "Place the cursor inside this citation");
    // Each side meets the cut where the citation detected in it ends or starts, so the separator
    // and any signal between two citations belong to neither; the outer ends stay, so merging the
    // two sides gives back the citation that was split.
    const { cursor } = action, left = detectedSpan(unit.text, occurrence.start, cursor, sources);
    const right = detectedSpan(unit.text, cursor, occurrence.end, sources);
    replacements = [manualOccurrence(draft, unit, occurrence.start, left?.end ?? cursor,
      [occurrence], sources), manualOccurrence(draft, unit, right?.start ?? cursor, occurrence.end,
      [occurrence], sources)];
    ids = [occurrence.id, occurrence.id];
  } else {
    const position = unit.occurrenceIds.indexOf(occurrence.id);
    const previous = position > 0 ? draft.occurrences[unit.occurrenceIds[position - 1]] : null;
    if (!previous) throw new ApplicationError(400,
      "This is the first citation in the unit");
    replacements = [manualOccurrence(draft, unit, previous.start, occurrence.end,
      [previous, occurrence], sources)];
    ids = [previous.id, occurrence.id];
  }
  const editor = editAuthoritiesDraft(draft);
  addDiscovered(editor, replacements);
  editor.apply(action.type === "split-occurrence"
    ? { type: "split-occurrence", occurrenceId: action.occurrenceId,
      replacements: [replacements[0].occurrence, replacements[1].occurrence] }
    : { type: "merge-occurrences", occurrenceIds: ids, replacement: replacements[0].occurrence });
  return editor.result();
}

export function applyAuthoritiesUserAction(
  draft: AuthoritiesDraft,
  action: AuthoritiesUserAction,
  sources: CitationServices = authorityCitationServices,
) {
  const pure = applyPureAuthoritiesAction(draft, action);
  if (pure) return pure;
  if (action.type === "add-authority") {
    const citation = action.citation.trim();
    const parsed = citationKey(sources, citation);
    // One authority per citation: a styled re-add of a citation already listed is
    // that authority, not a second, unresolved copy of it.
    if (knownAuthority(draft, parsed, sources)) return draft;
    const base = parsed || textKey(action.kind, citation);
    let key = base;
    for (let suffix = 2; draft.authorities[key]; suffix += 1) key = `${base}:${suffix}`;
    return updateAuthoritiesDraft(draft, { type: action.type, authority: { id: key, key,
      kind: action.kind, citation, name: action.name?.trim() || null,
      displayName: null, excluded: false, evidenceIds: [], locators: [],
      sourceIdentity: null, source: { kind: "unresolved" }, userAdded: true } });
  }
  if (action.type === "set-authority-span" || action.type === "set-pinpoint-span") {
    return correctOccurrenceSpan(draft, action, sources);
  }
  if (action.type === "set-citation-range") return setCitationRange(draft, action, sources);
  if (action.type === "set-pinpoints") return setPinpoints(draft, action);
  if (action.type === "add-occurrence") return addOccurrence(draft, action, sources);
  return editOccurrences(draft, action as Extract<AuthoritiesUserAction, { type: "split-occurrence" | "merge-occurrence" }>, sources);
}


/** How every reading of an authority's PDF reads it, so one parse serves page numbers, text, passages, and builds. */
export const AUTHORITY_PDF = { ocrProvider: null, layout: false, doc: false } as const;

export const bindingExpectedSha256 = (binding: WorkProductInput | undefined) =>
  binding?.kind === "local-file" ? binding.lastSeen.sha256
    : binding?.kind === "document" && binding.version !== "latest" ? binding.version.sha256 : null;

export const standaloneReference = (sourceSha256: string, reference?: Partial<SourcePdfReference>) => ({
  documentId: reference?.documentId ?? `standalone-authority:${sourceSha256}`,
  versionId: reference?.versionId ?? sourceSha256,
  sourceSha256,
});

function plainAuthorityPdf(bytes: Uint8Array, instrument?: boolean) {
  return preparePdf({ ...standaloneReference(sha256(bytes)), bytes, ...AUTHORITY_PDF, instrument });
}

/** Rejects unusable input before it can become a draft's source or attachment; returns its page count. */
export async function validateAuthoritiesPdf(bytes: Uint8Array, instrument?: boolean) {
  const { pageCount } = await plainAuthorityPdf(bytes, instrument).catch((error: unknown) => {
    const kind = pdfFailureKind(error);
    if (kind === "encrypted") throw new ApplicationError(400, "PDF is encrypted. Save an unencrypted copy, then upload it again.");
    if (kind === "corrupt" || kind === "parser") throw new ApplicationError(400, "PDF is invalid or corrupt. Choose a readable PDF.");
    throw error;
  });
  if (!pageCount || pageCount > 2_000)
    throw new ApplicationError(400, "Choose a PDF with between 1 and 2,000 pages.");
  return pageCount;
}

/** Whether an authority's PDF is read as an instrument: a legislation authority's is, so the parser reads its numbered
 *  provisions as its sections. Every reader of an authority's PDF asks this, and so asks for one reading of it. */
export const instrumentReading = (authority?: { kind: string }) => authority?.kind === "legislation";

export type PageReading = { instrument: boolean; forms: string[] };

export const pageReading = (draft: AuthoritiesDraft, authorityId: string): PageReading =>
  ({ instrument: instrumentReading(draft.authorities[authorityId]), forms: authorityCitationForms(draft, authorityId) });

/** Printed page numbers and pages needing OCR, read once with AUTHORITY_PDF when the PDF is attached. */
export async function sourcePageLabels(reading: PageReading,
  source: Pick<AttachedAuthoritySource, "sourceSha256">, bytes: Uint8Array, reference?: SourcePdfReference) {
  const document = await openDocument({
    ...standaloneReference(source.sourceSha256, reference), fileType: "pdf", readBytes: () => bytes,
  }, { ...AUTHORITY_PDF, instrument: reading.instrument });
  const native = structureNative();
  return { pageLabels: native.pdfPageMap(document, reading.forms).map((page) => page.label),
    pagesNeedingOcr: native.pdfDocumentSummary(document!).pagesNeedingOcr.map((page) => page + 1) };
}

export type SourcePdfReference = { documentId: string; versionId: string };

export type KeptPdf = { binding: WorkProductInput; reference?: SourcePdfReference; filename?: string };

/** A PDF the user gives an authority: checked as a PDF, its caption read for a different case (auto-fetch never
 *  replaces a PDF), kept by the host, then attached with its page count and printed page numbers. */
export async function attachAuthorityFile(current: AuthoritiesDraft, input: {
  authorityId: string; language: AuthoritySourceLanguage; autoFetched?: boolean; filename: string; bytes: Uint8Array;
  keep: () => Promise<KeptPdf>;
}) {
  if (!Object.hasOwn(current.authorities, input.authorityId)) reject(400, "This authority no longer exists.");
  const pageCount = await validateAuthoritiesPdf(input.bytes, instrumentReading(current.authorities[input.authorityId]));
  const checked = await authorityPdfCaption(current, input.authorityId, input.bytes, input.autoFetched);
  const pdf = await input.keep(), sourceSha256 = sha256(input.bytes);
  const pages = await sourcePageLabels(pageReading(checked, input.authorityId), { sourceSha256 },
    input.bytes, pdf.reference);
  return attachAuthorityPdf(checked, checked.authorities[input.authorityId], pdf.binding,
    pdf.filename ?? input.filename, sourceSha256, input.language, { pageCount, ...pages });
}

export const locatorLabel = (kind: string, value: string) =>
  `${({ paragraph: "para", section: "s", article: "art", rule: "r" } as Record<string, string>)[kind] ?? "p"} ${value}`;

export const hasPrintedParagraphLocator = (target: PassageGeometry["targets"][number]) =>
  target.locatorKind !== "paragraph" || target.printed === true;