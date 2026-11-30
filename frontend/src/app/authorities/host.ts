import type { Document } from "@/app/lib/api/documents";
import type { WorkProductInput, WorkProductStore } from "@/app/lib/workProducts";
import type { AuthoritiesAction, AuthoritiesBuildReceipt, AuthoritiesBuildSettings,
  AuthoritiesDiscrepancy, AuthoritiesDiscrepancyRequest, AuthoritiesOutputMode, AuthoritiesProduct,
  AuthoritiesProfileId, AuthoritySourceLanguage } from "./types";
import type { OutputFolderPort } from "@/app/components/shared/OutputFolderSetting";
import type { OfflineLegalDataPort } from "@/app/components/shared/OfflineLegalDataSetting";
import type { FilingContact } from "../../../../shared/user-preferences.mjs";
import type { PdfProgress } from "@/app/lib/pdfPreparation";
import type { PdfRecognizedText } from "@/app/lib/api/documents";

/** `autoFetched`: found by auto-fetch rather than chosen, so its citation is checked before it is attached. */
export type AuthoritiesFile = { file: File; input?: WorkProductInput; autoFetched?: boolean };
/** What the picker offers: a PDF or Word document ("source"), a PDF, or a Word document. */
type AuthoritiesFilePick = { multiple: boolean; accept: "source" | "pdf" | "docx" };
export type { AuthoritiesBookSlot } from "../../../../shared/authorities-sources.mjs";
import type { AuthoritiesBookSlot } from "../../../../shared/authorities-sources.mjs";
export type AuthoritiesLibraryPdfTarget =
  | { kind: "authority"; authorityId: string; language: AuthoritySourceLanguage }
  | { kind: "book"; slot: AuthoritiesBookSlot };
export type AuthoritiesSourceIssue =
  | { status: "changed" }
  | { status: "missing"; reason: "deleted" | "permission" | "unavailable" };
/** Durable recognition of scanned source PDFs: start (cited pages first), stop, and watch. */
type AuthoritiesOcrPort = {
  start(id: string, roles: string[], pages?: number[], scannedPages?: Record<string, number[]>): Promise<Array<{ role: string; documentId?: string; done?: boolean }>>;
  cancel(id: string, roles: string[]): Promise<unknown>;
  progress(documentIds: string[]): Promise<PdfProgress[]>;
};
/** Beaver's stores, or one an app's own runtime reads. */
export type AuthoritiesLocalStore = "a2aj" | "journals" | "journals-search" | (string & {});
/** A store's file served by the program that serves the page, read in place by ranged requests. */
export type AuthoritiesServedFile = { url: string; size: number; lastModified: number };
type AuthoritiesDraftInspection = {
  sourceIssues: Record<string, AuthoritiesSourceIssue>;
};
type AuthoritiesCreate = {
  source: { kind: "manual" } | { kind: "document"; document: Document } |
    { kind: "file"; selected: AuthoritiesFile };
  title: string;
  projectId?: string;
  settings?: Partial<AuthoritiesBuildSettings> & { profileId?: AuthoritiesProfileId;
    outputMode?: AuthoritiesOutputMode; insertIntoDocument?: boolean };
};
export type GatheringOptions = { signal?: AbortSignal; authorityId?: string; progress?: (message: string) => void;
  /** Each draft gathering saves, as it saves it: its rows fill as the sources arrive. */
  saved?: (product: AuthoritiesProduct) => void;
  /** Every source found or not, once what was found is saved. */
  found?: () => void };

/** Each draft's changes, made one at a time in the order asked, each on the draft the last one saved. */
export function draftChanges() {
  const last = new Map<string, Promise<unknown>>();
  return <T>(id: string, change: () => Promise<T>): Promise<T> => {
    const next = (last.get(id) ?? Promise.resolve()).then(change);
    last.set(id, next.catch(() => undefined));
    return next;
  };
}

export const renameDraft = (changes: ReturnType<typeof draftChanges>, drafts: WorkProductStore): AuthoritiesHost["rename"] =>
  (id, title) => changes(id, async () =>
    drafts.update(id, { revision: (await drafts.get(id)).revision, title })) as Promise<AuthoritiesProduct>;

/** Gathering's steps saved as they come; the steps that arrive during a save are saved together by the next. A
 *  gathering stopped saves nothing more. */
export function gatheredSaves(save: (actions: unknown[]) => Promise<AuthoritiesProduct>, options: GatheringOptions) {
  const waiting: unknown[] = [];
  let saving = Promise.resolve();
  return {
    step(actions: unknown[], found?: boolean) {
      const first = !waiting.length;
      waiting.push(...actions);
      if (first && waiting.length) saving = saving.then(async () => {
        for (const taken = waiting.splice(0); taken.length && !options.signal?.aborted;)
          options.saved?.(await save(taken.splice(0, 1000)));
      });
      if (found) saving = saving.then(() => options.found?.());
    },
    done: () => saving,
  };
}

