/** The book of authorities' sources: every app's lookups (authoritiesSourceResolution.ts), then each authority's PDF
 *  fetched from its publisher or, where there is none, typeset from its provider's text to stand in the book, kept by
 *  the host and attached with its page count and printed page numbers. Only a host that builds a book loads this: a PDF
 *  typeset from a provider's text is never a source anything is checked against. */
import { ApplicationError } from "./applicationError";
import { attachSourceAction, editAuthoritiesDraft, type AttachOptions } from "./authoritiesActions";
import { attachedAuthoritySources, authorityCitationForms, authoritiesProfile, authorityBytesRequired,
  authoritySourceRequirement, bilingualEnactmentRequired, type AuthoritiesAction, type AuthoritiesDraft,
  type AuthorityIdentity } from "./authoritiesDomain";
import type { KeptPdf } from "./authoritiesCore";
import { pageReading, sourcePageLabels, type PageReading, type SourcePages } from "./authoritiesPageLabels";
import { authoritySourceServices, canliiHandoffs, lookUpAuthorities, sourceIdentityLanguage,
  type ResolvedSource } from "./authoritiesSourceResolution";
import { isCanliiUrl } from "mike/shared/runtime/canliiPageUrls.mjs";
import { sha256 } from "./hash";
import { stableA2AJSourceId } from "./legalSources/a2aj";
import { bounded, mapBounded } from "./mapBounded";
import { legislationPdfUrl, publisherOpenUrl, publisherPdfCandidate } from "./legalSourcePresentation";
import { downloadProviderOriginalPdf, publisherOriginalUrls, PublisherDownloadFailure } from "./providerPdfLibraryBridge";
import type { structureNative } from "./structureNative";

export const bookSourceServices = {
  ...authoritySourceServices,
  download: downloadProviderOriginalPdf,
  /** A publisher's original the host has kept, by the address it was fetched at; never fetched here. */
  stored: undefined as ((url: string) => Promise<Uint8Array | null>) | undefined,
  /** A PDF typeset from a provider's text: it stands in the book for an original there is none of. */
  render: undefined as ReturnType<typeof structureNative>["renderSourcePdf"] | undefined,
};
export type BookSourceServices = typeof bookSourceServices;

const pdfFilename = (value: string) => `${value.trim().replace(
  /[<>:"/\\|?*\u0000-\u001f]/gu, "-",
).replace(/[. ]+$/u, "").slice(0, 180) || "Authority"}.pdf`;

export type PreparedAuthoritySource = {
  authorityId: string;
  filename: string;
  bytes: Buffer;
  sourceSha256: string;
  sourceUrl: string | null;
  origin: "original" | "reconstructed";
  language: "en" | "fr" | "bilingual";
  pageCount?: number;
};

/** A single-authority retry asks again for a publisher PDF or for a lookup that went unanswered. */
const retryableAuthoritySource = (draft: AuthoritiesDraft, id: string) =>
  !!draft.authorities[id]?.sourceVerificationUrl || !!draft.authorities[id]?.sourceLookupFailure;

/** A statute's text from A2AJ, for the provisions its PDF does not place; null where A2AJ holds
 *  none. */
export async function authorityStatuteText(draft: AuthoritiesDraft, authority: AuthorityIdentity,
  sources: BookSourceServices = bookSourceServices, signal?: AbortSignal) {
  const citations = authorityCitationForms(draft, authority.id);
  for (const citation of citations) try {
    const found = await sources.resolve(citation, "legislation", signal, sourceIdentityLanguage(authority));
    const text = found?.searchText() ?? "";
    if (text.trim()) return { text, provider: "A2AJ" };
  } catch { signal?.throwIfAborted(); }
  return null;
}

/** The first original the host has kept at one of a publisher's addresses: its store is read, nothing is fetched. */
async function keptOriginal(urls: string[], stored: (url: string) => Promise<Uint8Array | null>) {
  for (const url of urls) {
    const kept = await stored(url);
    if (kept) { const bytes = Buffer.from(kept); return { bytes, sourceSha256: sha256(bytes), url }; }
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
        sourceUrl: kept.url, origin: "original", language: source.language });
      found = true;
    }
    if (found) editor.apply({ type: "set-source-verification", authorityId: id, pageUrl: null });
  }
  return { draft: editor.result(), attachments };
}

