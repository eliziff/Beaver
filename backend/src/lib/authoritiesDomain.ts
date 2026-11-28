import type {
  AuthorityKind, AuthoritiesOutputMode, AuthoritiesSourceMode, AuthoritiesProfileId, AuthoritiesBookRole,
  AuthoritiesBuildSettings, AuthoritiesSettings, AuthoritiesDocumentSnapshot, AuthoritiesImport,
  AuthoritiesCover, AuthoritySourceIdentity, AuthorityHighlightExclusion, AuthoritiesProfile,
  AuthorityIdentity, AuthoritiesReviewUnit, AuthorityNotePart, AuthorityTextSpan, AuthorityCitationLedger,
  AuthorityOccurrence, AuthoritiesDiscrepancyAction, AuthoritiesDraft, AuthoritySeed,
  AuthoritiesLedgerOccurrence, AuthoritiesDismissedOccurrence, AuthoritySourceLookupFailure, AuthorityCitedCase, AuthoritiesDiscrepancyCorrectionRecord,
} from "mike/shared/authorities-contract.d.ts";
export type {
  AuthorityKind, AuthoritiesOutputMode, AuthoritiesSourceMode, AuthoritiesProfileId, AuthoritiesBookRole,
  AuthoritiesBuildSettings, AuthoritiesSettings, AuthoritiesDocumentSnapshot, AuthoritiesImport,
  AuthoritiesCover, AuthoritySourceIdentity, AuthorityHighlightExclusion, AuthoritiesProfile,
  AuthorityIdentity, AuthoritiesReviewUnit, AuthorityNotePart, AuthorityTextSpan, AuthorityCitationLedger,
  AuthorityOccurrence, AuthoritiesDiscrepancyAction, AuthoritiesDraft, AuthoritySeed,
  AuthoritiesLedgerOccurrence, AuthoritiesDismissedOccurrence, AuthoritySourceLookupFailure, AuthorityCitedCase, AuthoritiesDiscrepancyCorrectionRecord,
};

import type { AuthoritySourceLanguage, AttachedAuthoritySource, AuthoritySourceDecision,
  AuthoritiesBoundPdf, AuthoritiesBookParts } from "mike/shared/authorities-sources.mjs";
export { attachedAuthoritySources,
  authoritiesBookPdfs, authorityBytesRequired, authorityReproducedInBook,
  authoritySourceRequirement, authoritySourceUrl,
  bilingualEnactmentRequired } from "mike/shared/authorities-sources.mjs";
export type { AuthoritySourceLanguage, AttachedAuthoritySource, AuthoritySourceDecision,
  AuthoritiesBoundPdf, AuthoritiesBookParts } from "mike/shared/authorities-sources.mjs";
import { decodeWorkProductBindings, type WorkProductInput } from "./workProduct";
import { closed, dictionary, flag, hash, integer, isJsonRecord, jsonRecord, list, literal, natural,
  maybe, nonempty, nullable, oneOf, plain, tagged, text, trimmed,
  type Check, type FieldTable } from "./value";
import profileValues from "mike/shared/authorities-profiles.json";

import { AUTHORITIES_ACTION_CHOICES, AUTHORITIES_BOOLEAN_SETTINGS, AUTHORITIES_SETTINGS_CHOICES, authorityKinds } from "./authoritiesActionContract";
import { applyAuthoritiesAction } from "./authoritiesReducer";
export { authoritiesProfileIds } from "./authoritiesActionContract";
/** Filing defaults only; source receipts remain in the repository audit data. */
const authoritiesProfiles = profileValues as AuthoritiesProfile[];
const AUTHORITIES_PROFILES = new Map(authoritiesProfiles.map((profile) => [profile.id, profile]));
export function authoritiesProfile(id: AuthoritiesProfileId) {
  const profile = AUTHORITIES_PROFILES.get(id);
  if (!profile) throw new AuthoritiesDomainError(`Unknown Authorities profile: ${id}`);
  return profile;
}

import { decodeAnnotationSet, type PdfAnnotationSet } from "mike/shared/pdf-annotations.mjs";

export type AuthoritiesFreshReview = Pick<AuthoritiesDraft,
  "import" | "bindings" | "units" | "occurrences" | "authorities" | "authorityOrder"> &
  { cover?: AuthoritiesCover };

