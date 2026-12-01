import { authorityCitationForms, authorityCitationServices, canliiCasePage, canliiCasePdfUrl, caseNameMismatch, citationForms, editAuthoritiesDraft, updateAuthoritiesDraft,
  type AuthoritiesAction, type AuthoritiesDraft, type AuthorityCitedCase, type AuthorityIdentity,
  type AuthorityOccurrence, type AuthoritySourceIdentity, type AuthoritySourceLookupFailure,
  type AuthoritiesDiscrepancyAction } from "./authoritiesDraft";
import { authoritySourceRequirement } from "mike/shared/authorities-sources.mjs";
import { a2ajLegalSourceProvider, A2AJUnavailable, stableA2AJSourceId } from "./legalSources/a2aj";
import { mapBounded } from "./mapBounded";
import { structureNative } from "./structureNative";
import { legalSourceProviders } from "./legalSourceRegistry";
import { buildLegalSourcePinpoint } from "./legalSourceLinks";
import { normalizeWhitespace } from "./text";
import { ApplicationError, reject } from "./applicationError";
import { canonicalJsonSha256 } from "./hash";
import { courtlistenerLegalSourceProvider } from "./legalSources/courtlistener";
import { foreignCaseProviders, foreignCaseSource, justiceLawsProvider, justiceLawsSource } from "./legalSources/foreign";
import { journalLegalSourceProvider } from "./legalSources/journal";
import { unitCitationParts } from "./quoteCitationSplit";
import { FOREIGN_CASE_PROVIDERS, type LegalSourcePassage, type LegalSourceReference } from "./legalSources";
import type { AuthoritiesDiscrepancy as SharedAuthoritiesDiscrepancy, AuthoritiesSourcePassage, AuthoritiesDiscrepancyRequest } from "mike/shared/authorities-contract.d.ts";
import type { BriefCorrection, BriefCorrection as DocxCorrection } from "mike/shared/engine-types/BriefCorrection";

/** Every app's lookups of a draft's authorities: each source found (its text, never a PDF), and a case with no text
 *  handed to CanLII. The book of authorities' fetching and typesetting of PDFs is authoritiesBookSources.ts's. */

/**
 * Providers for citations the A2AJ corpus does not hold: UK neutral citations
 * through the National Archives, US reporter citations through the local
 * CourtListener bulk index, the Constitution Acts and annual statutes of Canada through Justice Laws, UK tribunal case
 * numbers through GOV.UK and US federal dockets through GovInfo. Each claims
 * only what its own citation grammar matches exactly and returns nothing when
 * the match is ambiguous.
 */
const foreignProviders = [
  { id: "tna", claims: foreignCaseProviders.tna, source: foreignCaseSource("tna") },
  { id: "courtlistener", claims: courtlistenerLegalSourceProvider,
    source: courtlistenerLegalSourceProvider.caseSource },
  { id: "justice-laws", claims: justiceLawsProvider, source: justiceLawsSource },
  { id: "govuk-et", claims: foreignCaseProviders["govuk-et"], source: foreignCaseSource("govuk-et") },
  { id: "govinfo", claims: foreignCaseProviders.govinfo, source: foreignCaseSource("govinfo") },
] as const;

const PROVIDER_NAMES: Record<typeof foreignProviders[number]["id"], string> = { tna: "The National Archives",
  courtlistener: "CourtListener", "justice-laws": "Justice Laws", "govuk-et": "GOV.UK", govinfo: "GovInfo" };

/** A provider that could not answer, as the authority's lookup failure: its own, never the run's. */
class ProviderLookupFailure extends Error {
  constructor(readonly failure: AuthoritySourceLookupFailure) { super(failure.detail ?? failure.reason); }
}
const providerFailure = (provider: string, error: unknown): AuthoritySourceLookupFailure => {
  const detail = error instanceof Error ? error.message : String(error);
  const reason = /rate limit|\b429\b/iu.test(detail) ? "rate-limited"
    : error instanceof Error && (error.name === "TimeoutError" || /timed? ?out/iu.test(detail)) ? "timeout"
    : /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|cannot be reached/iu.test(detail) ? "unreachable" : "error";
  return { reason, retryAfter: null, detail, provider };
};
/** A lookup A2AJ did not answer, as its authority records it; a failure of our own is a defect named by its own
 *  message, never A2AJ's error. */
const lookupFailure = (error: unknown): AuthoritySourceLookupFailure => error instanceof A2AJUnavailable &&
  error.reason !== "local-only" ? { reason: error.reason, retryAfter: error.retryAt ? new Date(error.retryAt).toISOString() : null }
  : { reason: "defect", retryAfter: null, detail: error instanceof Error ? error.message : String(error) };

/** Resolves the first citation form a provider matches; never a best guess. Without `foreignCases`,
 *  US and UK decisions are not looked up. A provider that cannot answer leaves the others asked; where none
 *  finds the source, the first failure is the authority's (ProviderLookupFailure), never the run's. */
async function resolveForeignAuthoritySource(citations: readonly string[], signal?: AbortSignal,
  kind: "case" | "legislation" = "case", foreignCases = true) {
  let failure: AuthoritySourceLookupFailure | undefined;
  for (const citation of citations.map((value) => value.trim()).filter(Boolean)) {
    signal?.throwIfAborted();
    const read = structureNative().providerCitationsInText(citation);
    for (const { id, claims, source } of foreignProviders) {
      if (!foreignCases && FOREIGN_CASE_PROVIDERS.has(id)) continue;
      if (!claims.canResolve?.({ text: citation, kind }, read)) continue;
      let found: Awaited<ReturnType<typeof source>>;
      try { found = await source(citation, signal); }
      catch (error) {
        signal?.throwIfAborted();
        failure ??= providerFailure(PROVIDER_NAMES[id], error);
        continue;
      }
      if (!found || (!found.pdfUrl && !found.text.trim())) continue;
      return { ...found, provider: id, name: found.title, stableSourceId: `${id}:${found.id}`,
        sourceSha256: canonicalJsonSha256({ provider: id, id: found.id, text: found.text }) };
    }
  }
  if (failure) throw new ProviderLookupFailure(failure);
  return null;
}

