import profiles from "./authorities-profiles.json" with { type: "json" };
import { applyCourtProfile } from "./authorities-cover.mjs";
import { authorityProcedure } from "./authorities-order.mjs";
import { attachAuthoritySource, attachedAuthoritySources, authoritiesBookPdfs, removeUnusedBinding, replaceSource } from "./authorities-sources.mjs";

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rrot = (x, n) => (x >>> n) | (x << (32 - n));

/** Synchronous UTF-8 SHA-256 hex digest for browser callers where node:crypto is absent. */
export function sha256Utf8(text) {
  const src = new TextEncoder().encode(text), bitLen = src.length * 8;
  const paddedLen = Math.ceil((src.length + 9) / 64) * 64, padded = new Uint8Array(paddedLen);
  padded.set(src);
  padded[src.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rrot(w[i - 15], 7) ^ rrot(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rrot(w[i - 2], 17) ^ rrot(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rrot(e, 6) ^ rrot(e, 11) ^ rrot(e, 25), ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + K[i] + w[i]) | 0;
      const S0 = rrot(a, 2) ^ rrot(a, 13) ^ rrot(a, 22), maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      hh = g; g = f; f = e; e = (d + temp1) | 0; d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }
  return Array.from(h, (word) => word.toString(16).padStart(8, "0")).join("");
}

export class StandaloneAuthoritiesDomainError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const AUTHORITIES_PROFILES = new Map(profiles.map((profile) => [profile.id, profile]));
export const authoritiesProfileIds = profiles.map(({ id }) => id);
export const same = (left, right) => {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) return left.length === right.length && left.every((item, i) => same(item, right[i]));
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && same(left[key], right[key]));
};
export const exactSourceHash = (value) => /^(?:sha256:)?[a-f0-9]{64}$/u.test(value);
export const sameSnapshot = (left, right) =>
  left.documentId === right.documentId && left.versionId === right.versionId && left.sha256 === right.sha256;
export const normalizeWhitespace = (text) => text.trim().replace(/[ \t\r\n\f\v]+/gu, " ");
export const isObservedSourceUrl = (value) => {
  if (typeof value !== "string" || value.length > 8192) return false;
  try { const url = new URL(value); return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password; }
  catch { return false; }
};

const uniqueSorted = (values) => [...new Set(values)].sort();
/** Locators once each, in one order. */
const uniqueLocators = (locators) =>
  uniqueSorted(locators.map(({ kind, label }) => `${kind}\0${label}`)).map((value) => {
    const [kind, label] = value.split("\0");
    return { kind, label };
  });
const unattached = (authority) => authority.sourceIdentity ? { kind: "resolved" } : { kind: "unresolved" };
const occurrenceCarryKey = ({ unitId, sourceTextSha256, localOrdinal }) => `${unitId}\0${sourceTextSha256}\0${localOrdinal}`;
const setOptional = (target, key, value) => {
  if (value !== null && value !== undefined && value !== "") target[key] = structuredClone(value);
  else delete target[key];
};
const insertOccurrence = (draft, unit, item) => {
  const after = unit.occurrenceIds.findIndex((id) => draft.occurrences[id]?.start >= item.end);
  draft.occurrences[item.id] = item;
  unit.occurrenceIds.splice(after < 0 ? unit.occurrenceIds.length : after, 0, item.id);
};
const intersects = (start, end, span) => start < span.end && span.start < end;
const placed = (item) => item.start !== undefined && item.end !== undefined;
const resolvedAuthority = (authority) => !!authority.sourceIdentity || attachedAuthoritySources(authority.source).length > 0;
function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (key === null) continue;
    const group = groups.get(key);
    if (group) group.push(item); else groups.set(key, [item]);
  }
  return groups;
}
const groupOccurrences = (items) => groupBy(items, occurrenceCarryKey);
function groupUnits(draft) {
  return groupBy(draft.units, (unit) => {
    const occurrences = unit.occurrenceIds.map((id) => draft.occurrences[id]);
    const hashes = new Set(occurrences.map((item) => item?.sourceTextSha256));
    const ordinals = new Set(occurrences.map((item) => item?.localOrdinal));
    return !occurrences.length || occurrences.some((item) => !item) || hashes.size !== 1 ||
      ordinals.size !== occurrences.length ? null : `${unit.id}\0${unit.ordinal}\0${[...hashes][0]}`;
  });
}

/** Turns a CanLII case document HTML link into its PDF link; leaves everything else unchanged. */
export const canliiCasePdfUrl = (url) => url == null ? null
  : url.replace(/^(https:\/\/www\.canlii\.org\/(?:en|fr)\/(?:[A-Za-z0-9-]+\/){1,2}doc\/\d{4}\/([a-z0-9-]+)\/\2)\.html$/u, "$1.pdf");

/** The CanLII PDF of an authority's decision in language (English by default): the first its citations name, as the
 *  import read them, else its source's. */
export const canliiCasePage = (authority, language = "en") => canliiCasePdfUrl(
  authority.canlii?.find((page) => !page.legislation && page[language === "fr" ? "fr" : "en"])?.[language === "fr" ? "fr" : "en"]
    ?? authority.sourceIdentity?.canliiUrl ?? null);

/** Keeps a citation marked "Not a citation", and the authority it cited, for restoring. */
export const dismiss = (draft, item) => {
  const authority = item.authorityId ? draft.authorities[item.authorityId] : undefined;
  (draft.dismissedOccurrences ??= {})[item.id] = {
    occurrence: structuredClone(item),
    authority: authority ? structuredClone(authority) : null,
  };
};

/** Import data only: never overwrite user settings, book parts, or accepted decisions. */
export const authoritiesReview = (draft) => ({
  import: draft.import, bindings: draft.bindings, cover: draft.cover, units: draft.units,
  occurrences: draft.occurrences, authorities: draft.authorities,
  authorityOrder: draft.authorityOrder,
});

const authorityFromSeed = (seed) => ({
  id: seed.key, key: seed.key, kind: seed.kind, citation: seed.citation, name: seed.name,
  displayName: null, evidenceIds: [...seed.evidenceIds], locators: structuredClone(seed.locators),
  sourceIdentity: {
    provider: seed.provider, stableSourceId: seed.stableSourceId, sourceSha256: seed.sourceSha256,
    version: seed.version, externalUrl: seed.externalUrl,
    ...(seed.citationForms ? { citationForms: seed.citationForms } : {}),
  },
  excluded: false, source: { kind: "resolved" },
});