export type AuthoritiesAction =
  | { type: "set-annotations"; entries: Array<{ authorityId: string; bindingRole: string; annotations: PdfAnnotationSet }> }
  | { type: "ingest-ledger"; ledger: AuthorityCitationLedger }
  | { type: "add-seed"; seed: AuthoritySeed }
  | { type: "add-authority"; authority: AuthorityIdentity }
  | { type: "move-authority"; authorityId: string; toIndex: number }
  | { type: "set-stage"; stage: "citations" | "sources" | "highlights" | "build" }
  | { type: "remove-authority"; authorityId: string }
  | { type: "exclude-authority"; authorityId: string; excluded: boolean }
  | { type: "set-authority-excerpt"; authorityId: string; excerpt: boolean }
  | { type: "set-highlight-exclusion"; authorityId: string;
      locator: { kind: string; label: string }; excluded: boolean }
  | { type: "edit-authority"; authorityId: string; kind: AuthorityKind;
      citation: string; name: string | null }
  | { type: "use-named-case"; authorityId: string }
  | { type: "keep-cited-case"; authorityId: string }
  | { type: "rename-authority"; authorityId: string; displayName: string | null }
  | { type: "set-authority-link"; authorityId: string; url: string | null }
  | { type: "set-authority-tab-label"; authorityId: string; label: string | null }
  | { type: "add-occurrence"; occurrence: AuthorityOccurrence }
  | { type: "split-occurrence"; occurrenceId: string;
      replacements: [AuthorityOccurrence, AuthorityOccurrence] }
  | { type: "merge-occurrences"; occurrenceIds: [string, string];
      replacement: AuthorityOccurrence }
  /** Corrections: adjacent review items give way to replacements, without marking any "Not a citation". */
  | { type: "replace-occurrences"; occurrenceIds: string[]; replacements: AuthorityOccurrence[] }
  | { type: "remove-occurrence"; occurrenceId: string }
  | { type: "restore-occurrence"; occurrenceId: string }
  | { type: "relink-occurrence"; occurrenceId: string; authorityId: string | null }
  | { type: "set-reviewed"; occurrenceId: string; reviewed: boolean }
  | { type: "set-reference"; occurrenceId: string;
      reference: AuthorityOccurrence["reference"] }
  | { type: "set-occurrence-links"; links: Array<{ occurrenceId: string; url: string | null }> }
  | { type: "resolve-authority"; authorityId: string; citation: string;
      name: string | null; source: AuthoritySourceIdentity }
  | { type: "attach-source"; authorityId: string; bindingRole: string;
      binding: WorkProductInput; filename: string; sourceSha256: string;
      sourceUrl: string | null; language: AuthoritySourceLanguage;
      origin?: "manual" | "original" | "reconstructed"; pageCount?: number; pageLabels?: Array<string | null>;
      pagesNeedingOcr?: number[] }
  | { type: "clear-authority-source"; authorityId: string }
  | { type: "set-source-verification"; authorityId: string; pageUrl: string | null;
      reason?: NonNullable<AuthorityIdentity["sourceDownloadFailure"]> }
  | { type: "set-source-lookup-failure"; authorityId: string; failure: AuthoritySourceLookupFailure | null }
  | { type: "set-cited-case"; authorityId: string; citedCase: AuthorityCitedCase | null }
  | { type: "begin-canlii-handoff"; authorityId: string; pageUrl: string }
  | { type: "set-book-part"; slot: "cover" | "index" | "brief"; pdf: AuthoritiesBoundPdf;
      binding: WorkProductInput }
  | { type: "clear-book-part"; slot: "cover" | "index" | "brief" }
  | { type: "set-cover"; cover: AuthoritiesCover }
  | { type: "set-profile"; profileId: AuthoritiesProfileId }
  | { type: "set-settings"; settings: Partial<AuthoritiesBuildSettings> }
  | { type: "set-output-mode"; outputMode: AuthoritiesOutputMode }
  | { type: "set-document-output"; enabled: boolean }
  | { type: "resolve-discrepancy"; id: string; action: AuthoritiesDiscrepancyAction;
      correction?: AuthoritiesDiscrepancyCorrectionRecord }
  /** Undoes a decision: forgets it and what it changed, and puts back an authority it changed. */
  | { type: "reopen-discrepancy"; id: string }
  | { type: "refresh"; review: AuthoritiesFreshReview };

export class AuthoritiesDomainError extends Error {}

