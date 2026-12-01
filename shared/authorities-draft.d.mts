import type {
  AuthoritiesBuildSettings, AuthoritiesCover, AuthoritiesDiscrepancyAction,
  AuthoritiesDiscrepancyCorrectionRecord, AuthoritiesDraft, AuthoritiesImport, AuthoritiesOutputMode,
  AuthoritiesProfile, AuthoritiesProfileId, AuthoritiesUserAction, AuthorityCitedCase,
  AuthorityCitationLedger, AuthorityIdentity, AuthorityKind, AuthorityOccurrence, AuthoritySeed,
  AuthoritySourceIdentity, AuthoritySourceLookupFailure,
} from "./authorities-contract.d.ts";
import type { AuthoritiesBoundPdf, AuthoritySourceLanguage } from "./authorities-sources.mjs";
import type { PdfAnnotationSet } from "./pdf-annotations.mjs";
import type { LegalEvidenceReceipt } from "./runtime/researchContract.mjs";
import type { WorkProductInput } from "./work-products.mjs";

export type AuthoritiesFreshReview = Pick<AuthoritiesDraft,
  "import" | "bindings" | "units" | "occurrences" | "authorities" | "authorityOrder"> &
  { cover?: AuthoritiesCover };

export type AuthoritiesInitialSettings = Partial<AuthoritiesBuildSettings> & {
  profileId?: AuthoritiesProfileId;
  outputMode?: AuthoritiesOutputMode;
  insertIntoDocument?: boolean;
};

export type AuthoritiesAction =
  | { type: "set-annotations"; entries: Array<{ authorityId: string; bindingRole: string; annotations: PdfAnnotationSet }> }
  | { type: "ingest-ledger"; ledger: AuthorityCitationLedger }
  | { type: "add-seed"; seed: AuthoritySeed }
  | { type: "add-authority"; authority: AuthorityIdentity }
  | { type: "move-authority"; authorityId: string; toIndex: number }
  | { type: "set-stage"; stage: "citations" | "sources" | "highlights" | "build" }
  | { type: "remove-authority"; authorityId: string }
  | { type: "exclude-authority"; authorityId: string; excluded: boolean }
  | { type: "set-authority-excerpt"; authorityId: string; excerpt: boolean }
  | { type: "set-highlight-exclusion"; authorityId: string;
      locator: { kind: string; label: string }; excluded: boolean }
  | { type: "edit-authority"; authorityId: string; kind: AuthorityKind;
      citation: string; name: string | null }
  | { type: "use-named-case"; authorityId: string }
  | { type: "keep-cited-case"; authorityId: string }
  | { type: "rename-authority"; authorityId: string; displayName: string | null }
  | { type: "set-authority-link"; authorityId: string; url: string | null }
  | { type: "set-authority-tab-label"; authorityId: string; label: string | null }
  | { type: "add-occurrence"; occurrence: AuthorityOccurrence }
  | { type: "split-occurrence"; occurrenceId: string;
      replacements: [AuthorityOccurrence, AuthorityOccurrence] }
  | { type: "merge-occurrences"; occurrenceIds: [string, string];
      replacement: AuthorityOccurrence }
  | { type: "replace-occurrences"; occurrenceIds: string[]; replacements: AuthorityOccurrence[] }
  | { type: "remove-occurrence"; occurrenceId: string }
  | { type: "restore-occurrence"; occurrenceId: string }
  | { type: "relink-occurrence"; occurrenceId: string; authorityId: string | null }
  | { type: "set-reviewed"; occurrenceId: string; reviewed: boolean }
  | { type: "set-reference"; occurrenceId: string; reference: AuthorityOccurrence["reference"] }
  | { type: "set-occurrence-links"; links: Array<{ occurrenceId: string; url: string | null }> }
  | { type: "resolve-authority"; authorityId: string; citation: string;
      name: string | null; source: AuthoritySourceIdentity }
  | { type: "attach-source"; authorityId: string; bindingRole: string;
      binding: WorkProductInput; filename: string; sourceSha256: string;
      sourceUrl: string | null; language: AuthoritySourceLanguage;
      origin?: "manual" | "original" | "reconstructed"; pageCount?: number; pageLabels?: Array<string | null>;
      pagesNeedingOcr?: number[] }
  | { type: "clear-authority-source"; authorityId: string }
  | { type: "set-source-verification"; authorityId: string; pageUrl: string | null;
      reason?: NonNullable<AuthorityIdentity["sourceDownloadFailure"]> }
  | { type: "set-source-lookup-failure"; authorityId: string; failure: AuthoritySourceLookupFailure | null }
  | { type: "set-cited-case"; authorityId: string; citedCase: AuthorityCitedCase | null }
  | { type: "begin-canlii-handoff"; authorityId: string; pageUrl: string }
  | { type: "set-book-part"; slot: "cover" | "index" | "brief"; pdf: AuthoritiesBoundPdf;
      binding: WorkProductInput }
  | { type: "clear-book-part"; slot: "cover" | "index" | "brief" }
  | { type: "set-cover"; cover: AuthoritiesCover }
  | { type: "set-profile"; profileId: AuthoritiesProfileId }
  | { type: "set-settings"; settings: Partial<AuthoritiesBuildSettings> }
  | { type: "set-output-mode"; outputMode: AuthoritiesOutputMode }
  | { type: "set-document-output"; enabled: boolean }
  | { type: "resolve-discrepancy"; id: string; action: AuthoritiesDiscrepancyAction;
      correction?: AuthoritiesDiscrepancyCorrectionRecord }
  | { type: "reopen-discrepancy"; id: string }
  | { type: "refresh"; review: AuthoritiesFreshReview };

