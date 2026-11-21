import { randomUUID } from "node:crypto";
import { ApplicationError } from "./applicationError";
import { AuthoritiesDomainError, attachedAuthoritySources, authorityCitationForms, canliiCasePage, reduceAuthoritiesDraft, authoritiesDraftEditor,
  authoritiesProfile, unusedScanOnlyAuthority, type AuthoritiesAction, type AuthoritiesBuildSettings,
  type AuthoritiesDraft, type AuthoritiesFreshReview, type AuthorityIdentity,
  type AuthorityKind, type AuthorityOccurrence, type AuthoritySourceLanguage, type AuthorityCitedCase,
  type AuthoritiesOutputMode, type AuthoritiesProfileId } from "./authoritiesDomain";
import { plainAuthorityPdf } from "./authoritiesPdf";
import { a2ajStorePath } from "./legalDataPath";
import { canonicalJsonSha256, sha256 } from "./hash";
import { structureNative } from "./structureNative";
import type { Citation } from "mike/shared/engine-types/Citation";
import type { CitationOccurrence } from "mike/shared/engine-types/CitationOccurrence";
import type { NoteRange } from "mike/shared/engine-types/NoteRange";
import type { WorkProductInput } from "./workProduct";
import { authorityPdfRequired, type AuthoritiesBookSlot } from "mike/shared/authorities-sources.mjs";
import { headerIdentities, matchFolderPdf, verifyIdentity } from "mike/shared/folder-pdf-match.mjs";

export const authorityCitationServices = {
  key: (value: string) => structureNative().citationLookupKeys([value])[0],
  occurrences: (value: string, offset?: number) => structureNative().citationOccurrencesInText(value, offset),
  references: (value: string, offset?: number) => structureNative().authorityReferencesInText(value, offset),
};
type CitationServices = typeof authorityCitationServices;

import type { AuthoritiesUserAction } from "../../../shared/authorities-contract.d.ts";
export type { AuthoritiesUserAction } from "../../../shared/authorities-contract.d.ts";

export type AuthoritiesInitialSettings = Partial<AuthoritiesBuildSettings> & {
  profileId?: AuthoritiesProfileId;
  outputMode?: AuthoritiesOutputMode;
  insertIntoDocument?: boolean;
};

/** Import data only: never overwrite user settings, book parts, or accepted decisions. */
export const authoritiesReview = (draft: AuthoritiesDraft): AuthoritiesFreshReview => ({
  import: draft.import, bindings: draft.bindings, cover: draft.cover, units: draft.units,
  occurrences: draft.occurrences, authorities: draft.authorities,
  authorityOrder: draft.authorityOrder,
});

const asRequestError = <T>(operation: () => T) => {
  try { return operation(); }
  catch (error) {
    if (error instanceof AuthoritiesDomainError) throw new ApplicationError(400, error.message);
    throw error;
  }
};

export function updateAuthoritiesDraft(draft: AuthoritiesDraft, action: AuthoritiesAction) {
  return asRequestError(() => reduceAuthoritiesDraft(draft, action));
}

/** Many actions on one working copy, validated once; a rejection is a 400 as for one action. */
/** `applied`: each action applied so far, in order; a host that applies them to its own copy of the draft as they come
 *  (taken with `taken`) ends with what `result` gives. */
export function editAuthoritiesDraft(draft: AuthoritiesDraft) {
  const editor = asRequestError(() => authoritiesDraftEditor(draft)), applied: AuthoritiesAction[] = [];
  return { draft: editor.draft, apply: (action: AuthoritiesAction) => { asRequestError(() => editor.apply(action)); applied.push(action); },
    result: () => asRequestError(() => editor.result()), taken: () => applied.splice(0) };
}

/** Actions applied in order on one working copy: applied one draft at a time, each copies the whole draft (a brief of
 *  120 authorities' gathering: 8 s of copying). Each action is applied as a copy of its own, as one alone is. */
export function updateAuthoritiesDraftAll(draft: AuthoritiesDraft, actions: readonly AuthoritiesAction[]) {
  if (!actions.length) return draft;
  const editor = editAuthoritiesDraft(draft);
  for (const action of actions) editor.apply(structuredClone(action));
  return editor.result();
}

export function applyAuthoritiesInitialSettings(
  draft: AuthoritiesDraft, settings?: AuthoritiesInitialSettings,
) {
  if (!settings) return draft;
  let changed = settings.profileId
    ? applyAuthoritiesUserAction(draft, { type: "set-profile", profileId: settings.profileId })
    : draft;
  const { profileId: _profile, outputMode, insertIntoDocument, ...raw } = settings;
  const build = Object.fromEntries(Object.entries(raw).filter(([, value]) =>
    value !== undefined)) as Partial<AuthoritiesBuildSettings>;
  if (Object.keys(build).length) changed = updateAuthoritiesDraft(changed, { type: "set-settings", settings: build });
  if (outputMode) changed = applyAuthoritiesUserAction(changed,
    { type: "set-output-mode", outputMode });
  if (insertIntoDocument !== undefined) changed = updateAuthoritiesDraft(changed,
    { type: "set-document-output", enabled: insertIntoDocument });
  return changed;
}