export function createAuthoritiesDraft(
  source: AuthoritiesImport,
  bindings: Record<string, WorkProductInput> = {},
  outputMode: AuthoritiesOutputMode = "book",
): AuthoritiesDraft {
  const profile = authoritiesProfile("general");
  return { schemaVersion: "beaver.authorities-draft.v1",
    stage: source.kind === "manual" ? "sources" : "citations",
    import: source, bindings: structuredClone(bindings), outputMode,
    settings: { profileId: "general", ...structuredClone(profile.defaults.settings) },
    cover: { courtFileNumber: "", partyGroups: [], applicationUnder: "", title: "" },
    bookParts: { cover: null, index: null },
    insertIntoDocument: false, ledger: null,
    units: [], occurrences: {}, authorities: {}, authorityOrder: [],
    discrepancyDecisions: {} };
}

export const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
export const exactSourceHash = (value: string) => /^(?:sha256:)?[a-f0-9]{64}$/u.test(value);
export const sameSnapshot = (left: AuthoritiesDocumentSnapshot, right: AuthoritiesDocumentSnapshot) =>
  left.documentId === right.documentId && left.versionId === right.versionId &&
  left.sha256 === right.sha256;
const sourceHash: Check = (value) => typeof value === "string" && exactSourceHash(value);
const strings = list(50_000, text);
const pair: Check = (value) => Array.isArray(value) && value.length === 2 &&
  Array.from(value).every(integer);
const linkSpan: Check = (value) => Array.isArray(value) && value.length === 3 && integer(value[0]) && integer(value[1]) &&
  text(value[2]);

const choice = (key: keyof typeof AUTHORITIES_SETTINGS_CHOICES): Check =>
  oneOf(AUTHORITIES_SETTINGS_CHOICES[key]);
const maybeFlag = maybe(flag);
const booleanSettings = Object.fromEntries(AUTHORITIES_BOOLEAN_SETTINGS.map((key) => [key, maybeFlag])) as unknown as Record<
  typeof AUTHORITIES_BOOLEAN_SETTINGS[number], typeof maybeFlag
>;

