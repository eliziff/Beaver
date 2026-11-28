import type { LegalEvidenceReceipt } from "mike/shared/runtime/researchContract.mjs";
import { attachedAuthoritySources, authoritiesBookPdfs, removeUnusedBinding, replaceSource } from "mike/shared/authorities-sources.mjs";
import { sha256 } from "./hash";
import { normalizeWhitespace } from "./text";
import {
  AuthoritiesDomainError,
  exactSourceHash,
  same,
  sameSnapshot,
  type AuthoritiesAction,
  type AuthoritiesDraft,
  type AuthoritiesFreshReview,
  type AuthoritiesLedgerOccurrence,
  type AuthoritiesReviewUnit,
  type AuthorityCitationLedger,
  type AuthorityIdentity,
  type AuthorityOccurrence,
  type AuthoritySeed,
  type AuthoritySourceDecision,
} from "./authoritiesDomain";

const uniqueSorted = (values: string[]) => [...new Set(values)].sort();
/** Locators once each, in one order. */
const uniqueLocators = (locators: ReadonlyArray<{ kind: string; label: string }>) =>
  uniqueSorted(locators.map(({ kind, label }) => `${kind}\0${label}`)).map((value) => {
    const [kind, label] = value.split("\0");
    return { kind, label };
  });

export function requireRecord<T>(record: Record<string, T>, id: string, label: string): T {
  const value = record[id];
  if (!value) throw new AuthoritiesDomainError(`Unknown ${label}: ${id}`);
  return value;
}

/** An authority's source decision once it has no PDF: resolved where it has a source identity. */
export const unattached = (authority: AuthorityIdentity): AuthoritySourceDecision =>
  authority.sourceIdentity ? { kind: "resolved" } : { kind: "unresolved" };

const occurrenceCarryKey = ({ unitId, sourceTextSha256, localOrdinal }: AuthorityOccurrence) =>
  `${unitId}\0${sourceTextSha256}\0${localOrdinal}`;
export const ignoredOccurrenceKey = (item: AuthorityOccurrence) =>
  sha256(`not-citation\0${occurrenceCarryKey(item)}`);

/** Keeps a citation marked "Not a citation", and the authority it cited, for restoring. */
export const dismiss = (draft: AuthoritiesDraft, item: AuthorityOccurrence) => {
  const authority = item.authorityId ? draft.authorities[item.authorityId] : undefined;
  (draft.dismissedOccurrences ??= {})[item.id] = {
    occurrence: structuredClone(item),
    authority: authority ? structuredClone(authority) : null,
  };
};

/** Projects already-grounded receipts using the Rust-owned authority key supplied by the caller. */
export function authoritySeedFromReceipts(
  key: string,
  receipts: readonly LegalEvidenceReceipt[],
): AuthoritySeed {
  if (!key.trim() || !receipts.length) {
    throw new AuthoritiesDomainError("Authority key and receipts are required.");
  }
  const first = receipts[0];
  const identity = (receipt: LegalEvidenceReceipt) => [receipt.provider,
    receipt.source_class, receipt.stable_source_id, receipt.source_sha256, receipt.citation,
    receipt.name, receipt.version, receipt.external_url];
  if (receipts.some((receipt) => !same(identity(receipt), identity(first)))) {
    throw new AuthoritiesDomainError("Evidence receipts must identify one exact source version.");
  }
  if (!exactSourceHash(first.source_sha256)) {
    throw new AuthoritiesDomainError("Evidence receipts require an exact source hash.");
  }
  return {
    key,
    kind: first.source_class,
    provider: first.provider,
    stableSourceId: first.stable_source_id,
    sourceSha256: first.source_sha256,
    citation: first.citation,
    name: first.name,
    version: first.version,
    externalUrl: first.external_url,
    evidenceIds: uniqueSorted(receipts.map((receipt) => receipt.evidence_id)),
    locators: uniqueLocators(receipts.map(({ locator }) => locator)),
  };
}

