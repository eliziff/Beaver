/** The quote verifier: one pipeline for every host that checks a brief's or article's quotations and citations — Beaver's
 *  quote check, the ALR Quote Verifier's pages and Word add-in, and Beaver's citation links. A host supplies the draft and
 *  the PDFs attached for its authorities; this checks the quotations, writes the "[CHECKED]" workbook and the results
 *  read onto the document's text, and writes those results (corrections, highlights, links) into its Word file. */
import { reject } from "../applicationError";
import { attachedAuthoritySources, type AuthoritiesDraft } from "../authoritiesDraft";
import { openDocument } from "../sourceDocument";
import { AUTHORITY_PDF, instrumentReading } from "../authoritiesDraft";
import { sha256 } from "../hash";
import { legalSourceProviders } from "../legalSourceRegistry";
import { FOREIGN_CASE_PROVIDERS, type LegalSourcePassageRequest, type LegalSourceReference,
  type LegalSourceResolveRequest } from "../legalSources";
import { checkQuotes, type QuoteLink } from "../quoteCheck";
import type { QuoteContext } from "../authoritiesSources";
import { type NativeDocument } from "../structureNative";

export type QuoteVerification = Awaited<ReturnType<typeof checkQuotes>>;
export type AttachedSources = Map<string, { document: NativeDocument; source: LegalSourceReference }>;

/** The PDFs a host attached for the draft's authorities, by authority, read as documents: a quotation is checked against
 *  its authority's PDF, and a decision's pinpointed link takes its passage from it. A PDF made from a provider's text
 *  (a "reconstructed" source, made for a book of authorities) is no source to check: its authority is read from that
 *  provider's text. `strict` rejects a PDF that no longer matches its authority's source; otherwise it is left out. */
export async function attachedSourceDocuments(draft: AuthoritiesDraft, files: ReadonlyArray<{ role: string; bytes: Uint8Array }>,
  signal?: AbortSignal, strict = false): Promise<AttachedSources> {
  const attached: AttachedSources = new Map();
  for (const file of files) {
    const bytes = file.bytes, digest = sha256(bytes);
    const authority = Object.values(draft.authorities).find((item) => attachedAuthoritySources(item.source)
      .some((source) => source.bindingRole === file.role && source.sourceSha256 === digest));
    if (!authority) {
      if (strict) reject(409, "An attached PDF changed. Add the current file before continuing.");
      continue;
    }
    const pdf = attachedAuthoritySources(authority.source).find((source) => source.bindingRole === file.role)!;
    if (pdf.origin === "reconstructed") continue;
    attached.set(authority.id, { document: await openDocument({ documentId: `standalone-authority:${digest}`,
      versionId: digest, sourceSha256: digest, fileType: "pdf", readBytes: () => bytes },
      { signal, ...AUTHORITY_PDF, instrument: instrumentReading(authority) }),
    source: { provider: "attached", id: digest, kind: authority.kind === "legislation" ? "legislation" : "case",
      citation: authority.citation, title: authority.displayName ?? authority.name, url: pdf.sourceUrl } });
  }
  return attached;
}

export type VerifyOptions = {
  links?: QuoteLink[]; attached?: AttachedSources;
  /** Providers left out of the check (a draft that leaves out foreign decisions leaves them out too). */
  excludedProviders?: readonly string[];
  /** Whether a publisher's PDF is looked for; the verifier links to the providers' pages, so by default it is not. */
  discoverPdfs?: boolean;
  /** Each quotation against every source its note cites (the default), else against its note's first or linked one. */
  allCitations?: boolean;
  /** "sentence" checks only the quotations in the sentence a note's marker ends or stands in. */
  quoteContext?: QuoteContext;
  /** "text" checks the text's quotations alone, none a note holds. */
  quotations?: "text";
  /** false locates each quotation without comparing it: where a caller reads only where the quotation is. */
  compare?: boolean;
  window?: { offset: number; limit: number };
  progress?: Parameters<typeof checkQuotes>[3];
  signal?: AbortSignal;
};

/** The draft's quotations, each checked against its cited sources. */
export function verifyQuotations(draft: AuthoritiesDraft, options: VerifyOptions = {}) {
  const excluded = new Set([...draft.settings.foreignCaseLookup === false ? FOREIGN_CASE_PROVIDERS : [],
    ...options.excludedProviders ?? []]);
  const providers = excluded.size ? legalSourceProviders.providerIds.filter((id) => !excluded.has(id)) : undefined;
  const discoverPdf = options.discoverPdfs === true ? undefined : false;
  const sources = { ...legalSourceProviders,
    resolve: (request: LegalSourceResolveRequest) => legalSourceProviders.resolve({ ...request, providers, discoverPdf }),
    readPassage: (request: LegalSourcePassageRequest) => legalSourceProviders.readPassage({ ...request, discoverPdf }) };
  return checkQuotes(draft, options.links, options.signal, options.progress, sources, options.window, options.attached,
    { firstCitationOnly: options.allCitations === false, quoteContext: options.quoteContext ?? "passage",
      textOnly: options.quotations === "text", compare: options.compare !== false });
}