const settingsShape = closed<AuthoritiesSettings>({
  profileId: text, sourceMode: choice("sourceMode"), tabStyle: choice("tabStyle"),
  tabStart: maybe((value) => integer(value) && Number(value) >= 1 && Number(value) <= 10_000),
  tabPrefix: maybe(plain(80)),
  tableOrder: choice("tableOrder"), grouping: maybe(choice("grouping")),
  indexShows: maybe(choice("indexShows")), bookmarks: maybe(choice("bookmarks")),
  citationSuffix: maybe(choice("citationSuffix")), citationSuffixLabel: maybe(nonempty(120)),
  tableDelivery: choice("tableDelivery"), tableLocation: choice("tableLocation"),
  passageMarking: choice("passageMarking"), scannedPdfPolicy: choice("scannedPdfPolicy"),
  missingSourcePolicy: choice("missingSourcePolicy"), filingMedium: maybe(choice("filingMedium")),
  bookRole: maybe(choice("bookRole")), subsequentHistory: maybe(choice("subsequentHistory")),
  caseCopy: maybe(choice("caseCopy")), otherCopy: maybe(choice("otherCopy")),
  legislationCopy: maybe(choice("legislationCopy")), contextParagraphs: maybe(natural), contextPages: maybe(natural),
  supraLinking: maybe(choice("supraLinking")),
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

const partyGroup = closed<AuthoritiesCover["partyGroups"][number]>({ role: plain(100),
  parties: list(50, plain(500)) });
const contactLines: Check = (value) => typeof value === "string" && value.length <= 1_000 &&
  value.split("\n").every((line) => plain(1_000)(line));
const authoritiesCover = closed<AuthoritiesCover>({ courtFileNumber: plain(100),
  applicationUnder: plain(2_000), title: plain(500), partyGroups: list(50, partyGroup),
  judicialCentre: maybe(plain(100)), contact: maybe(closed<NonNullable<AuthoritiesCover["contact"]>>({
    name: plain(300), address: contactLines, phone: plain(300), fax: plain(300), email: plain(300) })) });

const authorityKind = oneOf(authorityKinds);
const pinpoint = closed<AuthorityOccurrence["pinpoints"][number]>({
  kind: text, text, start: maybe(integer), end: maybe(integer), first: maybe(text), last: maybe(text) });
const locator = closed<AuthorityHighlightExclusion>({ kind: text, label: text });
const snapshot = closed<AuthoritiesDocumentSnapshot>({ documentId: nonempty(200),
  versionId: nonempty(200), sha256: sourceHash });
const importedDocument = tagged<AuthoritiesImport>({ manual: {},
  document: { bindingRole: literal("source"), filename: nonempty(500),
    fileType: oneOf(["docx", "pdf"]), snapshot: nullable(snapshot) } });

const sourceIdentity = closed<AuthoritySourceIdentity>({ provider: text, stableSourceId: text,
  sourceSha256: sourceHash, version: nullable(text), externalUrl: nullable(text),
  citationForms: maybe(list(50, nonempty(2000))), canliiUrl: maybe(nullable(text)) });
const attachedSource = closed<AttachedAuthoritySource>({ bindingRole: text, filename: text,
  sourceSha256: hash, sourceUrl: nullable(text),
  origin: oneOf(["manual", "original", "reconstructed"]),
  language: oneOf(["en", "fr", "bilingual"]), pageCount: maybe((value) => integer(value) && Number(value) > 0),
  pageLabels: maybe(list(100_000, nullable(text))),
  pagesNeedingOcr: maybe(list(100_000, (value) => integer(value) && Number(value) > 0)) });
const decisionShape = tagged<AuthoritySourceDecision>({ unresolved: {}, resolved: {},
  attached: { sources: list(50_000, attachedSource) },
  "pending-canlii": { authorityKey: text, pageUrl: text } });
/** One source per language, and a bilingual source stands alone. */
const sourceDecision: Check = (value) => {
  if (!decisionShape(value)) return false;
  if (value.kind !== "attached") return true;
  const languages = value.sources.map(({ language }) => language);
  return languages.length > 0 && languages.length <= 2 &&
    new Set(languages).size === languages.length &&
    (!languages.includes("bilingual") || languages.length === 1);
};

const seed = closed<AuthoritySeed>({ key: text, kind: authorityKind, provider: text,
  citationForms: maybe(list(50, nonempty(2000))),
  stableSourceId: text, sourceSha256: text, citation: text, name: nullable(text),
  version: nullable(text), externalUrl: nullable(text), canliiUrl: maybe(nullable(text)), evidenceIds: strings,
  locators: list(50_000, locator) });
const webAddress = (value: unknown, protocols: string[]): value is string => {
  if (typeof value !== "string" || value.length > 8192) return false;
  try { const url = new URL(value); return protocols.includes(url.protocol) && !url.username && !url.password; }
  catch { return false; }
};
export const isObservedSourceUrl = (value: unknown): value is string => webAddress(value, ["http:", "https:"]);
const citedCase = closed<AuthorityCitedCase>({ id: hash, citation: text, name: text,
  named: nullable(closed<NonNullable<AuthorityCitedCase["named"]>>({ citation: text, name: text })) });
const authorityShape = closed<AuthorityIdentity>({ id: text, key: text, kind: authorityKind,
  sourceVerificationUrl: maybe((value) => webAddress(value, ["https:"])),
  sourceDownloadFailure: maybe(oneOf(["refused", "failed"])),
  sourceLookupFailure: maybe(closed<AuthoritySourceLookupFailure>({
    reason: oneOf(["rate-limited", "error", "timeout", "unreachable", "defect"]),
    retryAfter: nullable((value) => typeof value === "string" && Number.isFinite(Date.parse(value))),
    detail: maybe(text), provider: maybe(text) })),
  sourceUrl: maybe(isObservedSourceUrl),
  shortNames: maybe(strings), mentionedAs: maybe(text),
  citedCase: maybe(citedCase), citationFormat: maybe(oneOf(["database", "docket"])),
  citation: text, name: nullable(text), displayName: nullable(text), tabLabel: maybe(text), evidenceIds: strings,
  locators: list(50_000, locator), sourceIdentity: nullable(sourceIdentity), excluded: flag,
  source: sourceDecision, highlightExclusions: maybe(list(500, locator)),
  annotations: maybe(isJsonRecord), excerpt: maybe(flag), userAdded: maybe(literal(true)),
  scanOnly: maybe(literal(true)), historyOf: maybe(text), canlii: maybe(list(500, isJsonRecord)) });
/** Import provenance and hand entry are exclusive: one authority is only ever one of them. */
const authority: Check = (value) =>
  authorityShape(value) && !(value.scanOnly && value.userAdded);

const spanFields = { start: integer, end: integer, text } satisfies FieldTable<AuthorityTextSpan>;
const authoritySpan = closed<AuthorityTextSpan>(spanFields);
const unitSource = closed<NonNullable<AuthoritiesReviewUnit["source"]>>({
  documentId: text, textSha256: text, coordinateSpace: oneOf(["source_utf16"]),
  nodeIds: strings, lineIds: strings,
  ranges: list(100_000, closed<{ start: number; end: number }>({ start: integer, end: integer })),
  mappings: list(100_000, closed<NonNullable<AuthoritiesReviewUnit["source"]>["mappings"][number]>({ start: integer, end: integer, sourceStart: integer, sourceEnd: integer, lineId: text })),
});
const unitFields = { source: maybe(unitSource), id: text, kind: oneOf(["body", "footnote"]), ordinal: integer,
  footnoteId: nullable(integer), noteNumber: maybe(integer), noteMark: maybe(text),
  restartSequence: maybe(integer), path: maybe(list(1_000, integer)),
  links: maybe(list(50_000, linkSpan)), footnoteRefs: list(50_000, pair),
  pageNumbers: list(50_000, integer), text,
} satisfies FieldTable<Omit<AuthoritiesReviewUnit, "occurrenceIds" | "parts">>;
const notePart = closed<AuthorityNotePart>({ start: integer, end: integer, text, reference: text, firstPage: maybe(text),
  anchors: maybe(strings), resolvedUrl: maybe(text), jurisdictionPriority: maybe(strings),
  anchorSpans: maybe(list(1_000, pair)),
  fields: closed<AuthorityNotePart["fields"]>({ status: maybe(text), corrected: text, kind: text, link_candidate: maybe(text),
    pinpoint_fragments: strings, page_pinpoints: strings, bare_citation: text, citation_with_style: text, short_form: text,
    reasons: maybe(strings) }) });
const reviewUnit = closed<AuthoritiesReviewUnit>({ ...unitFields, occurrenceIds: strings, parts: maybe(list(50_000, notePart)) });
const reference = closed<NonNullable<AuthorityOccurrence["reference"]>>({
  kind: oneOf(AUTHORITIES_ACTION_CHOICES.reference), targetAuthorityId: text, originId: maybe(text),
  namedId: maybe(text) });
const occurrence = closed<AuthorityOccurrence>({ id: text, unitId: text, ...spanFields,
  authoritySpan, coreSpan: authoritySpan, pinpointSpan: nullable(authoritySpan),
  pinpointPhrase: maybe(authoritySpan), kind: (value) => authorityKind(value) || value === "reference", citation: text,
  key: maybe(text), authorityId: nullable(text), reference: nullable(reference),
  referenceKind: maybe(oneOf(AUTHORITIES_ACTION_CHOICES.reference)),
  pinpoints: list(50_000, pinpoint), pinpointManual: maybe(literal(true)), evidenceIds: strings,
  sourceTextSha256: text, localOrdinal: integer, reviewed: flag, link: maybe(isObservedSourceUrl) });
const ledgerOccurrence = closed<AuthoritiesLedgerOccurrence>({ id: text, markerId: text,
  targetId: text, authorityKey: text,
  unit: closed<AuthoritiesLedgerOccurrence["unit"]>({ ...unitFields, sourceTextSha256: text }),
  ...spanFields, displayedForm: oneOf(["full", "short", "supra", "ibid"]),
  pinpoints: list(50_000, pinpoint), evidenceIds: strings, localOrdinal: integer });
const ledger = closed<AuthorityCitationLedger>({
  schemaVersion: literal("beaver.authority-ledger.v1"), document: snapshot,
  seeds: list(50_000, seed), occurrences: list(50_000, ledgerOccurrence) });

const draftShape = closed<AuthoritiesDraft>({
  schemaVersion: literal("beaver.authorities-draft.v1"), import: importedDocument,
  bindings: (value) => !!decodeWorkProductBindings(value),
  outputMode: oneOf(AUTHORITIES_ACTION_CHOICES.outputMode),
  stage: maybe(oneOf(AUTHORITIES_ACTION_CHOICES.stage)),
  settings: buildSettings, cover: authoritiesCover, bookParts,
  insertIntoDocument: flag, ledger: nullable(ledger), units: list(50_000, reviewUnit),
  occurrences: dictionary(occurrence), authorities: dictionary(authority),
  authorityOrder: list(50_000, nonempty(200)),
  discrepancyDecisions: dictionary(oneOf(AUTHORITIES_ACTION_CHOICES.discrepancy), hash),
  discrepancyCorrections: maybe(dictionary(closed<AuthoritiesDiscrepancyCorrectionRecord>({
    revisions: list(10_000, integer),
    authority: maybe(closed<NonNullable<AuthoritiesDiscrepancyCorrectionRecord["authority"]>>({ id: text, citation: text, name: nullable(text),
      citedCase })) }))),
  dismissedOccurrences: maybe(dictionary(closed<AuthoritiesDismissedOccurrence>({
    occurrence, authority: nullable(authority) }))),
});

/** Rejects malformed generic JSON before it can enter the typed Authorities reducer. */
export function decodeAuthoritiesDraft(stored: unknown): AuthoritiesDraft | null {
  try {
    return draftShape(stored) && !validateAuthoritiesDraft(stored).length ? stored : null;
  } catch { return null; }
}

export function reduceAuthoritiesDraft(
  current: AuthoritiesDraft,
  action: AuthoritiesAction,
): AuthoritiesDraft {
  const editor = authoritiesDraftEditor(current);
  editor.apply(action);
  return editor.result();
}

/** One validated copy for a sequence of actions: operations that apply an action per
 *  authority clone and validate the draft once, not once per action. Each action sees the
 *  state the previous one left, exactly as successive reduceAuthoritiesDraft calls would. */
export function authoritiesDraftEditor(current: AuthoritiesDraft) {
  const draft = structuredClone(current);
  let needsFullValidation = false;
  return {
    draft,
    apply: (action: AuthoritiesAction) => {
      if (action.type === "ingest-ledger" || action.type === "refresh") needsFullValidation = true;
      applyAuthoritiesAction(draft, action);
    },
    result() {
      if (needsFullValidation) {
        const errors = validateAuthoritiesDraft(draft);
        if (errors.length) throw new AuthoritiesDomainError(errors[0]);
      }
      return draft;
    },
  };
}

const hasDuplicates = (items: string[]) => new Set(items).size !== items.length;
/** What the draft's schema cannot say: its settings against its court, and how its parts refer to one another. */
export function validateAuthoritiesDraft(draft: AuthoritiesDraft): string[] {
  const errors: string[] = [];
  const check = (ok: boolean, message: string) => { if (!ok) errors.push(message); };
  check(buildSettings(draft.settings), "Invalid Authorities settings.");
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
  check(same([...draft.authorityOrder].sort(), Object.keys(draft.authorities).sort()), "Authority order must contain every authority exactly once.");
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
    check(!unit.pageNumbers.some((page) => page < 1) && !hasDuplicates(unit.pageNumbers.map(String)), `Invalid review-unit pages: ${unit.id}`);
    check(!unit.footnoteRefs.some(([footnoteId, offset]) => footnoteId < 0 || offset < 0 || offset > unit.text.length),
      `Invalid footnote reference anchor: ${unit.id}`);
    if (unit.source) {
      const source = unit.source;
      let prior = 0;
      const invalid = source.mappings.some((mapping, index) => {
        const range = source.ranges[index];
        const badMapping = mapping.start < prior || mapping.end <= mapping.start || mapping.end > unit.text.length ||
          mapping.sourceStart < 0 || mapping.sourceEnd - mapping.sourceStart !== mapping.end - mapping.start ||
          !source.lineIds.includes(mapping.lineId) || range?.start !== mapping.sourceStart || range?.end !== mapping.sourceEnd;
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
      check(![occurrence.authoritySpan, occurrence.coreSpan].some((span) => !span || !inUnit(span) ||
        span.start < occurrence.start || span.end > occurrence.end) &&
        ![occurrence.authoritySpan, occurrence.coreSpan, ...pinned].some((span) => !inUnit(span) ||
          span.text !== unit.text.slice(span.start, span.end)) &&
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
  check(!draft.ledger || (draft.import.kind === "document" && !!draft.import.snapshot &&
    sameSnapshot(draft.ledger.document, draft.import.snapshot)), "Citation ledger is not bound to the imported version.");
  return errors;
}