export const authorityFromSeed = (seed: AuthoritySeed): AuthorityIdentity => ({
  id: seed.key,
  key: seed.key,
  kind: seed.kind,
  citation: seed.citation,
  name: seed.name,
  displayName: null,
  evidenceIds: [...seed.evidenceIds],
  locators: structuredClone(seed.locators),
  sourceIdentity: {
    provider: seed.provider, stableSourceId: seed.stableSourceId,
    sourceSha256: seed.sourceSha256, version: seed.version, externalUrl: seed.externalUrl,
    ...(seed.citationForms ? { citationForms: seed.citationForms } : {}),
  },
  excluded: false,
  source: { kind: "resolved" },
});

function ledgerSpans(item: AuthoritiesLedgerOccurrence, citation: string) {
  const local = item.text.toLocaleLowerCase().indexOf(citation.toLocaleLowerCase());
  const coreStart = local < 0 ? item.start : item.start + local;
  const coreEnd = local < 0 ? item.end : coreStart + citation.length;
  const coreSpan = {
    start: coreStart, end: coreEnd,
    text: item.unit.text.slice(coreStart, coreEnd),
  };
  const candidates = item.pinpoints.flatMap(({ text }) => {
    const at = item.text.lastIndexOf(text);
    return at < 0 ? [] : [{ start: item.start + at, end: item.start + at + text.length }];
  }).sort((left, right) => left.start - right.start);
  const pinpointSpan = candidates.length ? {
    start: candidates[0].start,
    end: candidates.at(-1)!.end,
    text: item.unit.text.slice(candidates[0].start, candidates.at(-1)!.end),
  } : null;
  return { authoritySpan: coreSpan, coreSpan, pinpointSpan };
}

/** Citation forms observed for one authority, in filing order. A citation that another authority
 * answers to stays that authority's even where a reviewer linked it here, so source resolution can
 * never take this authority for the other and merge the two. A citation the brief broke across
 * lines is the same citation on one line, and is looked up as one. */
export function authorityCitationForms(draft: AuthoritiesDraft, authorityId: string): string[] {
  return citationForms(draft)(authorityId);
}

/** The CanLII page of an authority's decision in language (English by default): the first its citations name, as the
 *  import read them, else its source's. */
export const canliiCasePage = (authority: AuthorityIdentity, language = "en") =>
  authority.canlii?.find((page) => !page.legislation && page[language === "fr" ? "fr" : "en"])?.[language === "fr" ? "fr" : "en"]
    ?? authority.sourceIdentity?.canliiUrl ?? null;

/** authorityCitationForms of each of the draft's authorities, as it stands, from one reading of the draft. */
export function citationForms(draft: AuthoritiesDraft) {
  // The authorities answering to each form: their citations and their sources' forms.
  const owners = new Map<string, Set<string>>();
  for (const { id, citation, sourceIdentity } of Object.values(draft.authorities))
    for (const form of [citation, ...(sourceIdentity?.citationForms ?? [])].map(normalizeWhitespace))
      (owners.get(form) ?? owners.set(form, new Set()).get(form)!).add(id);
  // Each authority's citations, in filing order.
  const cited = new Map<string, AuthorityOccurrence[]>();
  for (const unit of draft.units) for (const occurrenceId of unit.occurrenceIds) {
    const occurrence = draft.occurrences[occurrenceId];
    if (!occurrence?.authorityId || occurrence.kind === "reference") continue;
    (cited.get(occurrence.authorityId) ?? cited.set(occurrence.authorityId, []).get(occurrence.authorityId)!).push(occurrence);
  }
  return (authorityId: string) => {
    const canonical = requireRecord(draft.authorities, authorityId, "authority").citation;
    const forms = new Set([canonical, ...(draft.authorities[authorityId].sourceIdentity?.citationForms ?? [])]
      .map(normalizeWhitespace));
    const another = (form: string) => [...owners.get(form) ?? []].some((id) => id !== authorityId);
    for (const occurrence of cited.get(authorityId) ?? []) {
      if (another(normalizeWhitespace(occurrence.citation))) continue;
      forms.add(normalizeWhitespace(occurrence.citation));
      forms.add(normalizeWhitespace(occurrence.authoritySpan.text));
    }
    forms.delete("");
    return [...forms];
  };
}

