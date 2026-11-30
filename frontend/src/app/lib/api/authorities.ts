import type { AuthoritiesBuildSettings, AuthoritiesProfileId, AuthoritiesOutputMode, AuthoritiesProduct, AuthoritiesAction, AuthoritiesDiscrepancy, AuthoritiesDiscrepancyRequest, AuthoritySourceLanguage, AuthoritiesBuildReceipt } from "@/app/authorities/types";
import { post, multipartRequest, segment, apiRequest, apiResponse, mutationInit, followedRequest } from "@/app/lib/api/client";
import type { Document } from "@/app/lib/api/documents";
import type { AuthoritiesBookSlot } from "../../../../../shared/authorities-sources.mjs";

export const createAuthorities = (input: {
  source: { kind: "manual" } | { kind: "document"; documentId: string;
    version: "latest" | { versionId: string; sha256: string } };
  title?: string;
  projectId?: string | null;
  settings?: Partial<AuthoritiesBuildSettings> & { profileId?: AuthoritiesProfileId;
    outputMode?: AuthoritiesOutputMode; insertIntoDocument?: boolean };
}) => post<AuthoritiesProduct>("/authorities", input);
export const uploadAuthoritiesDocument = (file: File, projectId?: string) =>
  multipartRequest<Document>("/authorities/documents", file,
    projectId ? { fields: { projectId } } : undefined);
export const actOnAuthorities = (id: string, action: AuthoritiesAction) =>
  post<AuthoritiesProduct>(`/authorities/${segment(id)}/actions`, { action });
export const refreshAuthorities = (id: string) => post<AuthoritiesProduct>(`/authorities/${segment(id)}/refresh`, {});
/** Whether Beaver turns a Word brief into PDF itself; without it the user supplies the brief PDF. */
export const authoritiesWordToPdf = () =>
  apiRequest<{ wordToPdf: boolean }>("/authorities/capabilities").then(({ wordToPdf }) => wordToPdf);
/** Gathering's steps, each as it is made, for the caller to save (`applyGatheredAuthorities`). */
export const gatherAuthoritiesSources = async (id: string, signal: AbortSignal | undefined, authorityId: string | undefined,
  progress: ((message: string) => void) | undefined, onStep: (step: { actions: unknown[]; found?: boolean }) => void) => {
  await followedRequest(`/authorities/${segment(id)}/sources`,
    { ...mutationInit("POST", { authorityId }), signal }, progress, onStep as (value: unknown) => void);
};
export const applyGatheredAuthorities = (id: string, actions: unknown[]) =>
  post<AuthoritiesProduct>(`/authorities/${segment(id)}/gathered`, { actions });
export const refreshAuthoritiesInput = (id: string, role: string) =>
  post<AuthoritiesProduct>(`/authorities/${segment(id)}/inputs/${segment(role)}/refresh`, {});
export const reviewAuthorities = (id: string, signal?: AbortSignal) =>
  apiRequest<AuthoritiesDiscrepancy[]>(
    `/authorities/${segment(id)}/discrepancies`, { ...mutationInit("POST", {}), signal });
export const resolveAuthoritiesDiscrepancy = (id: string, input: {
  id: string; action: AuthoritiesDiscrepancyRequest;
}) => post<AuthoritiesProduct>(`/authorities/${segment(id)}/discrepancies/actions`, input);
export const attachAuthorityPdf = (
  id: string, authorityId: string, file: File,
  language: AuthoritySourceLanguage, autoFetched = false,
) => multipartRequest<AuthoritiesProduct>(
  `/authorities/${segment(id)}/attachments/${segment(authorityId)}`, file,
  { fields: { language, ...(autoFetched ? { auto_fetched: "true" } : {}) } },
);
export const authoritiesPdfAuthority = (id: string, file: File) =>
  multipartRequest<{ authorityId: string | null }>(`/authorities/${segment(id)}/pdf-authority`, file);
export const attachAuthoritiesLibraryPdf = (id: string, documentId: string, versionId: string, target:
    { kind: "authority"; authorityId: string; language: AuthoritySourceLanguage } |
    { kind: "book"; slot: AuthoritiesBookSlot }) =>
  post<AuthoritiesProduct>(`/authorities/${segment(id)}/library-pdfs`, { documentId, versionId, target });
export const attachAuthoritiesBookPdf = (id: string, slot: AuthoritiesBookSlot, file: File) =>
  multipartRequest<AuthoritiesProduct>(`/authorities/${segment(id)}/book-parts/${slot}`, file);
export const authoritiesSourceOcr = (id: string, roles: string[], cancel = false, pages?: number[]) =>
  post<Array<{ role: string; documentId?: string; done?: boolean }>>(
    `/authorities/${segment(id)}/source-ocr`, { roles, cancel, pages });
export const buildAuthorities = async (id: string, signal?: AbortSignal, progress?: (message: string) => void) =>
  (await followedRequest(`/authorities/${segment(id)}/build`,
    { ...mutationInit("POST", {}), signal }, progress)).json() as
    Promise<{ product: AuthoritiesProduct; receipt: AuthoritiesBuildReceipt }>;

export const prepareAuthoritiesAnnotations = (id: string, authorityId: string, bindingRole: string,
  sourceSha256: string, signal?: AbortSignal, passageMarking?: AuthoritiesBuildSettings["passageMarking"]) =>
  apiRequest<import("../../../../../shared/pdf-annotations.mjs").AnnotationPreparation>(
    `/authorities/${segment(id)}/annotations`,
    { ...mutationInit("POST", { authorityId, bindingRole, sourceSha256, passageMarking }), signal });
/** The book's cover and first index page, drawn with `actions` applied to the saved draft, or to a draft never saved
 *  (revision 0: the import's preview book) as it is given. */
export const authoritiesBookFront = async (product: AuthoritiesProduct, actions: AuthoritiesAction[], signal?: AbortSignal) =>
  (await apiResponse(product.revision ? `/authorities/${segment(product.id)}/book-front` : "/authorities/book-front",
    { ...mutationInit("POST", product.revision ? { actions }
      : { draft: product.state, title: product.title, actions }), signal })).blob();