export type AttachOptions = { origin?: "manual" | "original" | "reconstructed"; sourceUrl?: string | null; pageCount?: number;
  pageLabels?: Array<string | null>; pagesNeedingOcr?: number[] };
export function attachAuthorityPdf(draft: AuthoritiesDraft, authority: AuthorityIdentity,
  binding: WorkProductInput, filename: string, sourceSha256: string, language: AuthoritySourceLanguage, options: AttachOptions = {}) {
  return updateAuthoritiesDraft(draft, attachSourceAction(draft, authority, binding, filename, sourceSha256, language, options));
}

/** The action that attaches a PDF to an authority, as its language's source (replacing it where there is one). */
export function attachSourceAction(draft: AuthoritiesDraft, authority: AuthorityIdentity,
  binding: WorkProductInput, filename: string,
  sourceSha256: string, language: AuthoritySourceLanguage, { origin = "manual",
    sourceUrl = authority.source.kind === "pending-canlii" ? authority.source.pdfUrl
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
export async function folderPdfAuthority(draft: AuthoritiesDraft, { filename, bytes }: { filename: string; bytes: Buffer },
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
export async function authorityPdfCaption(draft: AuthoritiesDraft, authorityId: string, bytes: Buffer, autoFetched = false) {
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
  slot: AuthoritiesBookSlot; supplementId?: string;
}, binding: WorkProductInput, filename: string,
sourceSha256: string) {
  if (input.supplementId && input.slot !== "supplemental") {
    throw new ApplicationError(400, "Only another book PDF can have a supplemental ID");
  }
  if (input.slot === "brief" && (draft.import.kind !== "document" || draft.import.fileType !== "docx")) {
    throw new ApplicationError(400, "Only a Word brief takes a separate brief PDF");
  }
  const existing = input.slot === "supplemental"
    ? draft.bookParts.supplements.find(({ id }) => id === input.supplementId)
    : draft.bookParts[input.slot];
  if (input.supplementId && !existing) {
    throw new ApplicationError(409, "This book PDF is no longer in the draft");
  }
  const partId = input.slot === "supplemental" ? input.supplementId ?? randomUUID() : input.slot;
  const pdf = { bindingRole: existing?.bindingRole ?? `book:${input.slot}:${partId}`, filename,
    sourceSha256 };
  return input.slot === "supplemental"
    ? updateAuthoritiesDraft(draft, { type: "set-book-supplement", supplement: { ...pdf, id: partId }, binding })
    : updateAuthoritiesDraft(draft, { type: "set-book-part", slot: input.slot, pdf, binding });
}

const sameValue = (values: unknown[]) => values.length > 0 &&
  values.every((value) => JSON.stringify(value) === JSON.stringify(values[0]));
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

function manualOccurrence(draft: AuthoritiesDraft, unit: AuthoritiesDraft["units"][number],
  start: number, end: number, donors: AuthorityOccurrence[], sources: CitationServices) {
  while (start < end && /\s/u.test(unit.text[start])) start += 1;
  while (end > start && /\s/u.test(unit.text[end - 1])) end -= 1;
  if (start >= end) throw new ApplicationError(400,
    "The edit must leave citation text on both sides");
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

function trimmedRange(unit: AuthoritiesDraft["units"][number], start: number, end: number) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end <= start || end > unit.text.length) {
    throw new ApplicationError(400, "Select text inside this citation unit");
  }
  while (start < end && /\s/u.test(unit.text[start])) start += 1;
  while (end > start && /\s/u.test(unit.text[end - 1])) end -= 1;
  if (start === end) throw new ApplicationError(400, "Select citation text");
  return { start, end, text: unit.text.slice(start, end) };
}

function selectedRange(draft: AuthoritiesDraft, occurrenceId: string, start: number, end: number) {
  const occurrence = draft.occurrences[occurrenceId];
  const unit = occurrence && draft.units.find(({ id }) => id === occurrence.unitId);
  if (!occurrence || !unit) throw new ApplicationError(400, "Select text inside this citation unit");
  return { occurrence, unit, ...trimmedRange(unit, start, end) };
}

/** A citation on the review list and the unit it is in. */
function reviewItem(draft: AuthoritiesDraft, occurrenceId: string) {
  const occurrence = draft.occurrences[occurrenceId];
  const unit = occurrence && draft.units.find(({ id }) => id === occurrence.unitId);
  if (!occurrence || !unit) throw new ApplicationError(400, "Citation review item not found");
  return { occurrence, unit };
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

function removeUnusedDetections(draft: AuthoritiesDraft, donors: AuthorityOccurrence[],
  retainedId: string | null) {
  let changed = draft;
  for (const id of new Set(donors.flatMap(({ authorityId }) => authorityId ? [authorityId] : []))) {
    if (id === retainedId || !unusedScanOnlyAuthority(changed, id)) continue;
    changed = updateAuthoritiesDraft(changed, { type: "remove-authority", authorityId: id });
  }
  return changed;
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
  let changed = draft;
  // The span the occurrence extends from: the selection itself for a parsed match,
  // but manualOccurrence's whitespace-trimmed bounds on the manual path.
  let basis = { start: selected.start, end: selected.end };
  if (match && key) {
    const known = knownAuthority(draft, key, sources);
    const discovered = known ?? parsedAuthority(match, key);
    if (!known) changed = updateAuthoritiesDraft(draft,
      { type: "add-authority", authority: discovered });
    const selectedName = styledName(match);
    if (known && selectedName && !known.name && !known.displayName) changed = updateAuthoritiesDraft(changed,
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
  if (occurrence.pinpointSpan && intersects(selected.start, selected.end,
    occurrence.pinpointSpan)) throw new ApplicationError(400,
    "Select the authority without its pinpoint");
  occurrence.evidenceIds = evidenceIds;
  occurrence.authoritySpan = { start: selected.start, end: selected.end, text: selected.text };
  // The pinpoints stay the citation's wherever they lie; the range is the authority alone.
  occurrence.pinpointSpan = previousPinpoint?.span ?? null;
  occurrence.pinpoints = previousPinpoint?.values ?? [];
  if (previousPinpoint?.phrase) occurrence.pinpointPhrase = previousPinpoint.phrase;
  else delete occurrence.pinpointPhrase;
  Object.assign(occurrence, basis, { text: selected.unit.text.slice(basis.start, basis.end) });
  changed = updateAuthoritiesDraft(changed, { type: "replace-occurrences",
    occurrenceIds: [occurrence.id, ...absorbedIds], replacements: [occurrence] });
  return removeUnusedDetections(changed, donors, occurrence.authorityId);
}

const placed = (item: AuthorityOccurrence["pinpoints"][number]): item is Pinpoint =>
  item.start !== undefined && item.end !== undefined;
type Pinpoint = AuthorityOccurrence["pinpoints"][number] & { start: number; end: number };
/** The pinpoints written in [start, end) of a unit's text, each with its kind and place. The engine
 *  reads them as it reads an ibid's: the locator words before them ("at para", "s", "pp"), up to
 *  three words back, give their kind. Unless `strict`, a value with no such words is a page. */
const pinpointsAt = (text: string, start: number, end: number, strict = false): Pinpoint[] =>
  structureNative().pinpointsAt(text, start, end, strict);

/** The pinpoints a selection of a unit's text holds, read as a save reads them: the review shows
 *  an added pinpoint whole, its kind included, without waiting for the save. */
export function readPinpoints(text: unknown, start: unknown, end: unknown) {
  const unit = typeof text === "string" ? text : "", from = Number(start), to = Number(end);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > unit.length || to <= from)
    throw new ApplicationError(400, "Select the pinpoint in this citation's paragraph or footnote");
  return pinpointsAt(unit, from, to).map(({ kind, start, end }) => ({ kind, start, end }));
}

/** The citation's pinpoints as given, its range untouched: they may lie anywhere in its unit. */
function placePinpoints(draft: AuthoritiesDraft, current: AuthorityOccurrence,
  unit: AuthoritiesDraft["units"][number], pinpoints: Pinpoint[], manual = true) {
  const ordered = [...pinpoints].sort((left, right) => left.start - right.start);
  if (ordered.some((pin, index) => index && pin.start < ordered[index - 1].end))
    throw new ApplicationError(400, "Pinpoints cannot overlap");
  if (ordered.some((pin) => intersects(pin.start, pin.end, current.authoritySpan)))
    throw new ApplicationError(400, "Select the pinpoint without the authority");
  const span = ordered.length ? { start: ordered[0].start, end: ordered.at(-1)!.end } : null;
  const { pinpointPhrase, pinpointManual: _manual, ...rest } = structuredClone(current);
  const occurrence: AuthorityOccurrence = { ...rest, pinpoints: ordered, ...manual && { pinpointManual: true as const }, reviewed: true,
    pinpointSpan: span && { ...span, text: unit.text.slice(span.start, span.end) },
    // The phrase as written stays while it still holds every pinpoint ("at paras 82, 91").
    ...(span && pinpointPhrase && pinpointPhrase.start <= span.start && pinpointPhrase.end >= span.end && { pinpointPhrase }) };
  return updateAuthoritiesDraft(draft, { type: "replace-occurrences", occurrenceIds: [current.id],
    replacements: [occurrence] });
}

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
  const { pinpointSpan, pinpointPhrase, pinpoints, pinpointManual } = selected.occurrence, next = replacement.occurrence;
  next.id = selected.occurrence.id;
  if ((pinpointManual || !next.pinpoints.length) && ![pinpointSpan, ...pinpoints.filter(placed)]
    .some((span) => span && intersects(span.start, span.end, next.authoritySpan))) {
    Object.assign(next, { pinpoints: structuredClone(pinpoints), pinpointSpan }, pinpointManual && { pinpointManual });
    if (pinpointPhrase) next.pinpointPhrase = pinpointPhrase; else delete next.pinpointPhrase;
  }
  const replacements = [replacement];
  for (const donor of donors) {
    if (donor.id === action.occurrenceId) continue;
    for (const [start, end] of [[donor.start, selected.start], [selected.end, donor.end]]) {
      if (start < end && selected.unit.text.slice(start, end).trim())
        replacements.push(manualOccurrence(draft, selected.unit, start, end, [donor], sources));
    }
  }
  const changed = updateAuthoritiesDraft(withDiscovered(draft, replacements), { type: "replace-occurrences",
    occurrenceIds: donors.map(({ id }) => id), replacements: replacements.map(({ occurrence }) => occurrence) });
  const editor = editAuthoritiesDraft(changed);
  for (const { occurrence, parsedName } of replacements) {
    const authority = occurrence.authorityId && editor.draft.authorities[occurrence.authorityId];
    if (!authority || !parsedName) continue;
    // An expanded manuscript name must not replace a publisher's name or the reviewer's label.
    authority.mentionedAs = parsedName;
    if (!authority.sourceIdentity && !authority.userAdded) authority.name = parsedName;
  }
  return removeUnusedDetections(editor.result(), donors, replacement.occurrence.authorityId);
}

/** The draft with the authorities its replacement citations found listed. */
function withDiscovered(draft: AuthoritiesDraft, replacements: ReturnType<typeof manualOccurrence>[]) {
  let changed = draft;
  for (const { discovered } of replacements) if (discovered && !changed.authorities[discovered.id])
    changed = updateAuthoritiesDraft(changed, { type: "add-authority", authority: discovered });
  return changed;
}

/** The counterpart of set-pinpoint-span: a pinpoint that belongs to another citation. The
 *  citation keeps its range. */
function clearPinpoint(draft: AuthoritiesDraft, occurrenceId: string) {
  const { occurrence: current, unit } = reviewItem(draft, occurrenceId);
  if (!current.pinpointSpan && !current.pinpoints.length) throw new ApplicationError(400, "This citation has no pinpoint");
  return placePinpoints(draft, current, unit, []);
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
  const changed = withDiscovered(draft, replacements);
  return action.type === "split-occurrence"
    ? updateAuthoritiesDraft(changed, { type: "split-occurrence", occurrenceId: action.occurrenceId,
      replacements: [replacements[0].occurrence, replacements[1].occurrence] })
    : updateAuthoritiesDraft(changed, { type: "merge-occurrences", occurrenceIds: ids,
      replacement: replacements[0].occurrence });
}

export function applyAuthoritiesUserAction(
  draft: AuthoritiesDraft,
  action: AuthoritiesUserAction,
  sources: CitationServices = authorityCitationServices,
) {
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
  if (action.type === "begin-canlii-handoff") {
    const authority = draft.authorities[action.authorityId];
    const pageUrl = authority && canliiCasePage(authority);
    if (!authority || !pageUrl) throw new ApplicationError(409,
      "A canonical CanLII link is not available for this authority");
    return updateAuthoritiesDraft(draft, { ...action, pageUrl });
  }
  if (action.type === "set-authority-span" || action.type === "set-pinpoint-span") {
    return correctOccurrenceSpan(draft, action, sources);
  }
  if (action.type === "set-citation-range") return setCitationRange(draft, action, sources);
  if (action.type === "clear-pinpoint") return clearPinpoint(draft, action.occurrenceId);
  if (action.type === "set-pinpoints") return setPinpoints(draft, action);
  if (action.type === "add-occurrence") return addOccurrence(draft, action, sources);
  if (action.type === "remove-occurrence") {
    const { occurrence } = reviewItem(draft, action.occurrenceId);
    return removeUnusedDetections(updateAuthoritiesDraft(draft, action), [occurrence], null);
  }
  return action.type === "split-occurrence" || action.type === "merge-occurrence"
    ? editOccurrences(draft, action, sources) : updateAuthoritiesDraft(draft, action);
}