export function ingestLedger(draft: AuthoritiesDraft, ledger: AuthorityCitationLedger) {
  if (ledger.schemaVersion !== "beaver.authority-ledger.v1") {
    throw new AuthoritiesDomainError("Invalid citation ledger schema version.");
  }
  if (draft.import.kind !== "document" || !draft.import.snapshot ||
      !sameSnapshot(draft.import.snapshot, ledger.document)) {
    throw new AuthoritiesDomainError("Citation ledger does not match the imported document version.");
  }
  const authorities = Object.fromEntries(ledger.seeds.map((seed) =>
    [seed.key, authorityFromSeed(seed)]));
  if (Object.keys(authorities).length !== ledger.seeds.length) {
    throw new AuthoritiesDomainError("Citation ledger has duplicate authority keys.");
  }
  const units = new Map<string, AuthoritiesReviewUnit>();
  const occurrences: Record<string, AuthorityOccurrence> = {};
  for (const item of ledger.occurrences) {
    const authority = requireRecord(authorities, item.authorityKey, "ledger authority");
    const { sourceTextSha256: _, ...fields } = item.unit;
    const unit = units.get(item.unit.id) ?? { ...fields, occurrenceIds: [] };
    if (units.has(item.unit.id) && !same({ ...unit, occurrenceIds: [] }, { ...fields, occurrenceIds: [] }))
      throw new AuthoritiesDomainError(`Citation ledger changes unit ${item.unit.id}.`);
    unit.occurrenceIds.push(item.id);
    units.set(unit.id, unit);
    occurrences[item.id] = {
      id: item.id, unitId: unit.id, start: item.start, end: item.end, text: item.text,
      ...ledgerSpans(item, authority.citation),
      kind: item.displayedForm === "supra" || item.displayedForm === "ibid"
        ? "reference" : authority.kind,
      citation: authority.citation,
      authorityId: item.authorityKey,
      reference: item.displayedForm === "full" ? null : { kind: item.displayedForm, targetAuthorityId: item.authorityKey },
      referenceKind: item.displayedForm === "full" ? undefined : item.displayedForm,
      pinpoints: [...item.pinpoints], evidenceIds: [...item.evidenceIds],
      sourceTextSha256: item.unit.sourceTextSha256,
      localOrdinal: item.localOrdinal, reviewed: true,
    };
  }
  draft.ledger = structuredClone(ledger);
  const retained = new Set([draft.import.bindingRole,
    ...authoritiesBookPdfs(draft).map(({ bindingRole }) => bindingRole)]);
  draft.bindings = Object.fromEntries(Object.entries(draft.bindings)
    .filter(([role]) => retained.has(role)));
  draft.units = [...units.values()].sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id));
  draft.occurrences = occurrences;
  draft.authorities = authorities;
  draft.authorityOrder = ledger.seeds.map(({ key }) => key);
}

export function replaceOccurrences(
  draft: AuthoritiesDraft,
  ids: string[],
  replacements: AuthorityOccurrence[],
  allowExpansion = false,
) {
  const first = requireRecord(draft.occurrences, ids[0], "occurrence");
  const unit = draft.units.find(({ id }) => id === first.unitId);
  if (!unit || ids.some((id) => draft.occurrences[id]?.unitId !== unit.id)) {
    throw new AuthoritiesDomainError("Occurrence edit must remain in one review unit.");
  }
  const positions = ids.map((id) => unit.occurrenceIds.indexOf(id));
  if (positions.some((position) => position < 0) ||
      positions.some((position, index) => index && position !== positions[0] + index)) {
    throw new AuthoritiesDomainError("Occurrence edit requires adjacent review items.");
  }
  const min = Math.min(...ids.map((id) => draft.occurrences[id].start));
  const max = Math.max(...ids.map((id) => draft.occurrences[id].end));
  if (replacements.some((item) => item.unitId !== unit.id || !allowExpansion &&
      (item.start < min || item.end > max))) {
    throw new AuthoritiesDomainError("Replacement occurrences must stay inside the original span.");
  }
  for (const id of ids) delete draft.occurrences[id];
  for (const item of replacements) draft.occurrences[item.id] = structuredClone(item);
  unit.occurrenceIds.splice(positions[0], ids.length, ...replacements.map(({ id }) => id));
}

