export type AuthoritySourceLanguage = "en" | "fr" | "bilingual";
export type AttachedAuthoritySource = {
  bindingRole: string;
  filename: string;
  sourceSha256: string;
  sourceUrl: string | null;
  origin: "manual" | "original" | "reconstructed";
  language: AuthoritySourceLanguage;
  /** The PDF's length, recorded when it was attached. */
  pageCount?: number;
  /** Each page's printed number ("12", "iv") or null, read from the PDF once, when it was attached:
   *  a viewer shows it with the page, without reading the PDF again. */
  pageLabels?: Array<string | null>;
  /** The pages (from 1) with no text of their own, read with its page numbers: what recognition would read. */
  pagesNeedingOcr?: number[];
};
export type AuthoritySourceDecision =
  | { kind: "unresolved" }
  | { kind: "resolved" }
  | { kind: "attached"; sources: AttachedAuthoritySource[] }
  | { kind: "pending-canlii"; authorityKey: string; pageUrl: string };

export type AuthoritiesBoundPdf = {
  bindingRole: string;
  filename: string;
  sourceSha256: string;
};

export type AuthoritiesBookParts = {
  cover: AuthoritiesBoundPdf | null;
  index: AuthoritiesBoundPdf | null;

  /** A PDF of the Word brief, for a final PDF where no Word converter runs. */
  brief?: AuthoritiesBoundPdf | null;
};

type SourceDraft<Binding = unknown> = {
  import: { kind: "manual" } | { kind: "document"; bindingRole: string };
  bindings: Record<string, Binding>;
  authorities: Record<string, { source: AuthoritySourceDecision }>;
  bookParts: AuthoritiesBookParts;
};
type SourceAuthority = { source: AuthoritySourceDecision };

/** The obligations a caller enforces, named after the court profile requirements. */
export type AuthoritySourceRequirements = {
  completeBookSources?: boolean;
  bilingualEnactments?: boolean;
  unlinkedPdfTableSources?: boolean;
};
export type AuthoritySourceReason = "missing" | "incomplete-enactment" | "unlinked";
type RequirementDraft = {
  import: { kind: "manual" } | { kind: "document"; fileType: "pdf" | "docx" };
  outputMode: "table" | "book" | "both";
  insertIntoDocument: boolean;
  settings?: { finalPdf?: boolean; subsequentHistory?: "omit" | "include" };
  authorities?: Record<string, { excluded?: boolean }>;
};
type BookDraft = RequirementDraft & {
  settings: { allowIncomplete?: boolean; missingSourcePolicy: "placeholder" | "omit"; finalPdf?: boolean;
    profileId?: string };
};
type RequirementAuthority = {
  kind: string;
  citation: string;
  excluded?: boolean;
  source: AuthoritySourceDecision;
  sourceUrl?: string;
  sourceIdentity?: { externalUrl?: string | null } | null;
  historyOf?: string;
};

export function attachedAuthoritySources(source: AuthoritySourceDecision): AttachedAuthoritySource[];
export function attachedSourceByRole<A extends SourceAuthority>(state: { authorities?: Record<string, A> },
  role: string): { authority: A; source: AttachedAuthoritySource } | null;
export function hasBilingualAuthoritySource(source: AuthoritySourceDecision): boolean;
export function authoritySourceUrl(authority: RequirementAuthority): string | null;
export function bilingualEnactmentRequired(authority: Pick<RequirementAuthority, "kind" | "citation">,
  requirements?: AuthoritySourceRequirements | null): boolean;
export function authorityBytesRequired(draft: RequirementDraft,
  requirements?: AuthoritySourceRequirements | null): boolean;
export function authorityPdfRequired(draft: RequirementDraft, authority: RequirementAuthority,
  requirements?: AuthoritySourceRequirements | null): boolean;
export function authoritySourceRequirement(draft: RequirementDraft, authority: RequirementAuthority,
  requirements?: AuthoritySourceRequirements | null, prepared?: boolean): AuthoritySourceReason | null;