function ledgerSpans(item, citation) {
  const local = item.text.toLocaleLowerCase().indexOf(citation.toLocaleLowerCase());
  const coreStart = local < 0 ? item.start : item.start + local;
  const coreEnd = local < 0 ? item.end : coreStart + citation.length;
  const coreSpan = { start: coreStart, end: coreEnd, text: item.unit.text.slice(coreStart, coreEnd) };
  const candidates = item.pinpoints.flatMap(({ text }) => {
    const at = item.text.lastIndexOf(text);
    return at < 0 ? [] : [{ start: item.start + at, end: item.start + at + text.length }];
  }).sort((left, right) => left.start - right.start);
  const pinpointSpan = candidates.length ? {
    start: candidates[0].start, end: candidates.at(-1).end,
    text: item.unit.text.slice(candidates[0].start, candidates.at(-1).end),
  } : null;
  return { authoritySpan: coreSpan, coreSpan, pinpointSpan };
}

function unusedScanOnlyAuthority(draft, id) {
  const authority = draft.authorities[id];
  return !!authority?.scanOnly &&
    !attachedAuthoritySources(authority.source).some(({ origin }) => origin === "manual") &&
    !authority.evidenceIds.length && !authority.displayName && !authority.excluded &&
    !authority.locators.length &&
    !Object.values(draft.occurrences).some(({ authorityId, reference }) =>
      authorityId === id || reference?.targetAuthorityId === id);
}