/**
 * A detection nothing points at any more: the scan's leavings once the user has
 * rejected or re-spanned the citation it came from. An authority an occurrence
 * still cites - directly or as the target of a supra or ibid - is in the
 * document, so it is never swept away.
 */
export function unusedScanOnlyAuthority(draft: AuthoritiesDraft, id: string) {
  const authority = draft.authorities[id];
  return !!authority?.scanOnly &&
    !attachedAuthoritySources(authority.source).some(({ origin }) => origin === "manual") &&
    !authority.evidenceIds.length && !authority.displayName && !authority.excluded &&
    !authority.locators.length &&
    !Object.values(draft.occurrences).some(({ authorityId, reference }) =>
      authorityId === id || reference?.targetAuthorityId === id);
}

function resolvedNameSpan(value: string, name: string) {
  const tokens = (text: string) => [...text.matchAll(/[\p{L}\p{M}\p{N}_’'-]+\.?/gu)].map((match) => ({
    value: match[0].normalize("NFKD").toLowerCase().replace(/\.$/u, ""),
    start: match.index, end: match.index + match[0].length,
  }));
  const source = tokens(value), wanted = tokens(name).map(({ value: token }) => token);
  for (let index = 0; wanted.length && index <= source.length - wanted.length; index += 1) {
    if (wanted.every((token, offset) => source[index + offset].value === token)) {
      return { start: source[index].start, end: source[index + wanted.length - 1].end };
    }
  }
  return null;
}

export function resolveAuthority(
  draft: AuthoritiesDraft,
  action: Extract<AuthoritiesAction, { type: "resolve-authority" }>,
) {
  requireRecord(draft.authorities, action.authorityId, "authority");
  if (!action.citation.trim()) throw new AuthoritiesDomainError("Authority citation is required.");
  const aliases = draft.authorityOrder.map((id) => draft.authorities[id]).filter((authority) =>
    authority.id === action.authorityId || authority.sourceIdentity?.provider ===
      action.source.provider && authority.sourceIdentity.stableSourceId ===
      action.source.stableSourceId);
  const survivor = aliases[0];
  const aliasIds = new Set(aliases.map(({ id }) => id));
  const attached = aliases.flatMap(({ source }) => attachedAuthoritySources(source));
  const bilingual = attached.find(({ language }) => language === "bilingual");
  const preserved = bilingual ? [bilingual] : (["en", "fr"] as const).flatMap((language) =>
    attached.find((source) => source.language === language) ?? []);
  const roles = attached.map(({ bindingRole }) => bindingRole);
  survivor.citation = action.citation.trim();
  survivor.name = action.name?.trim() || null;
  survivor.displayName = aliases.find(({ displayName }) => displayName !== null)?.displayName ?? null;
  survivor.excluded = aliases.every(({ excluded }) => excluded);
  survivor.evidenceIds = uniqueSorted(aliases.flatMap(({ evidenceIds }) => evidenceIds));
  survivor.locators = uniqueLocators(aliases.flatMap(({ locators }) => locators));
  survivor.sourceIdentity = structuredClone(action.source);
  delete survivor.sourceLookupFailure;
  delete survivor.citedCase;
  survivor.source = preserved.length
    ? { kind: "attached", sources: structuredClone(preserved) } : { kind: "resolved" };
  if (aliases.some((authority) => !authority.scanOnly)) delete survivor.scanOnly;
  if (aliases.some((authority) => authority.userAdded)) survivor.userAdded = true;
  for (const id of aliasIds) if (id !== survivor.id) delete draft.authorities[id];
  draft.authorityOrder = draft.authorityOrder.filter((id) => id === survivor.id || !aliasIds.has(id));
  const units = new Map(draft.units.map((unit) => [unit.id, unit]));
  for (const occurrence of Object.values(draft.occurrences)) {
    if (occurrence.authorityId && aliasIds.has(occurrence.authorityId)) {
      occurrence.authorityId = survivor.id;
    }
    if (occurrence.reference && aliasIds.has(occurrence.reference.targetAuthorityId)) {
      occurrence.reference.targetAuthorityId = survivor.id;
    }
    if (action.name && occurrence.kind === "case" && occurrence.authorityId === survivor.id) {
      const unit = units.get(occurrence.unitId);
      const local = unit?.text.slice(occurrence.start, occurrence.authoritySpan.end) ?? "";
      const span = resolvedNameSpan(local, action.name);
      const start = occurrence.start + (span?.start ?? 0);
      if (unit && span && start < occurrence.authoritySpan.start) {
        occurrence.authoritySpan = {
          start, end: occurrence.authoritySpan.end,
          text: unit.text.slice(start, occurrence.authoritySpan.end),
        };
        occurrence.start = Math.min(occurrence.start, start);
        occurrence.text = unit.text.slice(occurrence.start, occurrence.end);
      }
    }
  }
  for (const role of roles) removeUnusedBinding(draft, role);
}