export const authoritySourceServices = {
  resolve: (citation: string, kind: "case" | "legislation", signal?: AbortSignal,
    language?: "en" | "fr") =>
    a2ajLegalSourceProvider.document({ citation,
    docType: kind === "case" ? "cases" : "laws", language, signal, discoverPdf: false }),
  resolveForeign: resolveForeignAuthoritySource,
  /** Decisions of a court (an A2AJ dataset) between two dates whose names hold the words given. */
  findCases: async (words: string, dataset: string | null, from: string, to: string, signal?: AbortSignal) =>
    await a2ajLegalSourceProvider.search!({ text: words, kinds: ["case"], searchType: "name", collection: dataset ?? undefined,
      dateFrom: from, dateTo: to, limit: 20, signal }),
  /** The journal article a commentary citation names, by its citation or quoted title. */
  resolveJournal: async (citation: string, signal?: AbortSignal) =>
    journalLegalSourceProvider.canResolve!({ text: citation, kind: "journal" }, [])
      ? (await journalLegalSourceProvider.resolve!({ text: citation, kind: "journal", signal }, []))[0] ?? null : null,
  ...authorityCitationServices,
  revision: (document: Parameters<ReturnType<typeof structureNative>["documentRevision"]>[0]) =>
    structureNative().documentRevision(document),
};
export type SourceServices = typeof authoritySourceServices;

export const sourceIdentityLanguage = (authority: AuthorityIdentity) =>
  authority.sourceIdentity?.stableSourceId.match(/^a2aj:(en|fr):/u)?.[1] as
    "en" | "fr" | undefined;

/** Whether names written for a case can name the case another name names: the engine's reading. */
const caseNamesAgree = (written: string[], other: string) => structureNative().caseNamesAgree(written, other);

/** The case A2AJ holds at a decision's citation, when it shares no party's name with the names the brief
 *  gives the decision, and the one case those names find near it in the same court, when exactly one
 *  does (2021 SCC 4 is R v Murtaza; the brief's Parranto is 2021 SCC 46). Null when the names agree.
 *  A short form alone ("Main Decision") names no party: it can agree with the case, never set it apart. */
async function citedCaseMismatch(authority: AuthorityIdentity, source: { citation: string; name: string | null;
  date: string | null; dataset: string | null; searchText: () => string }, sources: SourceServices, signal?: AbortSignal,
  mode: "resolve" | "warn" = "resolve"): Promise<AuthorityCitedCase | null> {
  const mismatch = caseNameMismatch(authority, source);
  if (!mismatch || mode === "warn") return mismatch;
  const styled = [authority.name, authority.mentionedAs].filter((name): name is string => !!name?.trim());
  const written = [...styled, ...authority.shortNames ?? []];
  const year = Number((source.date ?? "").slice(0, 4)), words = caseNamesAgree(styled, mismatch.name).written;
  // A search that fails is no search that found nothing: the error goes to the caller, which records
  // the lookup as unanswered, to be asked again. Working locally only, a store that cannot be searched
  // finds nothing.
  const hits = Number.isInteger(year) && year > 0
    ? await sources.findCases(words.join(" "), source.dataset, `${year - 1}-01-01`, `${year + 1}-12-31`, signal)
      .catch((error) => { if (error instanceof A2AJUnavailable && error.reason === "local-only") return []; throw error; }) : [];
  // A case whose parties are named by exactly the brief's words is the one meant ("R. v. Shah" over
  // "Barta v. Shah"); else the one case that shares any of them.
  const agreeing = [...new Map((hits ?? []).flatMap((hit) => {
    const agreement = hit.citation && hit.title && hit.citation !== source.citation ? caseNamesAgree(written, hit.title) : null;
    return agreement?.agrees ? [[hit.citation!, { citation: hit.citation!, name: hit.title!,
      exact: agreement.other.length === words.length && words.every((word) => agreement.other.includes(word)) }] as const] : [];
  })).values()];
  const exact = agreeing.filter(({ exact }) => exact), pool = exact.length ? exact : agreeing;
  return { ...mismatch,
    named: pool.length === 1 ? { citation: pool[0].citation, name: pool[0].name } : null };
}

/** Text of an authority held in A2AJ (case to tell its PDF apart; statute for missing provisions); "" otherwise. */
export async function authorityReferenceText(draft: AuthoritiesDraft, authority: AuthorityIdentity,
  sources: SourceServices = authoritySourceServices, signal?: AbortSignal, kind: "case" | "legislation" = "case") {
  if (kind === "case" && authority.sourceIdentity?.provider !== "a2aj") return "";
  for (const citation of authorityCitationForms(draft, authority.id)) try {
    const found = await sources.resolve(citation, kind, signal, sourceIdentityLanguage(authority));
    const text = found?.searchText() ?? "";
    if (text.trim() || (kind === "case" && found)) return text;
  } catch { signal?.throwIfAborted(); }
  return "";
}

/** A source a lookup found, as the draft's later steps read it. */
export type ResolvedSource = Pick<NonNullable<Awaited<ReturnType<SourceServices["resolve"]>>>,
  "citation" | "alternateCitation" | "name" | "date" | "url" | "publisherUrl" | "dataset" | "language" |
  "searchText" | "verifiedPdf"> & { provider?: string; identity?: string; canliiUrl?: string | null };

