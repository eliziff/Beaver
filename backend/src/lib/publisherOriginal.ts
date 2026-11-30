// URL prioritization and typed failure for publisher original PDF downloads.
import { publisherPdfCandidate } from "./legalSourcePresentation";
import type { LegalSourceReference } from "./legalSources";

export type ProviderOriginalPdfRequest = {
  provider: string;
  identity: string;
  source: LegalSourceReference;
  sourceUrl?: string | null;
  pdfUrl?: string | null;
  filename?: string | null;
  title?: string | null;
  version?: string | null;
  requestReference?: string | null;
};

/** Why a publisher's original was not downloaded: the publisher blocked the download, the
 *  download service refused this page's address, or the publisher or service did not answer.
 *  `pdfUrl` is the PDF the service named, when it named one. */
export class PublisherDownloadFailure extends Error {
  constructor(
    readonly pageUrl: string,
    readonly reason: "blocked" | "refused" | "failed" = "blocked",
    readonly pdfUrl?: string,
  ) {
    super(`Automatic download ${reason}.`);
  }
}

/** The addresses a publisher's original is asked for at, in turn: the PDF a source names, the route
 *  the publisher prints its PDFs at, and the decision's own page. */
export function publisherOriginalUrls(sourceUrl?: string | null, pdfUrl?: string | null) {
  const candidate = sourceUrl && publisherPdfCandidate(sourceUrl);
  return [...new Set([pdfUrl, candidate, sourceUrl].filter((value): value is string => Boolean(value)))];
}
