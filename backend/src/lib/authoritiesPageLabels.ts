import type { AttachedAuthoritySource } from "mike/shared/authorities-sources.mjs";
import { authorityCitationForms, type AuthoritiesDraft } from "./authoritiesDomain";
import { openDocument, PLAIN_PDF } from "./sourceDocument";
import { instrumentReading } from "./authorityPdfText";
import { structureNative } from "./structureNative";

/** The stored document a PDF is, where a host stores it; a standalone PDF is known by its hash alone. */
export type SourcePdfReference = { documentId: string; versionId: string };
export type SourcePages = { pageLabels: Array<string | null>; pagesNeedingOcr: number[] };

/** What a reading of an authority's PDF takes of its draft: whether it is read as an instrument, and the forms its
 *  citations take. A runtime that has another read the PDF sends these, not the draft (a brief of 120 authorities sent
 *  its whole draft through the page and had it checked again, once a source). */
export type PageReading = { instrument: boolean; forms: string[] };
export const pageReading = (draft: AuthoritiesDraft, authorityId: string): PageReading =>
  ({ instrument: instrumentReading(draft.authorities[authorityId]), forms: authorityCitationForms(draft, authorityId) });

/** What one plain reading of a PDF says of its pages, read once, when the PDF is attached, and kept with the source in
 *  the draft: each page's printed number ("12", "iv") or null, as the engine reads the PDF (a report's run from the
 *  first page its citations give, where the PDF prints that page), and the pages (from 1) with no text to read. */
export async function sourcePageLabels(reading: PageReading,
  source: Pick<AttachedAuthoritySource, "sourceSha256">, bytes: Buffer, reference?: SourcePdfReference): Promise<SourcePages> {
  const document = await openDocument({
    documentId: reference?.documentId ?? `standalone-authority:${source.sourceSha256}`,
    versionId: reference?.versionId ?? source.sourceSha256,
    sourceSha256: source.sourceSha256, fileType: "pdf", readBytes: () => bytes,
  }, { ...PLAIN_PDF, instrument: reading.instrument });
  const native = structureNative();
  return { pageLabels: native.pdfPageMap(document, reading.forms).map((page) => page.label),
    pagesNeedingOcr: native.pdfDocumentSummary(document!).pagesNeedingOcr.map((page) => page + 1) };
}