export function authorityTabbed(draft: RequirementDraft, authority: RequirementAuthority): boolean;
export function authorityReproducedInBook(draft: BookDraft,
  authority: RequirementAuthority & { excluded: boolean }): boolean;
export const STATUTE_EXCERPT_PAGES: number;
export function statuteExcerpt(authority: { kind: string; excerpt?: boolean; source: AuthoritySourceDecision },
  pageCounts?: Array<number | undefined>, copy?: "length" | "whole" | "excerpt"): boolean | undefined;
type ExcerptSettings = { caseCopy?: "whole" | "excerpt"; otherCopy?: "whole" | "excerpt";
  legislationCopy?: "length" | "whole" | "excerpt"; contextParagraphs?: number; contextPages?: number;
  excerptFirstPage?: boolean; filingMedium?: "electronic" | "paper"; profileId: string };
type ExcerptAuthority = RequirementAuthority & { id: string; excerpt?: boolean; locators?: ReadonlyArray<unknown>;
  annotations?: Record<string, { marks?: ReadonlyArray<unknown> } | undefined>;
  sourceIdentity?: { externalUrl?: string | null; provider?: string } | null };
type ExcerptDraft = { settings: ExcerptSettings;
  occurrences?: Record<string, { authorityId?: string | null; pinpoints: ReadonlyArray<unknown> }> };
export function freeDatabaseCase(authority: ExcerptAuthority): string | null;
export function authorityPassagesCited(draft: ExcerptDraft, authority: ExcerptAuthority): boolean;
export function authorityExcerpt(draft: ExcerptDraft, authority: ExcerptAuthority,
  pageCounts?: Array<number | undefined>): boolean | undefined;
export function federalPaperBook(settings: ExcerptSettings): boolean;
export function courtExtract(draft: ExcerptDraft, authority: ExcerptAuthority): boolean;
export function excerptContext(settings: { contextParagraphs?: number; contextPages?: number; excerptFirstPage?: boolean }):
  { paragraphs: number; pages: number; firstPage: boolean };
export function authoritiesBookPdfs(draft: Pick<SourceDraft, "bookParts">): AuthoritiesBoundPdf[];
export const AUTHORITIES_BOOK_SLOTS: readonly ["cover", "index", "brief"];
export type AuthoritiesBookSlot = typeof AUTHORITIES_BOOK_SLOTS[number];
export function authoritiesBriefPdf(draft: Pick<SourceDraft, "bookParts"> & {
  import: { kind: "manual" } | { kind: "document"; fileType?: "pdf" | "docx" };
  settings?: { finalPdf?: boolean };
}): AuthoritiesBoundPdf | null;
export function removeUnusedBinding(draft: SourceDraft, role: string | undefined): void;
export function replaceSource(draft: SourceDraft, authority: SourceAuthority,
  source: AuthoritySourceDecision): void;
export function attachAuthoritySource<Binding>(draft: SourceDraft<Binding> & {
  stage?: "citations" | "sources" | "highlights" | "build";
}, authority: SourceAuthority, source: AttachedAuthoritySource, binding: Binding): void;

export function authoritiesInputPlan<A extends SourceAuthority & { excluded: boolean }>(draft: {
  import: { kind: "manual" } | { kind: "document"; bindingRole: string; fileType: "pdf" | "docx" };
  authorities: Record<string, A>;
  bookParts: AuthoritiesBookParts;
  outputMode: "table" | "book" | "both";
  insertIntoDocument: boolean;
  settings?: { finalPdf?: boolean };
}, requirements?: AuthoritySourceRequirements | null): {
  authoritySources: Array<{ authority: A; source: AttachedAuthoritySource }>;
  bookPdfs: AuthoritiesBoundPdf[];
  briefPdf: AuthoritiesBoundPdf | null;
  bookRoles: Set<string>;
  byteRoles: Set<string>;
};