/** The authorities `wanted` of a draft looked up, each found or not: a decision or statute in A2AJ (a different case than
 *  cited flagged, `citedCases`), one A2AJ does not hold by its own provider, and an article in the journals database.
 *  A lookup a provider did not answer is recorded on its authority, to be asked again. */
export async function lookUpAuthorities(initial: AuthoritiesDraft, sources: SourceServices, signal: AbortSignal | undefined,
  onlyAuthorityId: string | undefined, progress: ((message: string) => void) | undefined, citedCases: "resolve" | "warn",
  wanted: (draft: AuthoritiesDraft, authority: AuthorityIdentity, id: string) => boolean,
  report?: (actions: AuthoritiesAction[]) => void) {
  // Retrying an unanswered lookup retries every unanswered lookup: one request, not one per row.
  const retrying = !onlyAuthorityId ? null : new Set(initial.authorities[onlyAuthorityId].sourceLookupFailure
    ? initial.authorityOrder.filter((id) => initial.authorities[id]?.sourceLookupFailure) : [onlyAuthorityId]);
  // Resolution applies one or two actions per authority: one working copy, validated on return.
  const editor = editAuthoritiesDraft(initial), draft = editor.draft;
  // Each authority's citation forms as the draft came, read once for its lookups and its source's identity.
  const formsIn = citationForms(initial), forms = new Map<string, string[]>();
  const formsOf = (id: string) => forms.get(id) ?? forms.set(id, formsIn(id)).get(id)!;
  // An authority takes the source found for it. Where a different case is only warned of, the source it cites is kept,
  // and the authority the source resolves to says which case its citation names, as the brief wrote its name.
  const resolveWarned = (id: string, citation: string, name: string | null, mismatch: AuthorityCitedCase | null,
    source: AuthoritySourceIdentity) => {
    const prior = citedCases === "warn" ? Object.values(draft.authorities).find((authority) => authority.id !== id &&
      authority.sourceIdentity?.stableSourceId === source.stableSourceId && authority.citedCase) : undefined;
    const warning = mismatch ?? prior?.citedCase, warned = mismatch ? draft.authorities[id] : prior;
    const writtenName = warned?.mentionedAs || warned?.name;
    editor.apply({ type: "resolve-authority", authorityId: id, citation, name: warning ? warned?.name ?? null : name, source });
    if (!warning) return;
    const target = draft.authorityOrder.find((other) => draft.authorities[other].sourceIdentity?.stableSourceId === source.stableSourceId)!;
    if (writtenName) draft.authorities[target].mentionedAs = writtenName;
    editor.apply({ type: "set-cited-case", authorityId: target, citedCase: warning });
  };
  const candidates = draft.authorityOrder.flatMap((id) => {
    if (retrying && !retrying.has(id)) return [];
    const authority = draft.authorities[id];
    const fetchable = !!authority && ["case", "legislation"].includes(authority.kind) &&
      (authority.source.kind !== "attached" || authority.sourceIdentity?.provider === "a2aj");
    return fetchable && wanted(draft, authority, id) ? [{ id, authority }] : [];
  });
  // A lookup A2AJ did not answer is recorded on the authority, never taken for a miss; one it
  // asked us to hold off is not asked again before its retry time.
  let looked = 0;
  const lookup = () => candidates.length && progress?.(`Looking up authorities · ${looked} of ${candidates.length}`);
  const setFailure = (authorityId: string, failure: AuthoritySourceLookupFailure | null) =>
    editor.apply({ type: "set-source-lookup-failure", authorityId, failure });
  const mergeCitationForms = (id: string, ...extra: Array<string | null | undefined>) =>
    [...new Set([...formsOf(id), ...extra].filter((value): value is string => !!value?.trim()))].slice(0, 50);
  lookup();
  // Each answer is taken in the candidates' order as soon as it and those before it have come, not when the last lookup
  // ends: a host shown each step (`report`) has each authority's source the moment it is found.
  type Resolved = Awaited<ReturnType<typeof resolveCandidate>>;
  const answers = candidates.map(() => {
    let resolve!: (value: Resolved) => void, reject!: (reason: unknown) => void;
    const promise = new Promise<Resolved>((taken, refused) => { resolve = taken; reject = refused; });
    promise.catch(() => undefined);
    return { promise, resolve, reject };
  });
  const asked = mapBounded(candidates, async (candidate, index) => {
    try {
      const resolved = await resolveCandidate(candidate);
      looked += 1; lookup();
      answers[index].resolve(resolved);
      // A host that saves each step asks this same runtime to apply it: where the runtime has one thread (a page),
      // the next lookup waits a turn so that save is made now, not after the last lookup.
      if (report) await new Promise((turn) => setTimeout(turn, 0));
    } catch (error) {
      for (const answer of answers) answer.reject(error);
      throw error;
    }
  });
  asked.catch(() => undefined);
  async function resolveCandidate({ id, authority }: typeof candidates[number]) {
    signal?.throwIfAborted();
    if (authority.sourceIdentity && authority.sourceIdentity.provider !== "a2aj") return { source: null };
    if ((authority.citationFormat === "database" || authority.citationFormat === "unreported") && formsOf(id).length <= 1)
      return { source: null };
    const held = authority.sourceLookupFailure;
    if (held?.retryAfter && Date.parse(held.retryAfter) > Date.now()) return { failure: held };
    let failure: AuthoritySourceLookupFailure | undefined;
    for (const citation of formsOf(id)) try {
      const source = await sources.resolve(citation,
        authority.kind as "case" | "legislation", signal, sourceIdentityLanguage(authority));
      if (!source) continue;
      const revision = sources.revision(source.native);
      if (authority.sourceIdentity &&
          authority.sourceIdentity.sourceSha256 !== revision) return {
        mismatch: true as const, revision,
      };
      return { source, revision };
    } catch (error) {
      signal?.throwIfAborted();
      failure = lookupFailure(error);
      // Another form of the citation would meet the same outage; ask again on retry instead.
      // An error answer or a defect concerns this form alone, so the next form is still asked.
      if (error instanceof A2AJUnavailable && error.reason !== "error") break;
    }
    return failure ? { failure } : { source: null };
  }
  const resolvedSources = new Map<string, ResolvedSource>(), resolutions: Resolved[] = [];
  let reported = 0;
  for (let index = 0; index < candidates.length; index += 1) {
    signal?.throwIfAborted();
    // What the authorities before this one came to is reported before this one's answer is waited for: a step at
    // most each quarter second, so a host saving each step makes a few saves a second however many authorities
    // answer at once (a long brief's answers kept by the engine all come in the same instant).
    if (report && Date.now() - reported >= 250) {
      const made = editor.taken();
      if (made.length) { report(made); reported = Date.now(); }
    }
    const { id, authority } = candidates[index], resolved = await answers[index].promise;
    resolutions.push(resolved);
    // An earlier resolution can merge this authority into another with the same source.
    if (!draft.authorities[id]) continue;
    if ("mismatch" in resolved) throw new ApplicationError(409,
      `The legal source for ${authority.name ?? authority.citation} changed since this draft was saved. Add the current PDF before trying again.`, {
        authority_id: id, source_issue: "changed", source_provider: "a2aj",
        saved_source_sha256: authority.sourceIdentity?.sourceSha256,
        current_source_sha256: resolved.revision,
      });
    if (resolved.failure || authority.sourceLookupFailure) setFailure(id, resolved.failure ?? null);
    if (!resolved.source) continue;
    const source = resolved.source;
    // A citation that names a different case keeps the brief's name and citation, and no source,
    // until the user decides.
    let mismatch: AuthorityCitedCase | null;
    try { mismatch = await citedCaseMismatch(draft.authorities[id], source, sources, signal, citedCases); }
    catch (error) {
      signal?.throwIfAborted();
      setFailure(id, lookupFailure(error));
      continue;
    }
    if (mismatch || draft.authorities[id].citedCase)
      editor.apply({ type: "set-cited-case", authorityId: id, citedCase: mismatch });
    if (mismatch && citedCases === "resolve") continue;
    resolvedSources.set(stableA2AJSourceId(source), source);
    resolveWarned(id, source.citation, source.name, mismatch, { provider: "a2aj", stableSourceId: stableA2AJSourceId(source),
      citationForms: mergeCitationForms(id, source.citation, source.alternateCitation),
      sourceSha256: resolved.revision, version: source.date, externalUrl: source.url, canliiUrl: source.canliiUrl });
  }
  await asked;
  // Authorities A2AJ does not hold: US reporter and UK neutral citations, and Quebec
  // legislation, resolve through their own providers into the same source pipeline.
  const formsNow = citationForms(draft);
  const foreign = await mapBounded(candidates.flatMap(({ id, authority }, index) =>
    authority.sourceIdentity?.provider !== "a2aj" &&
      !("mismatch" in resolutions[index]) && !resolutions[index].source &&
      ["unresolved", "resolved"].includes(draft.authorities[id]?.source.kind) ? [id] : []), async (id) => {
    signal?.throwIfAborted();
    try {
      return [id, await sources.resolveForeign(formsNow(id), signal,
        draft.authorities[id].kind as "case" | "legislation", draft.settings.foreignCaseLookup !== false)] as const;
    } catch (error) {
      // A provider that could not answer leaves this authority unchecked, marked for a retry; the others go on.
      signal?.throwIfAborted();
      setFailure(id, error instanceof ProviderLookupFailure ? error.failure : lookupFailure(error));
      return [id, null] as const;
    }
  });
  for (const [id, found] of foreign) {
    if (!found || !draft.authorities[id]) continue;
    const mismatch = caseNameMismatch(draft.authorities[id], { ...found, searchText: () => found.text });
    const previous = draft.authorities[id].sourceIdentity;
    if (previous && (previous.stableSourceId !== found.stableSourceId ||
        previous.sourceSha256 !== found.sourceSha256)) throw new ApplicationError(409,
      `The legal source for ${draft.authorities[id].citation} changed. Add the current PDF before trying again.`);
    if (mismatch && citedCases === "resolve") {
      editor.apply({ type: "set-cited-case", authorityId: id, citedCase: mismatch });
      continue;
    }
    resolvedSources.set(found.stableSourceId, { ...found, identity: found.stableSourceId,
      alternateCitation: null, dataset: found.provider, language: "en",
      searchText: () => found.text, verifiedPdf: found.pdfUrl
        ? { url: found.pdfUrl, pdfOnly: true } : null });
    resolveWarned(id, found.citation, "titleIfUnnamed" in found && found.titleIfUnnamed ? draft.authorities[id].name || found.name
      : found.name, mismatch, { provider: found.provider, stableSourceId: found.stableSourceId,
      citationForms: mergeCitationForms(id, found.citation),
      sourceSha256: found.sourceSha256, version: found.date, externalUrl: found.url });
  }
  // Commentary the journals database holds: its article, and the article's link. An article is
  // found by its title, which the whole citation part carries and the authority's citation may not.
  const articles = draft.authorityOrder.flatMap((id) => {
    const authority = draft.authorities[id];
    if (authority?.kind !== "commentary" || authority.sourceIdentity || (retrying && !retrying.has(id))) return [];
    const occurrence = Object.values(draft.occurrences).find((item) => item.authorityId === id);
    return [{ id, occurrence, unit: occurrence && draft.units.find((item) => item.id === occurrence.unitId) }];
  });
  // The parts of the units citing them: a note's as the import split it, a body unit's split here.
  const splits = await unitCitationParts(articles.flatMap(({ unit }) => unit ? [unit] : []), signal);
  let splitAt = 0;
  for (const { id, occurrence, unit } of articles) {
    const authority = draft.authorities[id];
    signal?.throwIfAborted();
    const split = unit ? splits[splitAt++] : undefined;
    const part = split?.parts.find((item) => occurrence!.start >= item.start && occurrence!.start < item.end);
    let article: Awaited<ReturnType<SourceServices["resolveJournal"]>>;
    try { article = await sources.resolveJournal(part?.text ?? authority.citation, signal); }
    catch (error) {
      // The journals database failing leaves this article unchecked, marked for a retry; the others go on.
      signal?.throwIfAborted();
      setFailure(id, providerFailure("The journals database", error));
      continue;
    }
    if (authority.sourceLookupFailure) setFailure(id, null);
    if (!article?.url) continue;
    editor.apply({ type: "resolve-authority", authorityId: id, citation: authority.citation, name: authority.name,
      source: { provider: "journal", stableSourceId: `journal:${article.id}`,
        sourceSha256: canonicalJsonSha256({ provider: "journal", id: article.id }),
        version: article.date ?? null, externalUrl: article.url } });
  }
  return { editor, draft, retrying, resolvedSources };
}

