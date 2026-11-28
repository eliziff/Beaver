/** Authorities' one core. Every host takes a draft through these: Beaver's Library workspace, the standalone runtime
 *  (loopback and Authorities.html) and the apps built from that page. A host supplies only where drafts and files are
 *  kept (a binding, and the stored document a binding is) and whether it recognizes scans in a queue of its own. The
 *  book of authorities is built by authoritiesBookCore.ts, and its sources fetched or typeset by authoritiesBookSources.ts,
 *  which an app that builds no book never loads. */
import { reject } from "./applicationError";
import { attachAuthorityPdf, authoritiesReview, authorityPdfCaption, updateAuthoritiesDraft, updateAuthoritiesDraftAll } from "./authoritiesActions";
import type { AuthoritiesAction, AuthoritySourceLanguage, AuthoritiesDraft } from "./authoritiesDomain";
import type { PassageGeometry } from "mike/shared/engine-types/PassageGeometry";
import { authorityCitationForms } from "./authoritiesLedger";
import { carriedLinks } from "./authoritiesLinkPropagation";
import { AUTHORITY_PDF, instrumentReading, validateAuthoritiesPdf } from "./authorityPdfText";
import { openDocument } from "./sourceDocument";
import { structureNative } from "./structureNative";
import { sha256 } from "./hash";
import type { AttachedAuthoritySource } from "mike/shared/authorities-sources.mjs";
import type { WorkProductInput } from "./workProduct";

/** The stored document a PDF is, where a host stores it; a standalone PDF is known by its hash alone. */
export type SourcePdfReference = { documentId: string; versionId: string };
export type PageReading = { instrument: boolean; forms: string[] };

export const pageReading = (draft: AuthoritiesDraft, authorityId: string): PageReading =>
  ({ instrument: instrumentReading(draft.authorities[authorityId]), forms: authorityCitationForms(draft, authorityId) });

/** Printed page numbers and pages needing OCR, read once with AUTHORITY_PDF when the PDF is attached. */
export async function sourcePageLabels(reading: PageReading,
  source: Pick<AttachedAuthoritySource, "sourceSha256">, bytes: Buffer, reference?: SourcePdfReference) {
  const document = await openDocument({
    documentId: reference?.documentId ?? `standalone-authority:${source.sourceSha256}`,
    versionId: reference?.versionId ?? source.sourceSha256,
    sourceSha256: source.sourceSha256, fileType: "pdf", readBytes: () => bytes,
  }, { ...AUTHORITY_PDF, instrument: reading.instrument });
  const native = structureNative();
  return { pageLabels: native.pdfPageMap(document, reading.forms).map((page) => page.label),
    pagesNeedingOcr: native.pdfDocumentSummary(document!).pagesNeedingOcr.map((page) => page + 1) };
}

/** A PDF as the host keeps it: its binding in the draft, the stored document it is (where the host stores documents)
 *  and the name the host gave it. */
export type KeptPdf = { binding: WorkProductInput; reference?: SourcePdfReference; filename?: string };

/** A PDF the user gives an authority: checked as a PDF, its caption read for a different case (auto-fetch never
 *  replaces a PDF), kept by the host, then attached with its page count and printed page numbers. */
export async function attachAuthorityFile(current: AuthoritiesDraft, input: {
  authorityId: string; language: AuthoritySourceLanguage; autoFetched?: boolean; filename: string; bytes: Buffer;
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

/** The draft its brief read afresh gives, keeping what was decided on it: the links given to citations are carried to
 *  the citations they still describe. */
export async function refreshedAuthoritiesDraft(current: AuthoritiesDraft, fresh: AuthoritiesDraft, signal?: AbortSignal) {
  return carriedLinks(current, updateAuthoritiesDraft(current, { type: "refresh", review: authoritiesReview(fresh) }), signal);
}

export const locatorLabel = (kind: string, value: string) =>
  `${({ paragraph: "para", section: "s", article: "art", rule: "r" } as Record<string, string>)[kind] ?? "p"} ${value}`;

export const hasPrintedParagraphLocator = (target: PassageGeometry["targets"][number]) =>
  target.locatorKind !== "paragraph" || target.printed === true;

export function applyGatheredActions(draft: AuthoritiesDraft, actions: AuthoritiesAction[]) {
  const applied = updateAuthoritiesDraftAll(draft, actions);
  return applied.stage === draft.stage ? applied : { ...applied, stage: draft.stage };
}

/** A draft whose Word brief a decided discrepancy corrected, read again from the corrected brief. */
export function correctedAuthoritiesDraft(decided: AuthoritiesDraft, fresh: AuthoritiesDraft,
  stage: AuthoritiesDraft["stage"]) {
  const state = updateAuthoritiesDraft(decided, { type: "refresh", review: authoritiesReview(fresh) });
  state.stage = stage === "citations" ? "citations" : "sources";
  return state;
}