/** What gathering decides, step by step (resolveAuthoritiesSources' `report`). */
export type GatheringReport = (step: { actions: AuthoritiesAction[] } | { attachment: PreparedAuthoritySource }) => void;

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
  if (keptOnly) return keptOriginals(initial, sources);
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
  const locations = (source: ResolvedSource) => {
    const publisherUrl = source.publisherUrl ?? source.url;
    return { pdfUrl: source.verifiedPdf && !isCanliiUrl(source.verifiedPdf.url) ? source.verifiedPdf.url : null,
      sourceUrl: publisherUrl && !isCanliiUrl(publisherUrl) ? publisherUrl : null };
  };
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
    let original: Awaited<ReturnType<BookSourceServices["download"]>> | undefined;
    let stopped: { url: string; reason: PublisherDownloadFailure["reason"] } | undefined;
    // A statute comes as its official PDF wherever its jurisdiction publishes one, as a decision
    // does; one published only as web pages is rebuilt from its text.
    const takesOriginal = authority.kind !== "legislation" || !!(pdfUrl ??
      (sourceUrl && (publisherPdfCandidate(sourceUrl) ?? legislationPdfUrl(sourceUrl))));
    if (originals && takesOriginal && (pdfUrl || sourceUrl)) try {
      publisher = new URL(sourceUrl ?? pdfUrl!).origin;
      const held = blockedPublishers.get(publisher);
      if (held) throw new PublisherDownloadFailure(sourceUrl ?? pdfUrl!, held);
      original = await sources.download({ provider,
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
    let reconstructed: { bytes: Buffer; pageCount: number } | null = null;
    const text = reconstruct && !original ? source.searchText() : "";
    if (text.trim()) try {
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
  const attachmentOf = ({ authorityId, source, paired, original, pageCount }: Prepared, bytes: Buffer,
    digest: string): PreparedAuthoritySource => ({ authorityId,
    filename: pdfFilename(`${source.name ?? source.citation}${paired
      ? ` (${source.language === "en" ? "English" : "French"})` : ""}`), bytes,
    sourceSha256: digest, sourceUrl: original
      ? original.url ?? source.verifiedPdf?.url ?? source.publisherUrl ?? source.url
      : source.publisherUrl ?? source.url ?? null,
    origin: original ? "original" : "reconstructed", language: source.language, ...(pageCount && { pageCount }) });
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
 *  and printed page numbers. Finding sources is no step the user takes: a PDF found, or a case handed to CanLII, would
 *  send a draft past Citations back to Sources as one the user attaches does, so the draft stays at its step. */
export async function gatherAuthoritySources(current: AuthoritiesDraft, options: {
  resolve: (draft: AuthoritiesDraft, report?: GatheringReport) =>
    Promise<{ draft: AuthoritiesDraft; attachments: PreparedAuthoritySource[] }>;
  keep: (attachments: readonly PreparedAuthoritySource[]) => Promise<KeptPdf[]>;
  progress?: (message: string) => void; signal?: AbortSignal;
  // Each step as it is made, for a host that applies it as it comes: the actions that applied in order to the draft
  // given make the draft returned, each with the PDF its attaching keeps (the PDF itself, where it attaches one).
  report?: (actions: AuthoritiesAction[], attachment?: PreparedAuthoritySource) => void;
  // Every source found or not, and its actions reported: what follows (each PDF's page map) changes no source.
  found?: () => void;
  // Reads a PDF's pages where the host reads that PDF (the browser's runtime that owns it), in place of here.
  readPages?: (attachment: PreparedAuthoritySource, reading: PageReading) => Promise<SourcePages>;
}) {
  const { report } = options;
  // The draft as the steps so far leave it, on one working copy, checked after each step: a copy of the draft a step
  // was 1.5 s of gathering a brief of 120 authorities' sources.
  const sofar = editAuthoritiesDraft(current);
  let steps = Promise.resolve();
  const step = (make: () => Promise<{ actions: AuthoritiesAction[]; attachment?: PreparedAuthoritySource }>) => {
    steps = steps.then(async () => {
      const { actions, attachment } = await make();
      for (const action of actions) sofar.apply(structuredClone(action));
      if (actions.length) sofar.result();
      report!(actions, attachment);
    });
  };
  // Each PDF is kept and read for its pages as soon as it is here, a few at once: read while the publishers send the
  // next. One plain reading gives its printed page numbers and the pages with no text of their own.
  const reading = bounded(3), kept = new Map<PreparedAuthoritySource, Promise<KeptPdf>>();
  const read = new Map<PreparedAuthoritySource, Promise<SourcePages>>();
  let started = 0;
  const keptOf = (attachment: PreparedAuthoritySource) => kept.get(attachment) ??
    kept.set(attachment, options.keep([attachment]).then(([pdf]) => pdf!)).get(attachment)!;
  const pagesOf = (attachment: PreparedAuthoritySource, draft: AuthoritiesDraft) => {
    const held = read.get(attachment);
    if (held) return held;
    // What the reading takes of the draft, taken now: the reading waits its turn, and the steps' draft changes under it.
    const taken = pageReading(draft, attachment.authorityId);
    return read.set(attachment, keptOf(attachment).then((pdf) => reading(async () => {
      options.signal?.throwIfAborted();
      options.progress?.(`Reading the page numbers of ${attachment.filename.replace(/\.pdf$/iu, "")} · ${++started} of ${read.size}`);
      return options.readPages ? options.readPages(attachment, taken)
        : sourcePageLabels(taken, attachment, attachment.bytes, pdf.reference);
    }))).get(attachment)!;
  };
  const withPages = (attachment: PreparedAuthoritySource, pages: SourcePages) =>
    ({ ...attachment, ...pages, pageCount: attachment.pageCount ?? pages.pageLabels.length });
  const attach = (attachment: PreparedAuthoritySource, pdf: KeptPdf, fields: AttachOptions = attachment) =>
    attachSourceAction(sofar.draft, sofar.draft.authorities[attachment.authorityId], pdf.binding,
      pdf.filename ?? attachment.filename, attachment.sourceSha256, attachment.language, fields);
  // A PDF attached as it arrives, its pages read from the draft its lookups made, and attached again with them once
  // they are read: the steps after it do not wait for the reading.
  const paged: Promise<void>[] = [];
  const arrived = (attachment: PreparedAuthoritySource) => step(async () => {
    const pdf = await keptOf(attachment);
    paged.push(pagesOf(attachment, sofar.draft).then((pages) =>
      step(async () => ({ actions: [attach(attachment, pdf, withPages(attachment, pages))] }))));
    return { actions: [attach(attachment, pdf)], attachment };
  });
  const prepared = await options.resolve(current, report && ((made) => "actions" in made
    ? step(async () => ({ actions: made.actions })) : arrived(made.attachment)));
  await steps;
  options.signal?.throwIfAborted();
  options.found?.();
  await Promise.all(prepared.attachments.map((attachment) => pagesOf(attachment, prepared.draft)));
  await Promise.all(paged);
  await steps;
  // Every PDF attached on one working copy of the draft.
  const editor = editAuthoritiesDraft(prepared.draft);
  for (const attachment of prepared.attachments) {
    const pdf = await keptOf(attachment);
    editor.apply(structuredClone(attachSourceAction(editor.draft, editor.draft.authorities[attachment.authorityId], pdf.binding,
      pdf.filename ?? attachment.filename, attachment.sourceSha256, attachment.language,
      withPages(attachment, await pagesOf(attachment, prepared.draft)))));
  }
  const draft = editor.result();
  return { draft: draft.stage === current.stage ? draft : { ...draft, stage: current.stage },
    attachments: prepared.attachments };
}