/** A case left without a source goes to CanLII: one without bytes, or, where sources need text, one no provider gave
 *  text for. One CanLII handoff rule for every case left without bytes, whichever provider identified it: the
 *  publisher's own page when it has one, else the page CanLII publishes for the citation. A publisher that did not give
 *  its original says why on its own row instead. `attached`: the authorities given a PDF in this pass. */
export function canliiHandoffs({ editor, draft, retrying, resolvedSources }: Awaited<ReturnType<typeof lookUpAuthorities>>,
  attached: ReadonlySet<string>) {
  const textOnly = !!draft.settings.sourceText;
  for (const id of draft.authorityOrder) {
    if (retrying && !retrying.has(id)) continue;
    const authority = draft.authorities[id];
    if (authority?.kind !== "case" || authority.sourceVerificationUrl || attached.has(id) ||
        authority.source.kind === "attached" || (textOnly && authority.sourceIdentity)) continue;
    const source = resolvedSources.get(authority.sourceIdentity?.stableSourceId ?? "");
    const pageUrl = canliiCasePdfUrl(source?.canliiUrl) ?? canliiCasePage(authority, source?.language);
    if (pageUrl) editor.apply({ type: "begin-canlii-handoff", authorityId: id, pageUrl });
  }
}

/** The draft's authorities looked up, as a host that builds no book needs them: their sources found, a case with no text
 *  handed to CanLII, and no PDF fetched, made or attached (a quotation is checked against the provider's text, or a PDF
 *  the user attaches). */