export declare const AUTHORITIES_PROFILES: Map<AuthoritiesProfileId, AuthoritiesProfile>;
export declare const authoritiesProfileIds: AuthoritiesProfileId[];
export declare function sha256Utf8(text: string): string;
export declare class StandaloneAuthoritiesDomainError extends Error {
  status: number;
  constructor(message: string, status?: number);
}
export declare const same: (left: unknown, right: unknown) => boolean;
export declare const exactSourceHash: (value: string) => boolean;
export declare const sameSnapshot: (left: AuthoritiesDraft["import"] extends never ? never : NonNullable<Extract<AuthoritiesDraft["import"], { kind: "document" }>["snapshot"]>, right: NonNullable<Extract<AuthoritiesDraft["import"], { kind: "document" }>["snapshot"]>) => boolean;
export declare const normalizeWhitespace: (text: string) => string;
export declare const isObservedSourceUrl: (value: unknown) => value is string;
export declare const canliiCasePdfUrl: (url: string | null | undefined) => string | null;
export declare const canliiCasePage: (authority: AuthorityIdentity, language?: string) => string | null;
export declare const dismiss: (draft: AuthoritiesDraft, item: AuthorityOccurrence) => void;
export declare const authoritiesReview: (draft: AuthoritiesDraft) => AuthoritiesFreshReview;

export type PinpointSpan = AuthorityOccurrence["pinpoints"][number] & { start: number; end: number };

export interface DraftStateEngine {
  authoritiesProfile(id: AuthoritiesProfileId): AuthoritiesProfile;
  createAuthoritiesDraft(source: AuthoritiesImport, bindings?: Record<string, WorkProductInput>, outputMode?: AuthoritiesOutputMode): AuthoritiesDraft;
  editAuthoritiesDraft(current: AuthoritiesDraft): {
    draft: AuthoritiesDraft;
    apply(action: AuthoritiesAction): void;
    result(): AuthoritiesDraft;
    taken(): AuthoritiesAction[];
  };
  reduceAuthoritiesDraft(current: AuthoritiesDraft, action: AuthoritiesAction): AuthoritiesDraft;
  updateAuthoritiesDraft(current: AuthoritiesDraft, action: AuthoritiesAction): AuthoritiesDraft;
  applyAuthoritiesInitialSettings(draft: AuthoritiesDraft, settings?: AuthoritiesInitialSettings): AuthoritiesDraft;
  applyGatheredActions(draft: AuthoritiesDraft, actions: AuthoritiesAction[]): AuthoritiesDraft;
  applyPureAuthoritiesAction(draft: AuthoritiesDraft, action: AuthoritiesUserAction | AuthoritiesAction): AuthoritiesDraft | null;
  refresh(draft: AuthoritiesDraft, review: AuthoritiesFreshReview): void;
  authoritySeedFromReceipts(key: string, receipts: readonly LegalEvidenceReceipt[]): AuthoritySeed;
  authorityCitationForms(draft: AuthoritiesDraft, authorityId: string): string[];
  citationForms(draft: AuthoritiesDraft): (authorityId: string) => string[];
  reviewItem(draft: AuthoritiesDraft, occurrenceId: string): {
    occurrence: AuthorityOccurrence;
    unit: AuthoritiesDraft["units"][number];
  };
  placePinpoints(draft: AuthoritiesDraft, current: AuthorityOccurrence, unit: AuthoritiesDraft["units"][number], pinpoints: PinpointSpan[], manual?: boolean): AuthoritiesDraft;
  clearPinpoint(draft: AuthoritiesDraft, occurrenceId: string): AuthoritiesDraft;
  removeUnusedDetections(editor: ReturnType<DraftStateEngine["editAuthoritiesDraft"]>, donors: AuthorityOccurrence[], retainedId: string | null): void;
}

export declare function createDraftStateEngine(options?: {
  DomainError?: new (message: string, status?: number) => Error;
  sha256?: (value: string) => string;
  validateDraft?: (draft: AuthoritiesDraft) => string[];
}): DraftStateEngine;

export declare const authoritiesProfile: DraftStateEngine["authoritiesProfile"];
export declare const createAuthoritiesDraft: DraftStateEngine["createAuthoritiesDraft"];
export declare const editAuthoritiesDraft: DraftStateEngine["editAuthoritiesDraft"];
export declare const reduceAuthoritiesDraft: DraftStateEngine["reduceAuthoritiesDraft"];
export declare const updateAuthoritiesDraft: DraftStateEngine["updateAuthoritiesDraft"];
export declare const applyAuthoritiesInitialSettings: DraftStateEngine["applyAuthoritiesInitialSettings"];
export declare const applyGatheredActions: DraftStateEngine["applyGatheredActions"];
export declare const applyPureAuthoritiesAction: DraftStateEngine["applyPureAuthoritiesAction"];
export declare const refresh: DraftStateEngine["refresh"];
export declare const authoritySeedFromReceipts: DraftStateEngine["authoritySeedFromReceipts"];
export declare const authorityCitationForms: DraftStateEngine["authorityCitationForms"];
export declare const citationForms: DraftStateEngine["citationForms"];
export declare const reviewItem: DraftStateEngine["reviewItem"];
export declare const placePinpoints: DraftStateEngine["placePinpoints"];
export declare const clearPinpoint: DraftStateEngine["clearPinpoint"];
export declare const removeUnusedDetections: DraftStateEngine["removeUnusedDetections"];