function resolvedNameSpan(value, name) {
  const tokens = (text) => [...text.matchAll(/[\p{L}\p{M}\p{N}_’'-]+\.?/gu)].map((match) => ({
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

function clearAutomaticSources(draft) {
  for (const authority of Object.values(draft.authorities)) {
    if (authority.source.kind === "pending-canlii") replaceSource(draft, authority, unattached(authority));
    else if (authority.source.kind === "attached") {
      const sources = authority.source.sources.filter(({ origin }) => origin === "manual");
      if (sources.length !== authority.source.sources.length) replaceSource(draft, authority,
        sources.length ? { kind: "attached", sources } : unattached(authority));
    }
  }
}

/** Pure-TS Authorities draft state reducer parameterized by host error class, SHA-256, and draft validator. */
export function createDraftStateEngine({
  DomainError = StandaloneAuthoritiesDomainError,
  sha256 = sha256Utf8,
  validateDraft = () => [],
} = {}) {
  const ignoredOccurrenceKey = (item) => sha256(`not-citation\0${occurrenceCarryKey(item)}`);

  function requireRecord(record, id, label) {
    const value = record[id];
    if (!value) throw new DomainError(`Unknown ${label}: ${id}`);
    return value;
  }

  function authoritiesProfile(id) {
    const profile = AUTHORITIES_PROFILES.get(id);
    if (!profile) throw new DomainError(`Unknown Authorities profile: ${id}`);
    return profile;
  }

  function createAuthoritiesDraft(source, bindings = {}, outputMode = "book") {
    const profile = authoritiesProfile("general");
    return { schemaVersion: "beaver.authorities-draft.v1",
      stage: source.kind === "manual" ? "sources" : "citations",
      import: source, bindings: structuredClone(bindings), outputMode,
      settings: { profileId: "general", ...structuredClone(profile.defaults.settings) },
      cover: { courtFileNumber: "", partyGroups: [], applicationUnder: "", title: "" },
      bookParts: { cover: null, index: null },
      insertIntoDocument: false,
      units: [], occurrences: {}, authorities: {}, authorityOrder: [],
      discrepancyDecisions: {} };
  }

  function normalizeSettings(settings) {
    const profile = authoritiesProfile(settings.profileId);
    const { filingMedium, bookRole, ...rest } = settings;
    const keepMedium = profile.options?.filingMedium?.some(({ value }) => value === filingMedium);
    const keepRole = profile.options?.bookRole?.some(({ value }) => value === bookRole);
    const passageMarking = profile.requirements?.markedPassages && rest.passageMarking === "none"
      ? profile.defaults.settings.passageMarking : rest.passageMarking;
    return { ...rest, passageMarking, ...(keepMedium ? { filingMedium } : {}), ...(keepRole ? { bookRole } : {}) };
  }

  function authoritySeedFromReceipts(key, receipts) {
    if (!key.trim() || !receipts.length) throw new DomainError("Authority key and receipts are required.");
    const first = receipts[0];
    const identity = (receipt) => [receipt.provider, receipt.source_class, receipt.stable_source_id,
      receipt.source_sha256, receipt.citation, receipt.name, receipt.version, receipt.external_url];
    if (receipts.some((receipt) => !same(identity(receipt), identity(first)))) {
      throw new DomainError("Evidence receipts must identify one exact source version.");
    }
    if (!exactSourceHash(first.source_sha256)) {
      throw new DomainError("Evidence receipts require an exact source hash.");
    }
    return {
      key, kind: first.source_class, provider: first.provider, stableSourceId: first.stable_source_id,
      sourceSha256: first.source_sha256, citation: first.citation, name: first.name, version: first.version,
      externalUrl: first.external_url,
      evidenceIds: uniqueSorted(receipts.map((receipt) => receipt.evidence_id)),
      locators: uniqueLocators(receipts.map(({ locator }) => locator)),
    };
  }

  function citationForms(draft) {
    const owners = new Map();
    for (const { id, citation, sourceIdentity } of Object.values(draft.authorities))
      for (const form of [citation, ...(sourceIdentity?.citationForms ?? [])].map(normalizeWhitespace))
        (owners.get(form) ?? owners.set(form, new Set()).get(form)).add(id);
    const cited = new Map();
    for (const unit of draft.units) for (const occurrenceId of unit.occurrenceIds) {
      const occurrence = draft.occurrences[occurrenceId];
      if (!occurrence?.authorityId || occurrence.kind === "reference") continue;
      (cited.get(occurrence.authorityId) ?? cited.set(occurrence.authorityId, []).get(occurrence.authorityId)).push(occurrence);
    }
    return (authorityId) => {
      const canonical = requireRecord(draft.authorities, authorityId, "authority").citation;
      const forms = new Set([canonical, ...(draft.authorities[authorityId].sourceIdentity?.citationForms ?? [])]
        .map(normalizeWhitespace));
      const another = (form) => [...owners.get(form) ?? []].some((id) => id !== authorityId);
      for (const occurrence of cited.get(authorityId) ?? []) {
        if (another(normalizeWhitespace(occurrence.citation))) continue;
        forms.add(normalizeWhitespace(occurrence.citation));
        forms.add(normalizeWhitespace(occurrence.authoritySpan.text));
      }
      forms.delete("");
      return [...forms];
    };
  }

  const authorityCitationForms = (draft, authorityId) => citationForms(draft)(authorityId);

  function ingestLedger(draft, ledger) {
    if (ledger.schemaVersion !== "beaver.authority-ledger.v1") {
      throw new DomainError("Invalid citation ledger schema version.");
    }
    if (draft.import.kind !== "document" || !draft.import.snapshot ||
        !sameSnapshot(draft.import.snapshot, ledger.document)) {
      throw new DomainError("Citation ledger does not match the imported document version.");
    }
    const authorities = Object.fromEntries(ledger.seeds.map((seed) => [seed.key, authorityFromSeed(seed)]));
    if (Object.keys(authorities).length !== ledger.seeds.length) {
      throw new DomainError("Citation ledger has duplicate authority keys.");
    }
    const units = new Map(), occurrences = {};
    for (const item of ledger.occurrences) {
      const authority = requireRecord(authorities, item.authorityKey, "ledger authority");
      const { sourceTextSha256: _, ...fields } = item.unit;
      const unit = units.get(item.unit.id) ?? { ...fields, occurrenceIds: [] };
      if (units.has(item.unit.id) && !same({ ...unit, occurrenceIds: [] }, { ...fields, occurrenceIds: [] }))
        throw new DomainError(`Citation ledger changes unit ${item.unit.id}.`);
      unit.occurrenceIds.push(item.id);
      units.set(unit.id, unit);
      occurrences[item.id] = {
        id: item.id, unitId: unit.id, start: item.start, end: item.end, text: item.text,
        ...ledgerSpans(item, authority.citation),
        kind: item.displayedForm === "supra" || item.displayedForm === "ibid" ? "reference" : authority.kind,
        citation: authority.citation, authorityId: item.authorityKey,
        reference: item.displayedForm === "full" ? null : { kind: item.displayedForm, targetAuthorityId: item.authorityKey },
        referenceKind: item.displayedForm === "full" ? undefined : item.displayedForm,
        pinpoints: [...item.pinpoints], evidenceIds: [...item.evidenceIds],
        sourceTextSha256: item.unit.sourceTextSha256, localOrdinal: item.localOrdinal, reviewed: true,
      };
    }
    const retained = new Set([draft.import.bindingRole, ...authoritiesBookPdfs(draft).map(({ bindingRole }) => bindingRole)]);
    draft.bindings = Object.fromEntries(Object.entries(draft.bindings).filter(([role]) => retained.has(role)));
    draft.units = [...units.values()].sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id));
    draft.occurrences = occurrences;
    draft.authorities = authorities;
    draft.authorityOrder = ledger.seeds.map(({ key }) => key);
  }

  function replaceOccurrences(draft, ids, replacements, allowExpansion = false) {
    const first = requireRecord(draft.occurrences, ids[0], "occurrence");
    const unit = draft.units.find(({ id }) => id === first.unitId);
    if (!unit || ids.some((id) => draft.occurrences[id]?.unitId !== unit.id)) {
      throw new DomainError("Occurrence edit must remain in one review unit.");
    }
    const positions = ids.map((id) => unit.occurrenceIds.indexOf(id));
    if (positions.some((position) => position < 0) ||
        positions.some((position, index) => index && position !== positions[0] + index)) {
      throw new DomainError("Occurrence edit requires adjacent review items.");
    }
    const min = Math.min(...ids.map((id) => draft.occurrences[id].start));
    const max = Math.max(...ids.map((id) => draft.occurrences[id].end));
    if (replacements.some((item) => item.unitId !== unit.id || !allowExpansion && (item.start < min || item.end > max))) {
      throw new DomainError("Replacement occurrences must stay inside the original span.");
    }
    for (const id of ids) delete draft.occurrences[id];
    for (const item of replacements) draft.occurrences[item.id] = structuredClone(item);
    unit.occurrenceIds.splice(positions[0], ids.length, ...replacements.map(({ id }) => id));
  }

  function resolveAuthority(draft, action) {
    requireRecord(draft.authorities, action.authorityId, "authority");
    if (!action.citation.trim()) throw new DomainError("Authority citation is required.");
    const aliases = draft.authorityOrder.map((id) => draft.authorities[id]).filter((authority) =>
      authority.id === action.authorityId || authority.sourceIdentity?.provider ===
        action.source.provider && authority.sourceIdentity.stableSourceId === action.source.stableSourceId);
    const survivor = aliases[0], aliasIds = new Set(aliases.map(({ id }) => id));
    const attached = aliases.flatMap(({ source }) => attachedAuthoritySources(source));
    const bilingual = attached.find(({ language }) => language === "bilingual");
    const preserved = bilingual ? [bilingual] : ["en", "fr"].flatMap((language) =>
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
    survivor.source = preserved.length ? { kind: "attached", sources: structuredClone(preserved) } : { kind: "resolved" };
    if (aliases.some((authority) => !authority.scanOnly)) delete survivor.scanOnly;
    if (aliases.some((authority) => authority.userAdded)) survivor.userAdded = true;
    for (const id of aliasIds) if (id !== survivor.id) delete draft.authorities[id];
    draft.authorityOrder = draft.authorityOrder.filter((id) => id === survivor.id || !aliasIds.has(id));
    const units = new Map(draft.units.map((unit) => [unit.id, unit]));
    for (const occurrence of Object.values(draft.occurrences)) {
      if (occurrence.authorityId && aliasIds.has(occurrence.authorityId)) occurrence.authorityId = survivor.id;
      if (occurrence.reference && aliasIds.has(occurrence.reference.targetAuthorityId))
        occurrence.reference.targetAuthorityId = survivor.id;
      if (action.name && occurrence.kind === "case" && occurrence.authorityId === survivor.id) {
        const unit = units.get(occurrence.unitId);
        const local = unit?.text.slice(occurrence.start, occurrence.authoritySpan.end) ?? "";
        const span = resolvedNameSpan(local, action.name);
        const start = occurrence.start + (span?.start ?? 0);
        if (unit && span && start < occurrence.authoritySpan.start) {
          occurrence.authoritySpan = { start, end: occurrence.authoritySpan.end, text: unit.text.slice(start, occurrence.authoritySpan.end) };
          occurrence.start = Math.min(occurrence.start, start);
          occurrence.text = unit.text.slice(occurrence.start, occurrence.end);
        }
      }
    }
    for (const role of roles) removeUnusedBinding(draft, role);
  }

  function refresh(draft, review) {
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
    const fresh = {
      ...draft, ...structuredClone(review), cover: structuredClone(cover),
      discrepancyDecisions: { ...draft.discrepancyDecisions }, dismissedOccurrences: {},
    };
    const restored = (item) => Object.values(draft.occurrences).some(
      (kept) => kept.unitId === item.unitId && kept.sourceTextSha256 === item.sourceTextSha256 &&
        kept.start < item.end && item.start < kept.end);
    for (const item of Object.values(fresh.occurrences)) {
      const decision = ignoredOccurrenceKey(item);
      if (draft.discrepancyDecisions[decision] !== "ignore") continue;
      if (restored(item)) delete fresh.discrepancyDecisions[decision];
      else { dismiss(fresh, item); replaceOccurrences(fresh, [item.id], []); }
    }
    for (const { bindingRole } of authoritiesBookPdfs(draft)) {
      if (draft.bindings[bindingRole]) fresh.bindings[bindingRole] = structuredClone(draft.bindings[bindingRole]);
    }
    for (const id of draft.authorityOrder) {
      const old = draft.authorities[id];
      if (old.userAdded && !Object.values(fresh.authorities).some(({ key }) => key === old.key)) {
        fresh.authorities[id] = structuredClone(old);
        fresh.authorityOrder.push(id);
      }
    }
    const byKey = (items) => {
      const map = new Map();
      for (const item of items) {
        const held = map.get(item.key);
        if (!held || !resolvedAuthority(held) && resolvedAuthority(item)) map.set(item.key, item);
      }
      return map;
    };
    const oldByKey = byKey(Object.values(draft.authorities)), freshByKey = byKey(Object.values(fresh.authorities));
    const remap = new Map();
    for (const authority of Object.values(fresh.authorities)) {
      const old = oldByKey.get(authority.key);
      if (!old) continue;
      remap.set(old.id, authority.id);
      authority.displayName = old.displayName;
      authority.excluded = old.excluded;
      if (old.annotations) authority.annotations = structuredClone(old.annotations);
      if (old.highlightExclusions?.length) authority.highlightExclusions = structuredClone(old.highlightExclusions);
      if (old.userAdded) authority.userAdded = true;
      if (!old.scanOnly) delete authority.scanOnly;
      const changedIdentity = Boolean(authority.sourceIdentity) && !same(authority.sourceIdentity, old.sourceIdentity);
      if (!changedIdentity) {
        if (old.sourceVerificationUrl) authority.sourceVerificationUrl = old.sourceVerificationUrl;
        if (old.sourceDownloadFailure) authority.sourceDownloadFailure = old.sourceDownloadFailure;
        authority.evidenceIds = uniqueSorted([...old.evidenceIds, ...authority.evidenceIds]);
        authority.locators = uniqueLocators([...old.locators, ...authority.locators]);
        if (old.source.kind !== "unresolved") {
          authority.name ??= old.name;
          authority.citation = old.citation;
          authority.source = structuredClone(old.source);
          authority.sourceIdentity = structuredClone(old.sourceIdentity);
        }
        attachedAuthoritySources(old.source).forEach(({ bindingRole }) => {
          if (draft.bindings[bindingRole]) fresh.bindings[bindingRole] = structuredClone(draft.bindings[bindingRole]);
        });
      }
    }
    fresh.authorityOrder = [...draft.authorityOrder
      .map((id) => freshByKey.get(draft.authorities[id]?.key ?? "")?.id)
      .filter(Boolean),
      ...review.authorityOrder.filter((id) =>
        !draft.authorityOrder.some((oldId) => draft.authorities[oldId]?.key === fresh.authorities[id]?.key)),
    ];
    const carriedUnits = new Set(), oldUnits = groupUnits(draft);
    for (const [key, units] of groupUnits(fresh)) {
      const oldMatches = oldUnits.get(key);
      if (units.length !== 1 || oldMatches?.length !== 1) continue;
      const unit = units[0], oldUnit = oldMatches[0];
      const replacements = oldUnit.occurrenceIds.map((id) => {
        const item = structuredClone(draft.occurrences[id]);
        const authorityId = item.authorityId ? remap.get(item.authorityId) ?? null : null;
        const targetAuthorityId = item.reference ? remap.get(item.reference.targetAuthorityId) ?? null : null;
        return item.authorityId && !authorityId || item.reference && !targetAuthorityId
          ? null : { ...item, unitId: unit.id, authorityId,
            reference: item.reference && targetAuthorityId ? { ...item.reference, targetAuthorityId } : null };
      });
      const currentIds = new Set(unit.occurrenceIds);
      if (replacements.some((item) => !item || fresh.occurrences[item.id] && !currentIds.has(item.id))) continue;
      for (const id of unit.occurrenceIds) delete fresh.occurrences[id];
      unit.occurrenceIds = replacements.map((item) => item.id);
      for (const item of replacements) fresh.occurrences[item.id] = item;
      carriedUnits.add(unit.id);
    }
    const oldGroups = groupOccurrences(Object.values(draft.occurrences)), newGroups = groupOccurrences(Object.values(fresh.occurrences));
    for (const [key, items] of newGroups) {
      if (carriedUnits.has(items[0].unitId)) continue;
      const oldItems = oldGroups.get(key);
      if (items.length !== 1 || oldItems?.length !== 1) continue;
      const old = oldItems[0], target = old.authorityId ? remap.get(old.authorityId) : undefined;
      if (old.authorityId && !target) continue;
      items[0].reviewed = old.reviewed;
      items[0].authorityId = target ?? null;
      items[0].reference = old.reference && target ? { kind: old.reference.kind, targetAuthorityId: target } : null;
    }
    for (const id of fresh.authorityOrder) {
      if (unusedScanOnlyAuthority(fresh, id) && !resolvedAuthority(fresh.authorities[id])) delete fresh.authorities[id];
    }
    fresh.authorityOrder = fresh.authorityOrder.filter((id) => fresh.authorities[id]);
    const usedBindings = new Set(fresh.import.kind === "document" ? [fresh.import.bindingRole] : []);
    for (const authority of Object.values(fresh.authorities))
      attachedAuthoritySources(authority.source).forEach(({ bindingRole }) => usedBindings.add(bindingRole));
    for (const { bindingRole } of authoritiesBookPdfs(fresh)) usedBindings.add(bindingRole);
    fresh.bindings = Object.fromEntries(Object.entries(fresh.bindings).filter(([role]) => usedBindings.has(role)));
    Object.assign(draft, fresh);
  }

  function applyAuthoritiesAction(draft, action) {
    switch (action.type) {
      case "ingest-ledger": ingestLedger(draft, action.ledger); break;
      case "add-seed":
      case "add-authority": {
        const authority = action.type === "add-seed" ? authorityFromSeed(action.seed) : structuredClone(action.authority);
        if (draft.authorities[authority.id]) throw new DomainError("Authority already exists.");
        draft.authorities[authority.id] = authority;
        draft.authorityOrder.push(authority.id);
        break;
      }
      case "set-stage": draft.stage = action.stage; break;
      case "move-authority": {
        draft.authorityOrder = authorityProcedure(draft).map(({ id }) => id);
        if (!authoritiesProfile(draft.settings.profileId).locked?.settings?.tableOrder)
          draft.settings.tableOrder = "custom";
        const from = draft.authorityOrder.indexOf(action.authorityId);
        if (from < 0 || action.toIndex >= draft.authorityOrder.length) throw new DomainError("Choose an existing authority slot.");
        draft.authorityOrder.splice(from, 1);
        draft.authorityOrder.splice(action.toIndex, 0, action.authorityId);
        break;
      }
      case "remove-authority":
        if (Object.values(draft.occurrences).some(({ authorityId }) => authorityId === action.authorityId))
          throw new DomainError("Relink occurrences before removing their authority.");
        {
          const removed = requireRecord(draft.authorities, action.authorityId, "authority");
          delete draft.authorities[action.authorityId];
          draft.authorityOrder = draft.authorityOrder.filter((id) => id !== action.authorityId);
          attachedAuthoritySources(removed.source).forEach(({ bindingRole }) => removeUnusedBinding(draft, bindingRole));
        }
        break;
      case "exclude-authority": requireRecord(draft.authorities, action.authorityId, "authority").excluded = action.excluded; break;
      case "set-authority-excerpt": requireRecord(draft.authorities, action.authorityId, "authority").excerpt = action.excerpt; break;
      case "set-annotations": {
        const seen = new Set();
        for (const entry of action.entries) {
          const authority = requireRecord(draft.authorities, entry.authorityId, "authority");
          const source = attachedAuthoritySources(authority.source).find(item => item.bindingRole === entry.bindingRole);
          const key = `${entry.authorityId}\0${entry.bindingRole}`;
          if (!source || seen.has(key)) throw new DomainError("Annotation source is no longer attached.");
          seen.add(key);
          if (entry.annotations.sourceSha256 !== source.sourceSha256)
            throw new DomainError("This PDF changed. Reopen it before saving highlights.");
          authority.annotations = { ...authority.annotations, [source.bindingRole]: entry.annotations };
        }
        break;
      }
      case "set-highlight-exclusion": {
        const authority = requireRecord(draft.authorities, action.authorityId, "authority");
        const { kind, label } = action.locator, key = `${kind}\0${label}`;
        const filtered = (authority.highlightExclusions ?? []).filter((item) => `${item.kind}\0${item.label}` !== key);
        if (action.excluded) filtered.push({ kind, label });
        if (filtered.length) authority.highlightExclusions = filtered
          .sort((left, right) => left.kind.localeCompare(right.kind) || left.label.localeCompare(right.label));
        else delete authority.highlightExclusions;
        break;
      }
      case "edit-authority": {
        const authority = requireRecord(draft.authorities, action.authorityId, "authority");
        if (draft.import.kind !== "manual" && !authority.userAdded) throw new DomainError("Only a manual authority can be edited directly.");
        const citation = action.citation.trim();
        if (citation !== authority.citation) {
          delete authority.sourceVerificationUrl; delete authority.sourceDownloadFailure; delete authority.sourceLookupFailure;
        }
        if (authority.source.kind === "pending-canlii" && citation !== authority.citation)
          replaceSource(draft, authority, unattached(authority));
        authority.kind = action.kind;
        authority.citation = citation;
        authority.name = action.name?.trim() || null;
        authority.displayName = null;
        break;
      }
      case "use-named-case":
      case "keep-cited-case": {
        const authority = requireRecord(draft.authorities, action.authorityId, "authority"), cited = authority.citedCase;
        if (!cited) throw new DomainError("This authority's citation names no other case.");
        if (action.type === "use-named-case") {
          const named = cited.named;
          if (!named) throw new DomainError("No case was found for the name the brief gives.");
          authority.citation = named.citation;
          authority.sourceIdentity = null;
          if (authority.source.kind !== "attached") replaceSource(draft, authority, { kind: "unresolved" });
          delete authority.sourceVerificationUrl; delete authority.sourceDownloadFailure;
        } else authority.name = cited.name;
        delete authority.sourceLookupFailure; delete authority.citedCase;
        break;
      }
      case "rename-authority":
        requireRecord(draft.authorities, action.authorityId, "authority").displayName = action.displayName?.trim() || null; break;
      case "set-authority-tab-label":
        setOptional(requireRecord(draft.authorities, action.authorityId, "authority"), "tabLabel", action.label?.trim()); break;
      case "set-authority-link": {
        const authority = requireRecord(draft.authorities, action.authorityId, "authority"), url = action.url?.trim() || null;
        if (url !== null && !isObservedSourceUrl(url)) throw new DomainError("A source link must be a web address.");
        setOptional(authority, "sourceUrl", url);
        break;
      }
      case "add-occurrence": {
        const item = structuredClone(action.occurrence), unit = draft.units.find(({ id }) => id === item.unitId);
        if (!unit) throw new DomainError(`Unknown unit: ${item.unitId}`);
        if (draft.occurrences[item.id]) throw new DomainError("This citation is already on the review list.");
        if (item.start < 0 || item.end <= item.start || item.end > unit.text.length ||
            unit.occurrenceIds.some((id) => draft.occurrences[id] &&
              item.start < draft.occurrences[id].end && draft.occurrences[id].start < item.end))
          throw new DomainError("A new citation must cover free text inside its review unit.");
        insertOccurrence(draft, unit, item);
        break;
      }
      case "split-occurrence": replaceOccurrences(draft, [action.occurrenceId], action.replacements); break;
      case "merge-occurrences": {
        const items = action.occurrenceIds.map((id) => requireRecord(draft.occurrences, id, "occurrence"));
        if (action.replacement.start !== items[0].start || action.replacement.end !== items[1].end)
          throw new DomainError("Merged occurrence must cover both original spans.");
        replaceOccurrences(draft, action.occurrenceIds, [action.replacement]); break;
      }
      case "replace-occurrences": {
        const unit = draft.units.find(({ id }) =>
          id === requireRecord(draft.occurrences, action.occurrenceIds[0] ?? "", "occurrence").unitId);
        const ids = [...new Set(action.occurrenceIds)].sort((left, right) =>
          unit.occurrenceIds.indexOf(left) - unit.occurrenceIds.indexOf(right));
        replaceOccurrences(draft, ids, [...action.replacements].sort((left, right) => left.start - right.start), true);
        break;
      }
      case "remove-occurrence": {
        const occurrence = requireRecord(draft.occurrences, action.occurrenceId, "occurrence");
        draft.discrepancyDecisions[ignoredOccurrenceKey(occurrence)] = "ignore";
        dismiss(draft, occurrence);
        replaceOccurrences(draft, [action.occurrenceId], []);
        break;
      }
      case "restore-occurrence": {
        const saved = draft.dismissedOccurrences?.[action.occurrenceId];
        if (!saved) throw new DomainError("This citation cannot be restored.");
        const item = structuredClone(saved.occurrence), unit = draft.units.find(({ id }) => id === item.unitId);
        if (!unit || unit.occurrenceIds.some((id) => draft.occurrences[id] &&
            draft.occurrences[id].sourceTextSha256 !== item.sourceTextSha256) ||
            unit.text.slice(item.start, item.end) !== item.text ||
            unit.occurrenceIds.some((id) => draft.occurrences[id] &&
              item.start < draft.occurrences[id].end && draft.occurrences[id].start < item.end))
          throw new DomainError("The text around this citation has changed. Mark it again.");
        if (saved.authority && !draft.authorities[saved.authority.id]) {
          draft.authorities[saved.authority.id] = structuredClone(saved.authority);
          draft.authorityOrder.push(saved.authority.id);
        }
        if (item.authorityId && !draft.authorities[item.authorityId]) item.authorityId = null;
        insertOccurrence(draft, unit, item);
        delete draft.discrepancyDecisions[ignoredOccurrenceKey(item)];
        delete draft.dismissedOccurrences[item.id];
        break;
      }
      case "relink-occurrence": {
        const occurrence = requireRecord(draft.occurrences, action.occurrenceId, "occurrence");
        if (action.authorityId) requireRecord(draft.authorities, action.authorityId, "authority");
        occurrence.authorityId = action.authorityId;
        if (occurrence.reference) occurrence.reference = action.authorityId
          ? { kind: occurrence.reference.kind, targetAuthorityId: action.authorityId } : null;
        occurrence.reviewed = true;
        break;
      }
      case "set-reviewed": requireRecord(draft.occurrences, action.occurrenceId, "occurrence").reviewed = action.reviewed; break;
      case "set-occurrence-links": {
        const targets = action.links.map(({ occurrenceId, url }) => {
          if (url !== null && !isObservedSourceUrl(url)) throw new DomainError("A citation link must be a web address.");
          return { occurrence: requireRecord(draft.occurrences, occurrenceId, "occurrence"), url };
        });
        for (const { occurrence, url } of targets) setOptional(occurrence, "link", url);
        break;
      }
      case "set-reference": {
        const occurrence = requireRecord(draft.occurrences, action.occurrenceId, "occurrence");
        if (action.reference && occurrence.referenceKind && action.reference.kind !== occurrence.referenceKind)
          throw new DomainError("Reference kind does not match the parsed citation.");
        if (action.reference) requireRecord(draft.authorities, action.reference.targetAuthorityId, "authority");
        occurrence.reference = structuredClone(action.reference);
        if (action.reference) occurrence.referenceKind = action.reference.kind;
        occurrence.authorityId = action.reference?.targetAuthorityId ?? null;
        occurrence.kind = "reference";
        occurrence.reviewed = true;
        break;
      }
      case "resolve-authority": resolveAuthority(draft, action); break;
      case "attach-source": {
        if (!action.bindingRole) throw new DomainError("Attachment binding role is required.");
        const authority = requireRecord(draft.authorities, action.authorityId, "authority");
        if ((action.origin ?? "manual") === "manual") {
          delete authority.sourceVerificationUrl; delete authority.sourceDownloadFailure;
        }
        delete authority.sourceLookupFailure;
        attachAuthoritySource(draft, authority, {
          bindingRole: action.bindingRole, filename: action.filename,
          sourceSha256: action.sourceSha256, sourceUrl: action.sourceUrl,
          origin: action.origin ?? "manual", language: action.language,
          ...(action.pageCount && { pageCount: action.pageCount }),
          ...(action.pageLabels && { pageLabels: action.pageLabels }),
          ...(action.pagesNeedingOcr && { pagesNeedingOcr: action.pagesNeedingOcr }),
        }, action.binding);
        break;
      }
      case "clear-authority-source": {
        const authority = requireRecord(draft.authorities, action.authorityId, "authority");
        replaceSource(draft, authority, unattached(authority));
        break;
      }
      case "set-source-verification": {
        const authority = requireRecord(draft.authorities, action.authorityId, "authority");
        setOptional(authority, "sourceVerificationUrl", action.pageUrl);
        setOptional(authority, "sourceDownloadFailure", action.pageUrl ? action.reason : undefined);
        break;
      }
      case "set-cited-case": setOptional(requireRecord(draft.authorities, action.authorityId, "authority"), "citedCase", action.citedCase); break;
      case "set-source-lookup-failure": setOptional(requireRecord(draft.authorities, action.authorityId, "authority"), "sourceLookupFailure", action.failure); break;
      case "begin-canlii-handoff": {
        const authority = requireRecord(draft.authorities, action.authorityId, "authority");
        replaceSource(draft, authority, { kind: "pending-canlii", authorityKey: authority.key, pageUrl: action.pageUrl });
        break;
      }
      case "set-book-part": {
        const previous = draft.bookParts[action.slot];
        const pdf = { ...structuredClone(action.pdf), bindingRole: action.pdf.bindingRole.trim(), filename: action.pdf.filename.trim() };
        if (pdf.bindingRole !== previous?.bindingRole && Object.hasOwn(draft.bindings, pdf.bindingRole))
          throw new DomainError(`Binding is assigned more than once: ${pdf.bindingRole}`);
        draft.bindings[pdf.bindingRole] = structuredClone(action.binding);
        draft.bookParts[action.slot] = pdf;
        removeUnusedBinding(draft, previous?.bindingRole);
        break;
      }
      case "clear-book-part": {
        const previous = draft.bookParts[action.slot];
        draft.bookParts[action.slot] = null;
        removeUnusedBinding(draft, previous?.bindingRole);
        break;
      }
      case "set-cover": draft.cover = structuredClone(action.cover); break;
      case "set-profile": {
        const profile = authoritiesProfile(action.profileId);
        if (draft.import.kind === "manual" && profile.locked?.outputMode === "table")
          throw new DomainError("That court profile requires a filing document.");
        const next = applyCourtProfile(draft, action.profileId);
        const sourceModeChanged = next.settings.sourceMode !== draft.settings.sourceMode;
        draft.settings = normalizeSettings(structuredClone(next.settings));
        draft.outputMode = next.outputMode;
        draft.insertIntoDocument = next.insertIntoDocument;
        draft.cover = structuredClone(next.cover);
        if (sourceModeChanged) clearAutomaticSources(draft);
        break;
      }
      case "set-settings": {
        const locked = authoritiesProfile(draft.settings.profileId).locked?.settings ?? {};
        if (Object.entries(action.settings).some(([key, value]) => key in locked && locked[key] !== value))
          throw new DomainError("That court profile fixes this output setting.");
        const sourceModeChanged = action.settings.sourceMode !== undefined && action.settings.sourceMode !== draft.settings.sourceMode;
        draft.settings = normalizeSettings({ ...draft.settings, ...action.settings });
        if (sourceModeChanged) clearAutomaticSources(draft);
        break;
      }
      case "set-output-mode": {
        if (draft.import.kind === "manual" && action.outputMode !== "book")
          throw new DomainError("Manual PDF drafts produce a Book of Authorities.");
        const locked = authoritiesProfile(draft.settings.profileId).locked?.outputMode;
        if (locked && action.outputMode !== locked) throw new DomainError("That court profile fixes the output type.");
        draft.outputMode = action.outputMode;
        break;
      }
      case "set-document-output": draft.insertIntoDocument = action.enabled; break;
      case "resolve-discrepancy":
        (draft.discrepancyDecisions ??= {})[action.id] = action.action;
        if (action.correction) (draft.discrepancyCorrections ??= {})[action.id] = structuredClone(action.correction);
        break;
      case "reopen-discrepancy": {
        const corrected = draft.discrepancyCorrections?.[action.id];
        delete draft.discrepancyDecisions[action.id];
        if (draft.discrepancyCorrections) delete draft.discrepancyCorrections[action.id];
        const before = corrected?.authority, authority = before && draft.authorities[before.id];
        if (authority) {
          authority.citation = before.citation;
          authority.name = before.name;
          authority.citedCase = structuredClone(before.citedCase);
          authority.sourceIdentity = null;
          if (authority.source.kind !== "attached") replaceSource(draft, authority, { kind: "unresolved" });
        }
        break;
      }
      case "refresh": refresh(draft, action.review); break;
    }
    if (["clear-authority-source", "add-authority", "remove-authority", "edit-authority", "begin-canlii-handoff"].includes(action.type) && draft.stage !== "citations")
      draft.stage = "sources";
    if (action.type === "refresh") draft.stage = draft.import.kind === "manual" ? "sources" : "citations";
    if (draft.import.kind === "document" && ["add-occurrence", "split-occurrence", "merge-occurrences", "replace-occurrences",
      "remove-occurrence", "restore-occurrence", "relink-occurrence", "set-reference"].includes(action.type))
      draft.stage = "citations";
  }

  function prepareDraft(draft, cloned, action) {
    const copyMap = (key) => { if (!cloned.has(key)) { cloned.add(key); draft[key] = draft[key] ? { ...draft[key] } : {}; } };
    const copyArr = (key) => { if (!cloned.has(key)) { cloned.add(key); draft[key] = draft[key] ? [...draft[key]] : []; } };
    const cowAuth = (id) => {
      copyMap("authorities");
      if (!id || !draft.authorities[id] || cloned.has(`a:${id}`)) return;
      cloned.add(`a:${id}`);
      const a = { ...draft.authorities[id] };
      if (a.source?.kind === "attached") a.source = { kind: "attached", sources: a.source.sources.map((s) => ({ ...s })) };
      draft.authorities[id] = a;
    };
    const cowOcc = (id) => {
      copyMap("occurrences");
      if (!id || !draft.occurrences[id] || cloned.has(`o:${id}`)) return;
      cloned.add(`o:${id}`);
      draft.occurrences[id] = { ...draft.occurrences[id] };
    };
    const cowUnit = (unitId) => {
      copyArr("units");
      const i = draft.units.findIndex((u) => u.id === unitId);
      if (i < 0 || cloned.has(`u:${unitId}`)) return;
      cloned.add(`u:${unitId}`);
      draft.units[i] = { ...draft.units[i], occurrenceIds: [...draft.units[i].occurrenceIds] };
    };
    switch (action.type) {
      case "set-stage": case "set-output-mode": case "set-document-output": case "set-cover": break;
      case "set-profile": case "set-settings": {
        const nextMode = action.type === "set-settings" ? action.settings.sourceMode : undefined;
        if (action.type === "set-profile" || nextMode !== undefined && nextMode !== draft.settings.sourceMode) {
          copyMap("bindings");
          for (const id of Object.keys(draft.authorities)) cowAuth(id);
        }
        break;
      }
      case "add-seed": case "add-authority": copyMap("authorities"); copyArr("authorityOrder"); break;
      case "move-authority": copyArr("authorityOrder"); if (!cloned.has("settings")) { cloned.add("settings"); draft.settings = { ...draft.settings }; } break;
      case "remove-authority": cowAuth(action.authorityId); copyArr("authorityOrder"); copyMap("bindings"); break;
      case "exclude-authority": case "set-authority-excerpt": case "set-highlight-exclusion":
      case "edit-authority": case "use-named-case": case "keep-cited-case":
      case "rename-authority": case "set-authority-tab-label": case "set-authority-link":
      case "clear-authority-source": case "set-source-verification": case "set-cited-case":
      case "set-source-lookup-failure": case "begin-canlii-handoff": case "attach-source":
        cowAuth(action.authorityId);
        if (["edit-authority", "use-named-case", "clear-authority-source", "begin-canlii-handoff", "attach-source"].includes(action.type)) copyMap("bindings");
        break;
      case "set-annotations": for (const e of action.entries) cowAuth(e.authorityId); break;
      case "resolve-authority": {
        copyMap("bindings"); copyArr("authorityOrder");
        const aliases = draft.authorityOrder.map((id) => draft.authorities[id]).filter((a) =>
          a && (a.id === action.authorityId || a.sourceIdentity?.provider === action.source.provider && a.sourceIdentity.stableSourceId === action.source.stableSourceId));
        const aliasSet = new Set(aliases.map((a) => a.id));
        for (const a of aliases) cowAuth(a.id);
        for (const [oid, occ] of Object.entries(draft.occurrences)) {
          if (occ.authorityId && aliasSet.has(occ.authorityId) || occ.reference && aliasSet.has(occ.reference.targetAuthorityId)) cowOcc(oid);
        }
        break;
      }
      case "relink-occurrence": case "set-reviewed": case "set-reference": cowOcc(action.occurrenceId); break;
      case "set-occurrence-links": for (const l of action.links) cowOcc(l.occurrenceId); break;
      case "add-occurrence": copyMap("occurrences"); cowUnit(action.occurrence.unitId); break;
      case "split-occurrence": { copyMap("occurrences"); const occ = draft.occurrences[action.occurrenceId]; if (occ) cowUnit(occ.unitId); break; }
      case "merge-occurrences": case "replace-occurrences": {
        copyMap("occurrences");
        const occ = draft.occurrences[action.occurrenceIds[0]]; if (occ) cowUnit(occ.unitId);
        break;
      }
      case "remove-occurrence": {
        copyMap("occurrences"); copyMap("discrepancyDecisions"); copyMap("dismissedOccurrences");
        const occ = draft.occurrences[action.occurrenceId]; if (occ) cowUnit(occ.unitId);
        break;
      }
      case "restore-occurrence": {
        copyMap("occurrences"); copyMap("discrepancyDecisions"); copyMap("dismissedOccurrences");
        copyMap("authorities"); copyArr("authorityOrder");
        const saved = draft.dismissedOccurrences?.[action.occurrenceId];
        if (saved?.occurrence) cowUnit(saved.occurrence.unitId);
        break;
      }
      case "set-book-part": case "clear-book-part": copyMap("bookParts"); copyMap("bindings"); break;
      case "resolve-discrepancy": copyMap("discrepancyDecisions"); copyMap("discrepancyCorrections"); break;
      case "reopen-discrepancy": {
        copyMap("discrepancyDecisions"); copyMap("discrepancyCorrections"); copyMap("bindings");
        const before = draft.discrepancyCorrections?.[action.id]?.authority;
        if (before?.id) cowAuth(before.id);
        break;
      }
      case "ingest-ledger": copyMap("bindings"); break;
      case "refresh": break;
    }
  }

  function editAuthoritiesDraft(current) {
    const draft = { ...current }, applied = [], cloned = new Set();
    let needsFullValidation = false;
    return {
      draft,
      apply(action) {
        if (action.type === "ingest-ledger" || action.type === "refresh") needsFullValidation = true;
        prepareDraft(draft, cloned, action);
        applyAuthoritiesAction(draft, action);
        applied.push(action);
      },
      result() {
        if (needsFullValidation) {
          const errors = validateDraft(draft);
          if (errors.length) throw new DomainError(errors[0]);
        }
        return draft;
      },
      taken: () => applied.splice(0),
    };
  }

  function reduceAuthoritiesDraft(current, action) {
    const editor = editAuthoritiesDraft(current);
    editor.apply(action);
    return editor.result();
  }

  function applyAuthoritiesInitialSettings(draft, settings) {
    if (!settings) return draft;
    let changed = settings.profileId ? reduceAuthoritiesDraft(draft, { type: "set-profile", profileId: settings.profileId }) : draft;
    const { profileId: _profile, outputMode, insertIntoDocument, ...raw } = settings;
    const build = Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined));
    if (Object.keys(build).length) changed = reduceAuthoritiesDraft(changed, { type: "set-settings", settings: build });
    if (outputMode) changed = reduceAuthoritiesDraft(changed, { type: "set-output-mode", outputMode });
    if (insertIntoDocument !== undefined) changed = reduceAuthoritiesDraft(changed, { type: "set-document-output", enabled: insertIntoDocument });
    return changed;
  }

  function applyGatheredActions(draft, actions) {
    if (!actions.length) return draft;
    const editor = editAuthoritiesDraft(draft);
    for (const action of actions) editor.apply(action);
    const applied = editor.result();
    return applied.stage === draft.stage ? applied : { ...applied, stage: draft.stage };
  }

  function reviewItem(draft, occurrenceId) {
    const occurrence = draft.occurrences[occurrenceId];
    const unit = occurrence && draft.units.find(({ id }) => id === occurrence.unitId);
    if (!occurrence || !unit) throw new DomainError("Citation review item not found");
    return { occurrence, unit };
  }

  function placePinpoints(draft, current, unit, pinpoints, manual = true) {
    const ordered = [...pinpoints].sort((left, right) => left.start - right.start);
    if (ordered.some((pin, index) => index && pin.start < ordered[index - 1].end))
      throw new DomainError("Pinpoints cannot overlap");
    if (ordered.some((pin) => intersects(pin.start, pin.end, current.authoritySpan)))
      throw new DomainError("Select the pinpoint without the authority");
    const span = ordered.length ? { start: ordered[0].start, end: ordered.at(-1).end } : null;
    const { pinpointPhrase, pinpointManual: _manual, ...rest } = current;
    const occurrence = { ...rest, pinpoints: ordered, ...manual && { pinpointManual: true }, reviewed: true,
      pinpointSpan: span && { ...span, text: unit.text.slice(span.start, span.end) },
      ...(span && pinpointPhrase && pinpointPhrase.start <= span.start && pinpointPhrase.end >= span.end && { pinpointPhrase }) };
    return reduceAuthoritiesDraft(draft, { type: "replace-occurrences", occurrenceIds: [current.id], replacements: [occurrence] });
  }

  function clearPinpoint(draft, occurrenceId) {
    const { occurrence: current, unit } = reviewItem(draft, occurrenceId);
    if (!current.pinpointSpan && !current.pinpoints.length) throw new DomainError("This citation has no pinpoint");
    return placePinpoints(draft, current, unit, []);
  }

  function removeUnusedDetections(editor, donors, retainedId) {
    for (const id of new Set(donors.flatMap(({ authorityId }) => authorityId ? [authorityId] : []))) {
      if (id !== retainedId && unusedScanOnlyAuthority(editor.draft, id))
        editor.apply({ type: "remove-authority", authorityId: id });
    }
  }

  /** Applies any pure-TS Authorities action, returning null if citation parsing (WASM/native) is needed. */
  function applyPureAuthoritiesAction(draft, action) {
    if (action.type === "add-authority") {
      return "authority" in action && action.authority ? reduceAuthoritiesDraft(draft, action) : null;
    }
    if (action.type === "set-authority-span" || action.type === "set-pinpoint-span" ||
        action.type === "set-citation-range" || action.type === "add-occurrence" ||
        action.type === "split-occurrence" || action.type === "merge-occurrence") {
      return null;
    }
    if (action.type === "set-pinpoints") {
      const { occurrence: current, unit } = reviewItem(draft, action.occurrenceId);
      const pinpoints = [];
      for (const { start, end, kind } of action.pinpoints) {
        if (start < 0 || end > unit.text.length || end <= start)
          throw new DomainError("Select the pinpoint in this citation's paragraph or footnote");
        const known = current.pinpoints.filter(placed).find((pin) => pin.start === start && pin.end === end);
        if (!known) return null;
        pinpoints.push({ ...known, ...(kind && { kind }) });
      }
      if (action.manual !== false && pinpoints.length > Math.max(3, current.pinpoints.length))
        throw new DomainError("A citation takes at most three pinpoints");
      return placePinpoints(draft, current, unit, pinpoints, action.manual ?? true);
    }
    if (action.type === "begin-canlii-handoff") {
      const authority = draft.authorities[action.authorityId];
      const pageUrl = authority && canliiCasePage(authority);
      if (!authority || !pageUrl) throw new DomainError("A canonical CanLII link is not available for this authority", 409);
      return reduceAuthoritiesDraft(draft, { ...action, pageUrl });
    }
    if (action.type === "clear-pinpoint") return clearPinpoint(draft, action.occurrenceId);
    if (action.type === "remove-occurrence") {
      const { occurrence } = reviewItem(draft, action.occurrenceId);
      const editor = editAuthoritiesDraft(draft);
      editor.apply(action);
      removeUnusedDetections(editor, [occurrence], null);
      return editor.result();
    }
    return reduceAuthoritiesDraft(draft, action);
  }

  return {
    authoritiesProfile, createAuthoritiesDraft, editAuthoritiesDraft,
    reduceAuthoritiesDraft, updateAuthoritiesDraft: reduceAuthoritiesDraft,
    applyAuthoritiesInitialSettings, applyGatheredActions, applyPureAuthoritiesAction,
    refresh, authoritySeedFromReceipts, authorityCitationForms, citationForms,
    reviewItem, placePinpoints, clearPinpoint, removeUnusedDetections,
  };
}

const defaults = createDraftStateEngine();
export const {
  authoritiesProfile, createAuthoritiesDraft, editAuthoritiesDraft,
  reduceAuthoritiesDraft, updateAuthoritiesDraft,
  applyAuthoritiesInitialSettings, applyGatheredActions, applyPureAuthoritiesAction,
  refresh, authoritySeedFromReceipts, authorityCitationForms, citationForms,
  reviewItem, placePinpoints, clearPinpoint, removeUnusedDetections,
} = defaults;