export async function resolveAuthoritySources(initial: AuthoritiesDraft, sources: SourceServices = authoritySourceServices,
  signal?: AbortSignal, onlyAuthorityId?: string, progress?: (message: string) => void,
  citedCases: "resolve" | "warn" = "resolve", report?: (actions: AuthoritiesAction[]) => void) {
  if (onlyAuthorityId && !initial.authorities[onlyAuthorityId]?.sourceLookupFailure)
    throw new ApplicationError(409, "This authority has nothing to retry.");
  const lookups = await lookUpAuthorities(initial, sources, signal, onlyAuthorityId, progress, citedCases,
    (draft, authority) => !!authoritySourceRequirement(draft, authority, undefined), report);
  // A case no provider gave text for is handed to CanLII, where the user may take its PDF.
  canliiHandoffs(lookups, new Set());
  if (report) { const made = lookups.editor.taken(); if (made.length) report(made); }
  return lookups.editor.result();
}



type AuthoritiesOccurrenceSource = {
  occurrenceId: string;
  cited: AuthoritiesSourcePassage;
  alternatives: AuthoritiesSourcePassage[];
  sourceVersion?: string;
  /** The retrieved passage behind `cited`, so a review can bind a claim to it. */
  citedPassage?: LegalSourcePassage;
};

/** The server alone carries the retrieved passage behind `cited`. */
export type AuthoritiesDiscrepancy = SharedAuthoritiesDiscrepancy<LegalSourcePassage>;


type ReviewDraft = Pick<AuthoritiesDraft, "units" | "occurrences">;

/** The authored pinpoint with its number replaced by the label's ("at para 12" with "par14": "at para 14"). */
export function pinpointText(authored: string, label: string) {
  const value = label.match(/\d+(?:\.\d+)*(?:\([\p{L}\p{N}]+\))*/u)?.[0] ?? label.trim();
  const match = /\d+(?:\.\d+)*(?:\([\p{L}\p{N}]+\))*/u.exec(authored);
  return value && match ? authored.slice(0, match.index) + value + authored.slice(match.index + match[0].length)
    : value || null;
}

/** What a decision on a finding writes into the brief (the engine's discrepancy_correction). */
export const authoritiesDiscrepancyCorrection = (draft: ReviewDraft, { citedPassage: _passage, ...finding }: AuthoritiesDiscrepancy,
  action: AuthoritiesDiscrepancyAction): BriefCorrection | null =>
  structureNative().authoritiesDiscrepancyCorrection(draft.units, draft.occurrences, finding, action);

export function sourceLocator(pinpoint: AuthorityOccurrence["pinpoints"][number]): {
  kind: "paragraph" | "section" | "page"; value: string; endValue?: string;
} | null {
  // The engine read the value when it read the pinpoint: its first locator and the last of a range.
  if ((pinpoint.kind !== "paragraph" && pinpoint.kind !== "section" && pinpoint.kind !== "page") || !pinpoint.first) return null;
  return { kind: pinpoint.kind, value: pinpoint.first, ...(pinpoint.last ? { endValue: pinpoint.last } : {}) };
}