export function clearAutomaticSources(draft: AuthoritiesDraft) {
  for (const authority of Object.values(draft.authorities)) {
    if (authority.source.kind === "pending-canlii") replaceSource(draft, authority, unattached(authority));
    else if (authority.source.kind === "attached") {
      const sources = authority.source.sources.filter(({ origin }) => origin === "manual");
      if (sources.length !== authority.source.sources.length) replaceSource(draft, authority,
        sources.length ? { kind: "attached", sources } : unattached(authority));
    }
  }
}

/** Carries a source identity or a source PDF: the user's resolution, not scan leavings. */
const resolvedAuthority = (authority: AuthorityIdentity) => !!authority.sourceIdentity ||
  attachedAuthoritySources(authority.source).length > 0;

function groupOccurrences(items: AuthorityOccurrence[]) {
  const groups = new Map<string, AuthorityOccurrence[]>();
  for (const item of items) {
    const key = occurrenceCarryKey(item);
    const group = groups.get(key);
    if (group) group.push(item); else groups.set(key, [item]);
  }
  return groups;
}

function groupUnits(draft: AuthoritiesDraft) {
  const groups = new Map<string, AuthoritiesReviewUnit[]>();
  for (const unit of draft.units) {
    const occurrences = unit.occurrenceIds.map((id) => draft.occurrences[id]);
    const hashes = new Set(occurrences.map((item) => item?.sourceTextSha256));
    const ordinals = new Set(occurrences.map((item) => item?.localOrdinal));
    if (!occurrences.length || occurrences.some((item) => !item) || hashes.size !== 1 ||
        ordinals.size !== occurrences.length) continue;
    const key = `${unit.id}\0${unit.ordinal}\0${[...hashes][0]}`;
    const group = groups.get(key);
    if (group) group.push(unit); else groups.set(key, [unit]);
  }
  return groups;
}