export interface AuthoritiesHost {
  prepareAnnotations?: (product: AuthoritiesProduct, authorityId: string,
    bindingRole: string, file: Blob | (() => Promise<Blob>), signal?: AbortSignal)
    => Promise<import("../../../../shared/pdf-annotations.mjs").AnnotationPreparation>;
  mode?: "beaver" | "standalone";
  recognitionAvailable?: boolean;
  /** Whether a Word brief becomes PDF here; without it a final PDF needs the brief saved as PDF. */
  wordToPdf?(): Promise<boolean>;
  drafts: WorkProductStore;
  create(input: AuthoritiesCreate): Promise<AuthoritiesProduct>;
  // Every change below is made on the draft as it is saved, after the changes asked before it.
  act(id: string, action: AuthoritiesAction): Promise<AuthoritiesProduct>;
  /** Reads the draft's document again, keeping what was decided on it; `selected`, where given, is the document as it
   *  is now (Word's open document), in place of the file the draft is bound to. */
  refresh(id: string, selected?: AuthoritiesFile): Promise<AuthoritiesProduct>;
  /** The draft's sources looked up and fetched, saved as they arrive: the draft as gathering left it. */
  prepareSources(id: string, options?: GatheringOptions): Promise<AuthoritiesProduct>;
  /** A reopened draft with each decision rebuilt from text, because its publisher blocked the original,
   *  given the original this browser has kept since; only the browser's store is read. */
  keptOriginals?(id: string): Promise<AuthoritiesProduct>;
  review?(id: string, signal?: AbortSignal): Promise<AuthoritiesDiscrepancy[]>;
  resolveDiscrepancy?(id: string, input: { id: string; action: AuthoritiesDiscrepancyRequest }): Promise<AuthoritiesProduct>;
  attach(id: string, authorityId: string,
    selected: AuthoritiesFile, language?: AuthoritySourceLanguage): Promise<AuthoritiesProduct>;
  /** The authority still without a PDF that a PDF from the watched folder is, if exactly one. */
  pdfAuthority?(product: AuthoritiesProduct, file: File): Promise<string | null>;
  /** The folder Auto-fetch watches, kept for the next visit. */
  watchedFolder?: { get(): Promise<FileSystemDirectoryHandle | null>;
    set(handle: FileSystemDirectoryHandle | null): Promise<void> };
  /** Local legal data the runtime reads, on a page built for it (an A2AJ store, the journals database and
   *  its search index). */
  localStores?: {
    /** Reads `file` as the store, or stops reading it (null); `localOnly` keeps A2AJ lookups on this computer. */
    mount(store: AuthoritiesLocalStore, file: File | AuthoritiesServedFile | null, options?: { localOnly?: boolean }): Promise<void>;
  };
  /** The pages a build keeps of each authority the book excerpts, by authority: null where nothing it cites is
   *  placed in its PDF, so it goes in whole. */
  excerptPages?(product: AuthoritiesProduct): Promise<Record<string, number | null>>;
  /** The book's cover and first index page, as a PDF, with `actions` applied to the draft first. */
  bookFront?(product: AuthoritiesProduct, actions: AuthoritiesAction[], signal?: AbortSignal): Promise<Blob>;
  build(product: AuthoritiesProduct, progress?: (message: string) => void,
    signal?: AbortSignal): Promise<{
    product: AuthoritiesProduct; receipt: AuthoritiesBuildReceipt; notice?: string;
  }>;
  download(documentId: string, versionId: string): Promise<Blob>;
  /** Checks the draft's quotations against their sources, PDFs attached for its authorities included:
   *  the quote check's result. `options` go to the runtime's "quote-check" with the draft (an app's own choices,
   *  such as allCitations, quoteContext, quotations or excludedProviders). */
  checkQuotes?(product: AuthoritiesProduct, progress?: (message: string) => void, signal?: AbortSignal,
    options?: Record<string, unknown>): Promise<unknown>;
  pickFiles?(options: AuthoritiesFilePick): Promise<AuthoritiesFile[]>;
  inspectDraft(draft: AuthoritiesProduct): Promise<AuthoritiesDraftInspection>;
  relinkSource?(id: string, role: string): Promise<AuthoritiesProduct>;
  /** Call from a click: the browser only asks for file access during a user gesture. */
  requestSourceAccess?(draft: AuthoritiesProduct): Promise<boolean>;
  attachBookPdf?(id: string, slot: AuthoritiesBookSlot, selected: AuthoritiesFile): Promise<AuthoritiesProduct>;
  attachLibraryPdf?(id: string, document: Document, target: AuthoritiesLibraryPdfTarget): Promise<AuthoritiesProduct>;
  /** The draft's title changed. */
  rename(id: string, title: string): Promise<AuthoritiesProduct>;
  readSource?(draft: AuthoritiesProduct, role: string, signal?: AbortSignal): Promise<Blob>;
  readSourceText?(draft: AuthoritiesProduct, role: string, signal?: AbortSignal, pages?: number[]): Promise<PdfRecognizedText>;
  /** Where each quotation stands in a source PDF as the engine reads it: its page (from 1) and rectangles, or null. */
  sourceQuotes?(draft: AuthoritiesProduct, role: string, quotes: string[], signal?: AbortSignal): Promise<Array<number | null>>;
  sourceOcr?: AuthoritiesOcrPort;
  outputFolder?: OutputFolderPort;
  offlineLegalData?: OfflineLegalDataPort;
  /** Deletes all the page keeps in this browser (clearStandaloneData). */
  clearData?(): Promise<void>;
  /** The filing contact kept for the user: a cover without one starts from it, and a cover's is kept. */
  filingContact?: { get(): Promise<FilingContact>; save(contact: FilingContact): Promise<void> };
}