/** Loads only exact, version-matched A2AJ passages; failures suppress optional findings. */
export async function reviewAuthoritiesDiscrepancies(
  draft: AuthoritiesDraft, signal?: AbortSignal,
) {
  // Only a footnote with one source and a quotation in its proposition can yield a
  // finding, so no other occurrence's passage is read.
  const native = structureNative();
  const footnotes = new Set(native.authoritiesDiscrepancyOccurrences(draft.units, draft.occurrences));
  const viewers = new Map<string, ReturnType<ReturnType<typeof structureNative>["legalSourceViewer"]>>();
  const candidates = Object.values(draft.occurrences).flatMap((occurrence) => {
    const authority = occurrence.authorityId ? draft.authorities[occurrence.authorityId] : null;
    const identity = authority?.sourceIdentity, pinpoint = occurrence.pinpoints[0];
    const locator = pinpoint && occurrence.pinpoints.length === 1 ? sourceLocator(pinpoint) : null;
    return footnotes.has(occurrence.id) && identity?.provider === "a2aj" &&
      (authority?.kind === "case" || authority?.kind === "legislation") && locator
      ? [{ occurrence, authority, identity, locator }] : [];
  });
  const supplied = (await mapBounded(candidates, async ({ occurrence, authority, identity,
    locator }): Promise<AuthoritiesOccurrenceSource[]> => {
    signal?.throwIfAborted();
    try {
      const reference = sourceReference(authority, identity);
      const values = await a2ajLegalSourceProvider.readPassage!({ source: reference,
        locator, signal });
      const selections = values.filter(({ role }) => role === "selected"), selected = selections[0];
      if (!selected || selections.some(value => native.documentRevision(value.documentArtifact) !==
          identity.sourceSha256)) return [];
      // Several footnotes quoting one decision share its viewer.
      const mode = locator.kind === "section" ? "section" : "paragraph";
      const viewerKey = `${identity.sourceSha256}\0${mode}`;
      // The whole source: a quotation found anywhere in it says where it is.
      const viewer = viewers.get(viewerKey) ?? native.legalSourceViewer(selected.documentArtifact, mode);
      viewers.set(viewerKey, viewer);
      const alternatives = viewer.slices.flatMap(({ primary, text }) => primary?.node.label != null &&
        primary.node.kind === locator.kind
        ? [{ locator: { kind: primary.node.kind, label: primary.node.label }, text }] : []);
      return [{ occurrenceId: occurrence.id, sourceVersion: identity.sourceSha256,
        citedPassage: selected,
        cited: { locator: { kind: locator.kind, label: locator.endValue
          ? `${locator.value}–${locator.endValue}` : selected.locator.label },
          text: selections.map(value => value.text).join("\n\n") }, alternatives }];
    } catch (error) {
      if (signal?.aborted) throw error;
      return [];
    }
  })).flat();
  const passages = new Map(supplied.map(({ occurrenceId, citedPassage }) => [occurrenceId, citedPassage]));
  // The engine's findings are this review's two kinds; the retrieved passage behind each is the server's own.
  return (native.authoritiesDiscrepancies(draft.units, draft.occurrences,
    supplied.map(({ citedPassage: _passage, ...source }) => source)) as AuthoritiesDiscrepancy[])
    .map((finding) => ({ ...finding, citedPassage: passages.get(finding.occurrenceId) }))
    .filter(({ id }) => !draft.discrepancyDecisions?.[id])
    .map(finding => draft.import.kind === "document" && draft.import.fileType === "docx"
      ? finding : { ...finding, actions: ["ignore" as const] });
}


/** A discrepancy's decision: the draft it leaves, and the Word brief its correction writes. */

/** Host callbacks verify exact input bytes; only the host publishes the corrected version. A Word brief's
 *  corrections are tracked changes, whose ids the decision keeps; "reopen" undoes a decision, rejecting
 *  the revisions it wrote and nothing else. A decision that changes only the draft is returned as one
 *  ignored. */