export function refresh(draft: AuthoritiesDraft, review: AuthoritiesFreshReview) {
  const incoming = review.cover;
  const cover = incoming ? {
    courtFileNumber: draft.cover.courtFileNumber || incoming.courtFileNumber,
    partyGroups: draft.cover.partyGroups.length ? draft.cover.partyGroups : incoming.partyGroups,
    applicationUnder: draft.cover.applicationUnder || incoming.applicationUnder,
    title: draft.cover.title || incoming.title,
    ...(draft.cover.judicialCentre || incoming.judicialCentre
      ? { judicialCentre: draft.cover.judicialCentre || incoming.judicialCentre } : {}),
    ...(draft.cover.contact ?? incoming.contact ? { contact: draft.cover.contact ?? incoming.contact } : {}),
  } : draft.cover;
  const fresh: AuthoritiesDraft = {
    ...draft, ...structuredClone(review),
    cover: structuredClone(cover), ledger: null,
    discrepancyDecisions: { ...draft.discrepancyDecisions }, dismissedOccurrences: {},
  };
  // "Not a citation" holds only while the user leaves that text alone. A citation
  // put back over the same words - by hand, by a span correction, by a split -
  // withdraws the decision, which is otherwise unreachable: its id is a digest of
  // the detection's own ordinal, which no later gesture can name.
  const restored = (item: AuthorityOccurrence) => Object.values(draft.occurrences).some(
    (kept) => kept.unitId === item.unitId && kept.sourceTextSha256 === item.sourceTextSha256 &&
      kept.start < item.end && item.start < kept.end);
  for (const item of Object.values(fresh.occurrences)) {
    const decision = ignoredOccurrenceKey(item);
    if (draft.discrepancyDecisions[decision] !== "ignore") continue;
    if (restored(item)) delete fresh.discrepancyDecisions[decision];
    else { dismiss(fresh, item); replaceOccurrences(fresh, [item.id], []); }
  }
  for (const { bindingRole } of authoritiesBookPdfs(draft)) {
    if (draft.bindings[bindingRole]) {
      fresh.bindings[bindingRole] = structuredClone(draft.bindings[bindingRole]);
    }
  }
  for (const id of draft.authorityOrder) {
    const old = draft.authorities[id];
    if (old.userAdded && !Object.values(fresh.authorities).some(({ key }) => key === old.key)) {
      fresh.authorities[id] = structuredClone(old);
      fresh.authorityOrder.push(id);
    }
  }
  // Two entries for one citation key are one authority: the resolved one - the
  // one carrying a source identity or a source PDF - is the survivor the fresh
  // scan inherits from, never an unresolved twin listed beside it.
  const byKey = (items: AuthorityIdentity[]) => {
    const map = new Map<string, AuthorityIdentity>();
    for (const item of items) {
      const held = map.get(item.key);
      if (!held || !resolvedAuthority(held) && resolvedAuthority(item)) map.set(item.key, item);
    }
    return map;
  };
  const oldByKey = byKey(Object.values(draft.authorities));
  const freshByKey = byKey(Object.values(fresh.authorities));
  const remap = new Map<string, string>();
  for (const authority of Object.values(fresh.authorities)) {
    const old = oldByKey.get(authority.key);
    if (!old) continue;
    remap.set(old.id, authority.id);
    authority.displayName = old.displayName;
    authority.excluded = old.excluded;
    if (old.annotations) authority.annotations = structuredClone(old.annotations);
    if (old.highlightExclusions?.length) {
      authority.highlightExclusions = structuredClone(old.highlightExclusions);
    }
    if (old.userAdded) authority.userAdded = true;
    if (!old.scanOnly) delete authority.scanOnly;
    const changedIdentity = Boolean(authority.sourceIdentity) &&
      !same(authority.sourceIdentity, old.sourceIdentity);
    if (!changedIdentity) {
      if (old.sourceVerificationUrl) authority.sourceVerificationUrl = old.sourceVerificationUrl;
      if (old.sourceDownloadFailure) authority.sourceDownloadFailure = old.sourceDownloadFailure;
      authority.evidenceIds = uniqueSorted([...old.evidenceIds, ...authority.evidenceIds]);
      authority.locators = uniqueLocators([...old.locators, ...authority.locators]);
      if (old.source.kind !== "unresolved") {
        authority.name ??= old.name;
        // The citation its source was found by goes with the source: the source is read by it.
        authority.citation = old.citation;
        authority.source = structuredClone(old.source);
        authority.sourceIdentity = structuredClone(old.sourceIdentity);
      }
      attachedAuthoritySources(old.source).forEach(({ bindingRole }) => {
        if (draft.bindings[bindingRole]) fresh.bindings[bindingRole] =
          structuredClone(draft.bindings[bindingRole]);
      });
    }
  }
  fresh.authorityOrder = [...draft.authorityOrder
    .map((id) => freshByKey.get(draft.authorities[id]?.key ?? "")?.id)
    .filter((id): id is string => Boolean(id)),
    ...review.authorityOrder.filter((id) =>
      !draft.authorityOrder.some((oldId) => draft.authorities[oldId]?.key === fresh.authorities[id]?.key)),
  ];
  const carriedUnits = new Set<string>();
  const oldUnits = groupUnits(draft);
  for (const [key, units] of groupUnits(fresh)) {
    const oldMatches = oldUnits.get(key);
    if (units.length !== 1 || oldMatches?.length !== 1) continue;
    const unit = units[0], oldUnit = oldMatches[0];
    const replacements = oldUnit.occurrenceIds.map((id) => {
      const item = structuredClone(draft.occurrences[id]);
      const authorityId = item.authorityId ? remap.get(item.authorityId) ?? null : null;
      const targetAuthorityId = item.reference
        ? remap.get(item.reference.targetAuthorityId) ?? null : null;
      return item.authorityId && !authorityId || item.reference && !targetAuthorityId
        ? null : {
          ...item, unitId: unit.id, authorityId,
          reference: item.reference && targetAuthorityId
            ? { ...item.reference, targetAuthorityId } : null,
        };
    });
    const currentIds = new Set(unit.occurrenceIds);
    if (replacements.some((item) => !item || fresh.occurrences[item.id] &&
        !currentIds.has(item.id))) continue;
    for (const id of unit.occurrenceIds) delete fresh.occurrences[id];
    unit.occurrenceIds = replacements.map((item) => item!.id);
    for (const item of replacements) fresh.occurrences[item!.id] = item!;
    carriedUnits.add(unit.id);
  }
  const oldGroups = groupOccurrences(Object.values(draft.occurrences));
  const newGroups = groupOccurrences(Object.values(fresh.occurrences));
  for (const [key, items] of newGroups) {
    if (carriedUnits.has(items[0].unitId)) continue;
    const oldItems = oldGroups.get(key);
    if (items.length !== 1 || oldItems?.length !== 1) continue;
    const old = oldItems[0];
    const target = old.authorityId ? remap.get(old.authorityId) : undefined;
    if (old.authorityId && !target) continue;
    items[0].reviewed = old.reviewed;
    items[0].authorityId = target ?? null;
    items[0].reference = old.reference && target
      ? { kind: old.reference.kind, targetAuthorityId: target } : null;
  }
  // A re-scan sweeps up its own leavings, never the user's resolutions: rejecting
  // a citation is a decision they make, not something a refresh makes for them.
  for (const id of fresh.authorityOrder) {
    if (unusedScanOnlyAuthority(fresh, id) && !resolvedAuthority(fresh.authorities[id])) {
      delete fresh.authorities[id];
    }
  }
  fresh.authorityOrder = fresh.authorityOrder.filter((id) => fresh.authorities[id]);
  const usedBindings = new Set<string>(fresh.import.kind === "document"
    ? [fresh.import.bindingRole] : []);
  for (const authority of Object.values(fresh.authorities)) {
    attachedAuthoritySources(authority.source).forEach(({ bindingRole }) =>
      usedBindings.add(bindingRole));
  }
  for (const { bindingRole } of authoritiesBookPdfs(fresh)) usedBindings.add(bindingRole);
  fresh.bindings = Object.fromEntries(Object.entries(fresh.bindings)
    .filter(([role]) => usedBindings.has(role)));
  Object.assign(draft, fresh);
}