export async function prepareAuthoritiesCorrection<T extends { bytes: Uint8Array }>(
  draft: AuthoritiesDraft, input: { id: string; action: AuthoritiesDiscrepancyRequest },
  readSource: (imported: Extract<AuthoritiesDraft["import"], { kind: "document" }>) => Promise<T>,
  reviewer: typeof reviewAuthoritiesDiscrepancies = reviewAuthoritiesDiscrepancies,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const word = draft.import.kind === "document" && draft.import.fileType === "docx" ? draft.import : null;
  const corrected = async (decided: AuthoritiesDraft, change: (bytes: Uint8Array) => Promise<Uint8Array>) => {
    const source = await readSource(word!);
    signal?.throwIfAborted();
    const bytes = await change(source.bytes).catch((error) => reject(409, error instanceof Error ? error.message
      : "The Word correction could not be applied"));
    signal?.throwIfAborted();
    return { kind: "corrected" as const, draft: decided, source, bytes };
  };
  if (input.action === "reopen") {
    if (!draft.discrepancyDecisions?.[input.id]) reject(409, "This finding has no decision to undo.");
    const revisions = draft.discrepancyCorrections?.[input.id]?.revisions ?? [];
    const reopened = updateAuthoritiesDraft(draft, { type: "reopen-discrepancy", id: input.id });
    return revisions.length && word ? corrected(reopened, async (bytes) => (await structureNative().docxResolveTrackedChanges(bytes, revisions.map(String), false))?.bytes ?? bytes)
      : { kind: "ignored" as const, draft: reopened };
  }
  const action = input.action;
  // Writes the corrections as tracked changes and records their ids with the decision.
  const decide = async (corrections: DocxCorrection | readonly DocxCorrection[],
    authority?: NonNullable<AuthoritiesDraft["discrepancyCorrections"]>[string]["authority"], then = (value: AuthoritiesDraft) => value) => {
    let revisions: number[] = [];
    const result = await corrected(draft, async (bytes) => {
      const written = await structureNative().docxApplyCorrections(bytes, draft.units, Array.isArray(corrections) ? corrections : [corrections]);
      revisions = written.revisions;
      return written.bytes;
    });
    return { ...result, draft: then(updateAuthoritiesDraft(draft, { type: "resolve-discrepancy", id: input.id, action,
      correction: { revisions, ...authority ? { authority } : {} } })) };
  };
  // A citation that names a different case than the brief's name for it: the case named (its citation
  // corrected in the Word brief), the case cited, or neither.
  const cited = Object.values(draft.authorities).find(({ citedCase }) => citedCase?.id === input.id);
  if (cited && !draft.discrepancyDecisions?.[input.id]) {
    const citedCase = cited.citedCase!, named = citedCase.named;
    if (!["ignore", "keep_cited_case", "use_cited_name", ...named ? ["use_named_case"] : []].includes(action))
      reject(400, "That correction is not available for this citation");
    const before = { id: cited.id, citation: cited.citation, name: cited.name, citedCase: structuredClone(citedCase) };
    const take = (value: AuthoritiesDraft) => action === "ignore" ? value : updateAuthoritiesDraft(value,
      { type: action === "use_named_case" ? "use-named-case" : "keep-cited-case", authorityId: cited.id });
    const citeCorrections = (build: (occurrence: AuthoritiesDraft["occurrences"][string]) => DocxCorrection | null) => {
      if (!word) reject(409, "Source corrections require an imported Word document");
      const corrections = Object.values(draft.occurrences).flatMap((occurrence) => {
        const item = occurrence.authorityId === cited.id && occurrence.kind !== "reference" ? build(occurrence) : null;
        return item ? [item] : [];
      });
      if (!corrections.length) reject(409, "The correction cannot be mapped to the reviewed Word document");
      return decide(corrections, before, take);
    };
    if (action === "use_cited_name") return citeCorrections((occurrence) => {
      // The citation is right: each place the brief writes the case in full takes the name of the case it cites.
      const { authoritySpan: whole, coreSpan: core } = occurrence;
      const name = whole.text.slice(0, Math.max(0, core.start - whole.start)).replace(/[\s,]+$/u, "");
      return name && name !== citedCase.name
        ? { unitId: occurrence.unitId, start: whole.start, end: whole.start + name.length, expected: name, replacement: citedCase.name }
        : null;
    });
    if (action !== "use_named_case" || !word) return { kind: "ignored" as const, draft: take(updateAuthoritiesDraft(draft,
      { type: "resolve-discrepancy", id: input.id, action, ...action !== "ignore" ? { correction: { revisions: [], authority: before } } : {} })) };
    // Each place the brief writes the citation in full, as written there, takes the named case's.
    return citeCorrections((occurrence) => occurrence.coreSpan.text
      ? { unitId: occurrence.unitId, start: occurrence.coreSpan.start, end: occurrence.coreSpan.end,
        expected: occurrence.coreSpan.text, replacement: named!.citation }
      : null);
  }
  const finding = (await reviewer(draft, signal)).find(({ id }) =>
    id === input.id && !draft.discrepancyDecisions?.[id]) ?? reject(409,
      "This discrepancy is no longer present. Review the document again.");
  if (!finding.actions.includes(action)) reject(400,
    "That correction is not available for this discrepancy");
  signal?.throwIfAborted();
  if (action === "ignore") return { kind: "ignored" as const,
    draft: updateAuthoritiesDraft(draft, { type: "resolve-discrepancy", id: finding.id, action }) };
  if (!word) reject(409, "Source corrections require an imported Word document");
  const correction = authoritiesDiscrepancyCorrection(draft, finding, action) ??
    reject(409, "The correction cannot be mapped to the reviewed Word document");
  return decide(correction);
}



type LinkPropagationTarget = { occurrenceId: string; footnote: number | null;
  form: "full" | "short" | "supra" | "ibid"; url: string };

const ANCHOR = /#(par|sec)([^:#]*)$/u;
const openingWords = (text: string) => text.replace(/^\s*\[?\d+[\].]?\s+/u, "").trim().split(/\s+/u).slice(0, 12).join(" ");

/** The link for the origin itself, `url` re-anchored to its own pinpoint where it gives no anchor of its own, and the
 *  other citations of the origin's authority that have no link of their own, in reading order, each with
 *  `url` re-anchored to its own pinpoint (an own pinpoint replaces the inherited one, a bare supra drops it, an
 *  ibid keeps it). Where re-anchoring adds a paragraph or section anchor, the passage's opening words are added
 *  beside it as a text fragment when the authority's source text can be read. */
export async function linkPropagationTargets(draft: AuthoritiesDraft, originOccurrenceId: string, url: string,
  signal?: AbortSignal, sources: Pick<typeof legalSourceProviders, "readPassage"> = legalSourceProviders) {
  const origin = draft.occurrences[originOccurrenceId];
  if (!origin) throw new Error(`Unknown occurrence: ${originOccurrenceId}`);
  const authority = origin.authorityId ? draft.authorities[origin.authorityId] : undefined;
  if (!authority) return { url, targets: [] };
  const units = new Map(draft.units.map((unit) => [unit.id, unit]));
  const others = Object.values(draft.occurrences).filter((item) => item.id !== origin.id &&
    item.authorityId === authority.id && !item.link && units.has(item.unitId))
    .sort((a, b) => units.get(a.unitId)!.ordinal - units.get(b.unitId)!.ordinal || a.start - b.start);
  const sourceDocument = sourceReader(authority, sources, signal);
  const targets: LinkPropagationTarget[] = [];
  for (const occurrence of others) {
    signal?.throwIfAborted();
    const unit = units.get(occurrence.unitId)!;
    targets.push({ occurrenceId: occurrence.id, footnote: unit.kind === "footnote" ? unit.noteNumber ?? unit.footnoteId : null,
      form: occurrence.referenceKind ?? "full", url: await anchored(url, occurrence, sourceDocument) });
  }
  return { url: ANCHOR.test(url) ? url : await anchored(url, origin, sourceDocument), targets };
}

/** `fresh` (the draft read again from its edited document) with the links `draft` gave its citations: each goes to
 *  the citation of the same authority and form in the same note (the only one there), else to the only citation with
 *  the same words, re-anchored to that citation's own pinpoint as a carried link is. */
export async function carriedLinks(draft: AuthoritiesDraft, fresh: AuthoritiesDraft, signal?: AbortSignal,
  sources: Pick<typeof legalSourceProviders, "readPassage"> = legalSourceProviders) {
  const key = (state: AuthoritiesDraft, item: AuthorityOccurrence) => item.authorityId ? state.authorities[item.authorityId]?.key : undefined;
  const linked = Object.values(draft.occurrences).filter((item) => item.link);
  const documents = new Map<string, () => Promise<unknown>>();
  for (const item of Object.values(fresh.occurrences)) {
    signal?.throwIfAborted();
    if (item.link) continue;
    const same = linked.filter((old) => old.unitId === item.unitId && key(draft, old) && key(draft, old) === key(fresh, item)
      && (old.referenceKind ?? "full") === (item.referenceKind ?? "full"));
    const worded = linked.filter((old) => old.text === item.text);
    const old = same.length === 1 ? same[0] : worded.length === 1 ? worded[0] : undefined;
    if (!old) continue;
    if (old.text === item.text) { item.link = old.link; continue; }
    const id = item.authorityId ?? "";
    if (!documents.has(id)) documents.set(id, sourceReader(fresh.authorities[id], sources, signal));
    item.link = await anchored(old.link!, item, documents.get(id)!);
  }
  return fresh;
}

const sourceReference = (authority: AuthorityIdentity, identity: AuthoritySourceIdentity): LegalSourceReference => ({
  provider: identity.provider, id: identity.stableSourceId,
  kind: authority.kind === "commentary" ? "journal" : authority.kind as "case" | "legislation",
  title: authority.name, citation: authority.citation, date: identity.version, url: identity.externalUrl,
});

/** The authority's source text, read once when first asked for. */
function sourceReader(authority: AuthoritiesDraft["authorities"][string] | undefined,
  sources: Pick<typeof legalSourceProviders, "readPassage">, signal?: AbortSignal) {
  const identity = authority?.sourceIdentity;
  let document: Promise<unknown> | undefined;
  return () => document ??= authority && identity ? sources.readPassage({ source: sourceReference(authority, identity), signal })
    .then((read) => read.status === "found" ? read.values[0]?.documentArtifact : undefined).catch(() => undefined)
    : Promise.resolve(undefined);
}

async function anchored(url: string, occurrence: AuthorityOccurrence, sourceDocument: () => Promise<unknown>) {
  const reanchored = structureNative().reanchorReference(url, occurrence.text);
  const added = ANCHOR.exec(reanchored);
  if (!added || reanchored === url) return reanchored;
  const document = await sourceDocument() as Parameters<ReturnType<typeof structureNative>["readDocumentRange"]>[0] | undefined;
  const block = document && structureNative().readDocumentRange(document, added[1] === "par" ? "paragraph" : "section",
    added[2], added[2], 0)?.selected[0];
  const words = block ? openingWords(block.text) : "";
  // The anchor stays beside the fragment (belt and suspenders): the block's own, else the one re-anchoring added.
  const pinpoint = block && words && buildLegalSourcePinpoint({ url: reanchored, anchor: block.node.anchor ?? undefined,
    blockText: block.text, documentText: document }, [words]);
  return pinpoint && pinpoint.target.includes(":~:text=") ? pinpoint.target : reanchored;
}



type Units = AuthoritiesDraft["units"];
/** How much of the text a footnote's proposition is (the ALR Quote Verifier's "quote context"): the passage since
 *  the note before it, or the sentence its marker ends or stands in. */
export type QuoteContext = "passage" | "sentence";

/** A quote belongs to the passage preceding one uniquely anchored footnote, or with `context` "sentence", to the
 *  sentence its marker ends or stands in (the engine's footnote_propositions). Each proposition's `start` and `end`
 *  are offsets in the body text, its units joined in order with a line break. */
export function footnotePropositions(units: Units, context: QuoteContext = "passage") {
  // Read once a brief: a build asks for every authority (120 authorities: 428 engine calls of the whole brief, 5 s of 7).
  const kept = read.get(units) ?? {};
  read.set(units, kept);
  return kept[context] ??= propositionsOf(units, context);
}
function propositionsOf(units: Units, context: QuoteContext) {
  const { propositions } = structureNative().footnotePropositions(units, context);
  return new Map(propositions.map(({ footnoteId, parts, ...proposition }) => [footnoteId, { ...proposition,
    parts: parts.map(({ unit, start, end }) => ({ unit: units[unit], start, end })) }]));
}
const read = new WeakMap<Units, Partial<Record<QuoteContext, ReturnType<typeof propositionsOf>>>>();
export function markedQuotations(text: string) {
  return [...new Set(structureNative().markedQuoteSpans(text).map(({ text }) => normalizeWhitespace(text)))]
    .filter(quote => quote.length >= 8 && (quote.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= 2);
}
/** Multiple citations (including unresolved ones) cannot each claim all of a note's quotations. */
export function singleSourceFootnote(draft: Pick<AuthoritiesDraft, "units" | "occurrences">, unit: Units[number]) {
  return unit.kind === "footnote" && unit.occurrenceIds.length === 1
    ? draft.occurrences[unit.occurrenceIds[0]] : undefined;
}
