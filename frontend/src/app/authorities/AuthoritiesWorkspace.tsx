import { CitationReview, noteLabels, pinpointEdit, placedPins } from "./CitationReview";
import { QuotationReview, type Finding } from "./QuotationFinding";
import { StepProgress } from "./StepSection";
import { ChevronRight, FilePlus2, Plus, Settings2 } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode } from "react";
import { toValue, useMachine } from "@/app/lib/useMachine";
import { WorkspaceHeader } from "@/app/components/shared/WorkspaceHeader";
import type { Document } from "@/app/lib/api/documents";
import { Button } from "@/app/components/ui/button";
import { TabList } from "@/app/components/ui/tabs";
import { downloadBlob } from "@/app/lib/download";
import { cn } from "@/app/lib/utils";
import type { WorkProductFocus, WorkProductMetadata, WorkProductRefresh } from "@/app/lib/workProducts";
import { Sources, type BookFiles } from "./AuthoritySources";
import { SourceChoices, type Remembered } from "./ImportWizard";
import { openPdfAhead } from "@/app/components/shared/views/PdfCanvas";
import { scannedPdfs, useSourceOcr } from "./sourceOcr";
import type { AuthoritiesBookSlot, AuthoritiesFile, AuthoritiesHost, AuthoritiesSourceIssue } from "./host";
import type { AuthoritiesAction, AuthoritiesBuildReceipt, AuthoritiesBuildSettings, AuthoritiesProduct,
  AuthoritiesDiscrepancy, AuthoritiesDiscrepancyRequest, AuthorityIdentity } from "./types";
import { authorityProcedure } from "../../../../shared/authorities-order.mjs";
import { canonicalJson } from "../../../../shared/canonical-json.mjs";
import { AuthoritiesHighlights } from "./AuthoritiesHighlightEditor";
import { BuildPanel, type ActionHandler } from "./BuildPanel";
import { useSourceCopies } from "./sourceCopies";
import { useSourceGathering, type GatherWork } from "./useSourceGathering";
import { AutomaticStart, DraftsPanel, Loading, ManualStart, Status } from "./WorkspaceStart";
import {
  activeStep, allFindings, authorityName, bookPreferences, changedSettings, discrepancyKey, draftMode, errorText, FRAME,
  lastDraftKey, loadPreferences, metadata, missingSources, nextViewedStep, NO_SOURCE_ISSUES, NO_TABS,
  orderedOccurrences, PREFERENCES, previewEdit, reachedStep, relinkable, sourceIssueKey, spanOverlap, STEP_PROGRESS,
  STEPS, TABS, type Step, type ViewedStep, type WorkspaceTab,
} from "./workspaceHelpers";
import { NO_DIALOG, WorkspaceModals, type AuthoritiesDocumentPickerProps, type Dialog, type LibraryPicker,
  type PendingImport, type SourcePreview } from "./WorkspaceModals";
export type { AuthoritiesDocumentPickerProps };

type UndoStep = { undo: AuthoritiesAction[]; redo: AuthoritiesAction[]; target: string; from?: string };
function undoStep(before: AuthoritiesProduct, after: AuthoritiesProduct, action: AuthoritiesAction): UndoStep | null {
  const occurrenceId = "occurrenceId" in action ? action.occurrenceId : "";
  const was = occurrenceId ? before.state.occurrences[occurrenceId] : undefined;
  const step = (undo: AuthoritiesAction[], target = occurrenceId): UndoStep => ({ undo, redo: [action], target });
  if (action.type === "remove-occurrence" || action.type === "restore-occurrence")
    return step([{ type: action.type === "remove-occurrence" ? "restore-occurrence" : "remove-occurrence", occurrenceId }]);
  if (action.type === "add-occurrence") {
    const id = after.state.units.find(({ id }) => id === action.unitId)?.occurrenceIds.find((id) => !before.state.occurrences[id]);
    return id ? { undo: [{ type: "remove-occurrence", occurrenceId: id }], redo: [{ type: "restore-occurrence", occurrenceId: id }], target: id } : null;
  }
  if (action.type === "set-pinpoints" && was)
    return step([{ type: "set-pinpoints", occurrenceId, pinpoints: pinpointEdit(placedPins(was)), manual: !!was.pinpointManual }]);
  if (action.type === "set-reference" && was)
    return step([{ type: "set-reference", occurrenceId, reference: was.reference }]);
  if (action.type !== "set-citation-range" || !was) return null;
  const unit = before.state.units.find(({ id }) => id === was.unitId);
  if (!unit) return null;
  const pieces = after.state.units.find(({ id }) => id === unit.id)!.occurrenceIds
    .filter((id) => !before.state.occurrences[id]).map((id) => after.state.occurrences[id]);
  return step([{ type: "set-citation-range", occurrenceId, start: was.start, end: was.end },
    ...unit.occurrenceIds.flatMap((id): AuthoritiesAction[] => {
      const other = before.state.occurrences[id];
      if (id === occurrenceId || !other || after.state.occurrences[id]) return [];
      const piece = pieces.find((item) => spanOverlap(item, other));
      return [piece ? { type: "set-citation-range", occurrenceId: piece.id, start: other.start, end: other.end }
        : { type: "add-occurrence", unitId: unit.id, start: other.start, end: other.end }];
    }),
    { type: "set-pinpoints", occurrenceId, pinpoints: pinpointEdit(placedPins(was)), manual: !!was.pinpointManual }]);
}

const NO_WORK: GatherWork = { kind: "idle" };
const working = (label: string): GatherWork => ({ kind: "working", label });
type DiscrepancyHandler = (finding: Finding, action: AuthoritiesDiscrepancyRequest, done: () => void) => void;

/** Another app made of this workspace (the ALR Quote Verifier): its name, look, the steps it shows,
 *  the settings every document starts with (the import's choices are then not asked), and its own
 *  last step and settings in place of the book's. */
export type AuthoritiesApp = {
  className: string;
  steps: Partial<Record<Step, string>>;
  build: (props: { draft: AuthoritiesProduct; busy: boolean;
    onDownload: (documentId: string, versionId: string, filename: string) => void;
    onBuilt: (next: AuthoritiesProduct) => void; onError: (message: string) => void }) => ReactNode;
  close?: () => void;
  embedded?: { stage: Step; onNext?: () => void; finding?: boolean };
  review?: false;
  sourceSettings?: Partial<Pick<AuthoritiesBuildSettings, "sourceMode" | "scannedPdfPolicy">>;
  citedIn?: ReadonlyMap<string, string>;
};

function unreadableLocalFiles(draft: AuthoritiesProduct | undefined, sourceIssues: Record<string, AuthoritiesSourceIssue>, canRequest: boolean) {
  if (!draft || !canRequest) return [];
  return Object.entries(sourceIssues).filter(([, issue]) => relinkable(issue)).flatMap(([role]) => {
    const input = draft.state.bindings[role];
    return input?.kind === "local-file" ? [{ role, name: input.lastSeen.name }] : [];
  });
}

function workspaceBusyText(stepOperation: string, building: boolean, pendingImport: boolean, operation: string) {
  if (stepOperation) return "";
  if (building) return "Building outputs";
  if (pendingImport) return "Finding citations";
  return operation || "Updating authorities";
}

function draftReviewStatus(hasResult: boolean, reviewKey: string, app: boolean, gathered: boolean, phase: string) {
  if (hasResult) return "done" as const;
  if (reviewKey || (!app && !gathered)) return "running" as const;
  return phase === "failed" ? "failed" as const : "unavailable" as const;
}

function AuthoritiesHeaderBar({ host, app, draft, tab, busy, locked, headerActions, onChangeTab, onNewDraft,
  onOpenSettings, onRename, onDuplicate, onDelete }: {
  host: AuthoritiesHost; app?: AuthoritiesApp; draft?: AuthoritiesProduct; tab: WorkspaceTab;
  busy: boolean; locked: boolean; headerActions?: ReactNode;
  onChangeTab: (next: WorkspaceTab) => void; onNewDraft: (forget?: boolean) => void;
  onOpenSettings: () => void; onRename: (title: string) => void; onDuplicate: () => void; onDelete: () => void;
}) {
  if (app?.embedded) return null;
  const headerControls = app?.close ? headerActions : <><TabList value={tab} onValueChange={onChangeTab} options={TABS}
    ariaLabel="Authorities sections" variant="dock" panelId="authorities-panel"
    className="min-h-0 border-0 bg-transparent px-0 py-0 sm:px-0 max-[22rem]:[&_.tab-list]:justify-between max-[22rem]:[&_.tab-list]:gap-0 max-[22rem]:[&_[role=tab]]:px-1" /><Button
    type="button" variant="outline" className="h-9 border-gray-400" disabled={!draft || busy || locked} title={draft ? undefined : "No draft is open"}
    onClick={() => onNewDraft()}><Plus /> New</Button>{headerActions}{host.outputFolder && <Button type="button"
      variant="outline" aria-label="Settings" className="h-9 w-9 shrink-0 border-gray-400 px-0 sm:w-auto sm:px-4"
      disabled={busy || locked} onClick={onOpenSettings}>
      <Settings2 /><span className="hidden sm:inline">Settings</span></Button>}</>;
  const frameClass = host.mode === "standalone" ? FRAME : undefined;
  return draft ? <WorkspaceHeader className={frameClass} current={draft} busy={busy || locked} itemLabel="authorities draft"
    onBack={app?.close ?? (() => onNewDraft(false))} onRename={onRename} onDuplicate={onDuplicate} onDelete={onDelete}
    headerActions={headerControls} />
    : <WorkspaceHeader className={frameClass} title="Authorities" headerActions={headerControls} />;
}

function pendingImportActions(state: AuthoritiesProduct["state"], actions: AuthoritiesAction[]): AuthoritiesAction[] {
  return actions.flatMap((action): AuthoritiesAction[] => {
    if (action.type !== "set-settings") return [action];
    const settings = changedSettings(state, action.settings);
    return Object.keys(settings).length ? [{ ...action, settings }] : [];
  });
}

function StepActionBar({ statusLine, host, importedRole, importedIssue, briefMoved, busy, gather, work, stepOperation,
  stepError, stepNext }: {
  statusLine: ReactNode; host: AuthoritiesHost; importedRole?: string; importedIssue?: AuthoritiesSourceIssue;
  briefMoved: boolean; busy: boolean; gather: ReturnType<typeof useSourceGathering>; work: GatherWork;
  stepOperation: string; stepError: string; stepNext?: () => void;
}) {
  return <>{statusLine}
    {importedRole && host.relinkSource && (relinkable(importedIssue) || briefMoved) && <Button type="button"
      variant="outline" className="h-9 border-gray-400" disabled={busy}
      onClick={() => gather.relinkSource(importedRole)}><FilePlus2 />
      {briefMoved ? "Reconnect" : "Allow file access"}</Button>}
    <StepProgress label={(work.kind === "searching" && work.note) || stepOperation} error={stepError} className="min-w-0" />
    <Button className={cn("h-9", !stepNext && "invisible")} aria-hidden={!stepNext || undefined}
      tabIndex={stepNext ? undefined : -1} disabled={busy || !stepNext}
      onClick={stepNext}>Next<ChevronRight /></Button></>;
}

type WorkspaceCtx = {
  host: AuthoritiesHost; app?: AuthoritiesApp; draft?: AuthoritiesProduct; shown?: AuthoritiesProduct;
  tab: WorkspaceTab; globalTab: boolean; busy: boolean; building: boolean; locked: boolean; headerActions?: ReactNode;
  drafts: WorkProductMetadata[]; draftsLoading: boolean; awaitingRestore: boolean; stepping: boolean; reviewing: boolean;
  reviewable: boolean; status: string; reviewError: string; error: string; message: string; busyText: string;
  importedRole?: string; importedIssue?: AuthoritiesSourceIssue; briefMoved: boolean; gather: ReturnType<typeof useSourceGathering>;
  work: GatherWork; stepOperation: string; stepError: string; stepNext?: () => void;
  stage: Step; steps: ReturnType<typeof workspaceStepMeta>["steps"]; citationsVisible: boolean; reviewed: string;
  citationsPanel: React.RefObject<HTMLElement | null>; occurrences: ReturnType<typeof orderedOccurrences>;
  authorities: AuthorityIdentity[]; authorityTabs: Map<string, string>; authorityGroups: Map<string, string>;
  authorityPlan: ReturnType<typeof authorityProcedure>; missingPdfs: AuthorityIdentity[];
  copies: ReturnType<typeof useSourceCopies>; sourceIssues: Record<string, AuthoritiesSourceIssue>;
  sourceAccessVersion: number; sourceLabel: string; convertsWord?: boolean; jurisdictionOrder: string[];
  buildLinks?: { draftId: string; revision: number; warnings: NonNullable<AuthoritiesBuildReceipt["linkWarnings"]> };
  bookFiles: BookFiles; ocr: ReturnType<typeof useSourceOcr>; scannedSources: ReturnType<typeof scannedPdfs>;
  selected?: ReturnType<typeof orderedOccurrences>[number]; findings: Finding[]; openFindings: Finding[];
  currentReview?: { id: string; key: string; items: AuthoritiesDiscrepancy[]; error: string };
  findingId: string; revealFinding: (node: HTMLDivElement | null) => void; revealed: number;
  notes: Map<string, string | undefined>; citationsCheck: ReturnType<typeof draftReviewStatus>;
  attachLibraryAvailable: boolean; libraryAvailable: boolean; manualTitle: string; setManualTitle: (title: string) => void;
  preferences: Remembered; setPreferences: (next: Remembered) => void;
  draftRef: React.MutableRefObject<AuthoritiesProduct | undefined>; dialog: Dialog; closeDialog: () => void;
  pendingImport?: PendingImport; importKey: number; cancelImport: () => void;
  finishImport: Parameters<typeof WorkspaceModals>[0]["finishImport"]; projectId?: string;
  LibraryPicker?: LibraryPicker; chooseLibrary: (document: Document) => void;
  accessOpen: boolean; unreadable: ReturnType<typeof unreadableLocalFiles>; accessPrompt?: { draftId: string; denied: boolean };
  setAccessPrompt: React.Dispatch<React.SetStateAction<{ draftId: string; denied: boolean } | undefined>>;
  requestSourceAccess: () => Promise<void>; setDrafts: React.Dispatch<React.SetStateAction<WorkProductMetadata[]>>;
  changeTab: (next: WorkspaceTab) => void; newDraft: (forget?: boolean) => void;
  openSource: (role: string, quote?: string) => void; openFinding: (id: string) => void;
  resolveDiscrepancy: DiscrepancyHandler; viewStep: (value: Step) => void; act: ActionHandler;
  adopt: (next?: AuthoritiesProduct, navigate?: boolean, preserveTab?: boolean) => boolean;
  pickFiles: (multiple: boolean, accept: "source" | "pdf", done: (files: AuthoritiesFile[]) => void) => Promise<void>;
  setDialog: (next: Dialog) => void; setSelectedId: (id: string) => void;
  setFailure: (next: { text: string; inStep?: boolean } | undefined) => void;
  setFindingId: (id: string) => void; build: () => Promise<void>; doing: <T>(label: string, task: () => Promise<T>) => Promise<T>;
  travel: (back: boolean) => boolean; onFocusChange?: (focus?: WorkProductFocus) => void;
  queueFile: (selected?: AuthoritiesFile) => void;
  run: <T>(operationFn: () => Promise<T>, done: (value: T) => void, success?: string, started?: GatherWork) => Promise<void>;
  abortBuilding: () => void;
};
type DraftCtx = WorkspaceCtx & { draft: AuthoritiesProduct; shown: AuthoritiesProduct };

function WorkspaceStartView({ ctx }: { ctx: WorkspaceCtx }) {
  const { tab, host, manualTitle, setManualTitle, preferences, setPreferences, jurisdictionOrder,
    busy, attachLibraryAvailable, libraryAvailable, sourceLabel, pickFiles, queueFile, gather, setDialog } = ctx;
  if (tab === "drafts") return null;
  if (tab === "manual") {
    return <ManualStart title={manualTitle} busy={busy} onTitle={setManualTitle}
      preferences={bookPreferences(preferences)} onPreferences={setPreferences} jurisdictionOrder={jurisdictionOrder}
      onPick={host.pickFiles ? () => void pickFiles(true, "pdf", gather.appendManual) : undefined}
      onLibrary={attachLibraryAvailable ? () => setDialog({ kind: "library", target: { kind: "manual" } }) : undefined}
      sourceLabel={sourceLabel} onFiles={(files) => gather.appendManual(files.map((file) => ({ file })))} />;
  }
  return <AutomaticStart busy={busy}
    onPick={host.pickFiles ? () => void pickFiles(false, "source", (files) => queueFile(files[0])) : undefined}
    onFile={(file) => queueFile(file && { file })}
    onLibrary={libraryAvailable ? () => setDialog({ kind: "library", target: { kind: "import" } }) : undefined}
    sourceLabel={sourceLabel} />;
}

function DraftStepBody({ ctx, sourceSettings, download }: {
  ctx: DraftCtx; sourceSettings: ReactNode; download: (documentId: string, versionId: string, filename: string) => void;
}) {
  const { host, app, draft, shown, stage, reviewing, occurrences, authorities, authorityTabs, authorityGroups,
    authorityPlan, missingPdfs, copies, sourceIssues, sourceLabel, busy, building, message, convertsWord,
    jurisdictionOrder, buildLinks, bookFiles, gather, ocr, scannedSources, attachLibraryAvailable, openSource,
    act, adopt, pickFiles, setDialog, setFailure, build, abortBuilding } = ctx;
  if (reviewing) return null;
  const manual = draft.state.import.kind === "manual";
  return <div className="mx-auto max-w-[56rem] [&>*:first-child]:mt-2">
    {stage === "sources" && <><Sources key={draft.id} draft={shown} occurrences={occurrences} finding={gather.finding || !!app?.embedded?.finding}
      citedIn={app?.citedIn} ocr={ocr} settings={sourceSettings} authorities={authorities} tabs={app ? NO_TABS : authorityTabs}
      groups={authorityGroups} busy={busy} sourceIssues={sourceIssues} copies={copies} sourceLabel={sourceLabel}
      watchedFolder={gather.watchedFolder} onAction={act} onEditIdentity={(authority) => setDialog({ kind: "edit", authority })}
      onRetrySource={gather.retryPublisherSource} onOpenSource={host.readSource ? openSource : undefined}
      onAdd={() => setDialog({ kind: "add" })} onAttach={(id, file) => gather.attach(id, file && { file })}
      onRelink={gather.relinkSource} onWatchFolder={() => void gather.watchFolder()}
      onPick={host.pickFiles ? (id) => void pickFiles(false, "pdf", (files) => gather.attach(id, files[0])) : undefined}
      onLibrary={attachLibraryAvailable ? (authorityId) => setDialog({ kind: "library", target: { kind: "authority", authorityId } }) : undefined}
      {...(manual ? { onPickMany: host.pickFiles ? () => void pickFiles(true, "pdf", gather.appendManual) : undefined,
        onLibraryAdd: attachLibraryAvailable ? () => setDialog({ kind: "library", target: { kind: "manual" } }) : undefined,
        onFiles: (files) => gather.appendManual(files.map((file) => ({ file }))) } : {})} />
      {host.recognitionAvailable === false && scannedSources.length > 0 &&
        <p className="mt-3 text-sm text-gray-700">Text recognition isn’t available here, so scanned pages stay as images.</p>}</>}
    {stage === "highlights" && <AuthoritiesHighlights key={draft.id} product={draft}
      tabs={authorityTabs} busy={busy} host={host} ocr={ocr} onAction={act} onSaved={adopt} />}
    {stage === "build" && (app ? app.build({ draft: shown, busy, onDownload: download, onBuilt: (next) => adopt(next),
      onError: (text) => setFailure({ text }) }) : <BuildPanel host={host} draft={shown} busy={busy} building={building}
      tabs={authorityPlan.filter(({ tab }) => tab !== "Not reproduced").length}
      missing={missingPdfs.length} finding={gather.finding} onReview={() => setDialog({ kind: "missing", before: "review" })}
      progress={building ? message : ""} convertsWord={convertsWord} jurisdictionOrder={jurisdictionOrder}
      linkWarnings={buildLinks?.draftId === draft.id && buildLinks.revision === draft.revision ? buildLinks.warnings : undefined}
      onAction={act} sourceIssues={sourceIssues} onRelink={gather.relinkSource} files={bookFiles} sourceLabel={sourceLabel}
      onBuild={() => void build()} onCancel={abortBuilding} onDownload={download} />)}
  </div>;
}

function ReviewSections({ ctx, openFindingSource }: {
  ctx: DraftCtx; openFindingSource?: (finding: AuthoritiesDiscrepancy) => void;
}) {
  const { host, app, draft, shown, reviewing, citationsVisible, reviewed, citationsPanel, sourceAccessVersion,
    occurrences, selected, authorities, findings, citationsCheck, busy, setSelectedId, act, travel, revealed,
    onFocusChange, openFinding, findingId, revealFinding, currentReview, openFindings, notes, error,
    resolveDiscrepancy, setFindingId } = ctx;
  const reviewable = draft.state.import.kind === "document";
  return <>
    {reviewable && (reviewed === draft.id || reviewing) && <div inert={!citationsVisible} aria-hidden={!citationsVisible || undefined}
      className={citationsVisible ? undefined : "h-0 overflow-clip"}><section ref={citationsPanel} tabIndex={-1} aria-label="Citations"
      className={cn("@container overflow-hidden rounded-xl border border-gray-300 bg-white shadow-sm", !citationsVisible && "[content-visibility:hidden]")}>
      <CitationReview product={shown} host={host} sourceVersion={sourceAccessVersion} occurrences={occurrences}
        selected={selected} authorities={authorities} discrepancies={findings} check={citationsCheck} hidden={!citationsVisible}
        busy={busy} onSelect={setSelectedId} onAction={act} onHistory={travel} reveal={revealed}
        review={app?.review !== false} onFocusChange={onFocusChange} onReview={openFinding} />
    </section></div>}
    {reviewing && findingId && <div ref={revealFinding}>
      <QuotationReview items={currentReview ? openFindings : undefined} checked={currentReview?.key}
        note={(id) => notes.get(String(id)) ?? String(id)} currentId={findingId}
        sourceName={(id) => { const a = draft.state.authorities[id]; return a ? [a.name, a.citation].filter(Boolean).join(", ") : ""; }}
        busy={busy || !currentReview} error={error || currentReview?.error} onSelect={openFinding}
        onOpenSource={openFindingSource}
        onResolve={host.resolveDiscrepancy ? resolveDiscrepancy : undefined}
        onUndo={host.resolveDiscrepancy ? (finding, done) => resolveDiscrepancy(finding, "reopen", done) : undefined}
        onDone={() => setFindingId("")} /></div>}
  </>;
}

function DraftStepView({ ctx, sourceSettings, stepActions }: {
  ctx: DraftCtx; sourceSettings: ReactNode; stepActions: ReactNode;
}) {
  const { host, app, draft, globalTab: hidden, stage, steps, viewStep, openSource, setFailure } = ctx;
  const download = (documentId: string, versionId: string, filename: string) => {
    void host.download(documentId, versionId).then((blob) => downloadBlob(blob, filename))
      .catch((caught) => setFailure({ text: errorText(caught) }));
  };
  const openFindingSource = host.readSource ? (finding: AuthoritiesDiscrepancy) => {
    const src = draft.state.authorities[finding.authorityId]?.source;
    const role = src?.kind === "attached" ? src.sources[0]?.bindingRole : undefined;
    if (role) openSource(role, (finding.found ?? finding.cited).text);
  } : undefined;
  return <div hidden={hidden} inert={hidden || undefined} className={hidden ? "hidden" : undefined}>
    {app?.embedded ? <div className="flex min-h-9 items-center justify-end gap-3">{stepActions}</div>
      : <TabList value={stage} onValueChange={viewStep} options={steps} ariaLabel="Book steps" variant="subtab" panelId="authorities-step"
          className="gap-3 [&_[role=tab]]:text-sm [&_.tab-list]:w-[min(40rem,60%)] [&_.tab-list]:flex-none [&>[data-tabs-actions]]:min-h-9 [&>[data-tabs-actions]]:min-w-0 [&>[data-tabs-actions]]:flex-1 [&>[data-tabs-actions]]:justify-end"
          actions={stepActions} />}
    <div id="authorities-step" role={app?.embedded ? "region" : "tabpanel"} className="flow-root [&>*:first-child]:mt-2"
      {...app?.embedded ? { "aria-label": app.steps[stage] ?? stage }
        : { "aria-labelledby": `authorities-step-tab-${steps.findIndex(({ value }) => value === stage)}` }}>
      <DraftStepBody ctx={ctx} sourceSettings={sourceSettings} download={download} />
      <ReviewSections ctx={ctx} openFindingSource={openFindingSource} />
    </div>
  </div>;
}

function useWorkspaceLifecycle({ host, draft, draftRef, preview, busy, projectId, requested, initialNewDraft, restoredScope,
  setRestoredScope, load, newDraft, adopt, setDrafts, setDraftsLoading, setFailure, setWordToPdf,
  setReview, tabRef, latestWork, reviewRequest, ocr, refreshToken,
  onDraftChange, onInitialConsumed, preferences, appReviewOff }: {
  host: AuthoritiesHost; draft?: AuthoritiesProduct; draftRef: React.MutableRefObject<AuthoritiesProduct | undefined>;
  preview?: AuthoritiesProduct; busy: boolean; projectId?: string; requested: string; initialNewDraft: boolean;
  restoredScope: string; setRestoredScope: (scope: string) => void;
  load: (id: string, preserveTab?: boolean, remembered?: boolean) => Promise<void>;
  newDraft: (forget?: boolean) => void;
  adopt: (next?: AuthoritiesProduct, navigate?: boolean, preserveTab?: boolean) => boolean;
  setDrafts: React.Dispatch<React.SetStateAction<WorkProductMetadata[]>>;
  setDraftsLoading: React.Dispatch<React.SetStateAction<boolean>>;
  setFailure: React.Dispatch<React.SetStateAction<{ text: string; inStep?: boolean } | undefined>>;
  setWordToPdf: React.Dispatch<React.SetStateAction<{ host: AuthoritiesHost; value: boolean } | undefined>>;
  setReview: React.Dispatch<React.SetStateAction<{ id: string; key: string; items: AuthoritiesDiscrepancy[]; error: string } | undefined>>;
  tabRef: React.MutableRefObject<WorkspaceTab>; latestWork: React.MutableRefObject<GatherWork>;
  reviewRequest: React.MutableRefObject<AbortController | null>; ocr: ReturnType<typeof useSourceOcr>;
  refreshToken?: WorkProductRefresh;
  onDraftChange?: (draft: AuthoritiesProduct | undefined, synced: boolean) => void;
  onInitialConsumed?: () => void; preferences: Remembered; appReviewOff: boolean;
}) {
  const draftId = draft?.id;
  const wordBrief = draft?.state.import.kind === "document" && draft.state.import.fileType === "docx";
  useEffect(() => {
    if (!wordBrief) return;
    let active = true;
    void host.wordToPdf?.().then((value) => active && setWordToPdf({ host, value })).catch(() => undefined);
    return () => { active = false; };
  }, [host, wordBrief, setWordToPdf]);

  useEffect(() => {
    let active = true;
    setDraftsLoading(true);
    const listed = host.drafts.listMetadata
      ? host.drafts.listMetadata("authorities", projectId)
      : host.drafts.list<AuthoritiesProduct["state"]>("authorities", projectId).then((items) => items.map(metadata));
    void listed.then((items) => active && setDrafts(items))
      .catch((caught) => active && setFailure({ text: errorText(caught) }))
      .finally(() => active && setDraftsLoading(false));
    return () => { active = false; };
  }, [projectId, host, setDrafts, setDraftsLoading, setFailure]);

  useEffect(() => {
    if (!initialNewDraft) return;
    newDraft(); setRestoredScope(projectId ?? "local"); onInitialConsumed?.();
  }, [initialNewDraft, newDraft, projectId, setRestoredScope, onInitialConsumed]);

  useEffect(() => {
    const scope = projectId ?? "local";
    if (restoredScope === scope || draftRef.current) return;
    const id = requested ? "" : localStorage.getItem(lastDraftKey(projectId, host.mode));
    if (!id) { setRestoredScope(scope); return; }
    void load(id, false, true).finally(() => setRestoredScope(scope));
  }, [projectId, requested, restoredScope, load, host.mode, draftRef, setRestoredScope]);

  useEffect(() => {
    if (requested === (draftRef.current?.id ?? "")) return;
    if (!requested) { adopt(undefined, true); return; }
    void load(requested, tabRef.current === "drafts");
  }, [requested, projectId, adopt, load, draftRef, tabRef]);

  useEffect(() => { onDraftChange?.(draft, !!draft && !busy && !preview); }, [draft, busy, preview, onDraftChange]);
  useEffect(() => localStorage.setItem(PREFERENCES, JSON.stringify(preferences)), [preferences]);
  useEffect(() => () => {
    const running = latestWork.current;
    if (running.kind === "searching" || running.kind === "building") running.request.abort();
    reviewRequest.current?.abort();
  }, [latestWork, reviewRequest]);

  const [idle, setIdle] = useState<AuthoritiesProduct>();
  useEffect(() => {
    if (!draft || preview || idle === draft) return;
    if (idle?.id !== draft.id) { setIdle(draft); return; }
    const timer = setTimeout(() => setIdle(draft), 1500);
    return () => clearTimeout(timer);
  }, [draft, preview, idle]);
  const settled = idle && idle.id === draftId ? idle : undefined;
  const citationKey = useMemo(() => settled ? canonicalJson([
    settled.state.authorityOrder.map(id => {
      const { citation, excluded, locators } = settled.state.authorities[id];
      return [id, citation, excluded, locators];
    }), Object.values(settled.state.occurrences).flatMap(({ authorityId, reference, pinpoints }) =>
      authorityId || reference ? [[authorityId, reference, pinpoints]] : []), settled.state.settings.sourceMode,
  ]) : "", [settled]);
  const scannedSources = useMemo(() => settled ? scannedPdfs(settled) : [], [settled]);
  const { tracked: ocrTracked, begin: beginOcr } = ocr;
  useEffect(() => {
    if (draft?.state.settings.scannedPdfPolicy === "page-margin") return;
    const pending = scannedSources.filter(file => {
      const prior = ocrTracked[file.role];
      return prior?.sourceSha256 !== file.sourceSha256 ||
        (!["paused", "cancelled", "failed"].includes(prior.state) && prior.demand !== file.demand);
    });
    if (pending.length) void beginOcr(pending);
  }, [scannedSources, draft?.state.settings.scannedPdfPolicy, ocrTracked, beginOcr]);

  const reviewKey = useMemo(() => discrepancyKey(settled), [settled]);
  useEffect(() => {
    reviewRequest.current?.abort();
    if (!draftId || !host.review || !reviewKey || appReviewOff) return;
    const request = new AbortController(); reviewRequest.current = request;
    const id = draftId, key = reviewKey;
    void host.review(id, request.signal).then((items) => {
      if (!request.signal.aborted) setReview({ id, key, items, error: "" });
    }).catch((caught) => {
      if (!request.signal.aborted && (caught as { name?: string })?.name !== "AbortError")
        setReview({ id, key, items: [], error: `Source check unavailable. ${errorText(caught)}` });
    }).finally(() => { if (reviewRequest.current === request) reviewRequest.current = null; });
    return () => request.abort();
  }, [draftId, reviewKey, host, appReviewOff, reviewRequest, setReview]);

  useEffect(() => {
    const current = draftRef.current;
    if (draftId && refreshToken?.id === draftId && current && current.revision < refreshToken.revision)
      void host.drafts.get<AuthoritiesProduct["state"]>(current.id).then((next) => adopt(next),
        (caught) => setFailure({ text: errorText(caught) }));
  }, [draftId, refreshToken, host, adopt, draftRef, setFailure]);

  return { settled, citationKey, scannedSources, reviewKey };
}

function useDraftInspection({ host, draftId, draftRef, sourceKey, sourceAccessVersion, refreshToken, inspectionRequest,
  relinked, setSourceIssueState, adoptSourceWrite, relinkAdopted, setFailure }: {
  host: AuthoritiesHost; draftId?: string; draftRef: React.MutableRefObject<AuthoritiesProduct | undefined>;
  sourceKey: string; sourceAccessVersion: number; refreshToken?: WorkProductRefresh;
  inspectionRequest: React.MutableRefObject<number>; relinked: React.MutableRefObject<Set<string>>;
  setSourceIssueState: React.Dispatch<React.SetStateAction<{ draftId: string; sourceKey: string; issues: Record<string, AuthoritiesSourceIssue> }>>;
  adoptSourceWrite: (next: AuthoritiesProduct) => boolean;
  relinkAdopted: (next: AuthoritiesProduct, role: string) => void;
  setFailure: React.Dispatch<React.SetStateAction<{ text: string; inStep?: boolean } | undefined>>;
}) {
  const relinkChanged = useEffectEvent((id: string, role: string) => host.relinkSource!(id, role)
    .then((next) => relinkAdopted(next, role)).catch((caught) => setFailure({ text: errorText(caught) })));

  useEffect(() => {
    let active = true;
    const current = draftRef.current;
    if (!current || current.id !== draftId) return () => { active = false; };
    const request = ++inspectionRequest.current;
    void host.inspectDraft(current).then((inspection) => {
      if (!active || request !== inspectionRequest.current) return;
      setSourceIssueState({ draftId: current.id, sourceKey: sourceIssueKey(current), issues: inspection.sourceIssues });
      const changed = Object.entries(inspection.sourceIssues).find(([role, issue]) =>
        issue.status === "changed" && !relinked.current.has(`${current.id}\0${role}`));
      if (changed && host.relinkSource) {
        relinked.current.add(`${current.id}\0${changed[0]}`);
        void relinkChanged(current.id, changed[0]);
      }
    }).catch((caught) => active && setFailure({ text: errorText(caught) }));
    return () => { active = false; };
  }, [draftId, sourceKey, sourceAccessVersion, refreshToken, host, draftRef, inspectionRequest, relinked, setFailure, setSourceIssueState]);

  useEffect(() => {
    const current = draftRef.current;
    if (!host.keptOriginals || !current || current.id !== draftId || !Object.values(current.state.authorities)
      .some(({ source, sourceVerificationUrl }) => sourceVerificationUrl && source.kind === "attached" &&
        source.sources.every(({ origin }) => origin === "reconstructed"))) return;
    void host.keptOriginals!(current.id).then(adoptSourceWrite)
      .catch((caught) => setFailure({ text: errorText(caught) }));
  }, [draftId, host]); // eslint-disable-line react-hooks/exhaustive-deps
}

function useDraftEditing({ host, draftRef, saving, history, selectedRef, setPreview, setSelectedId, setHeld, setFailure, adopt }: {
  host: AuthoritiesHost; draftRef: React.MutableRefObject<AuthoritiesProduct | undefined>;
  saving: React.MutableRefObject<AuthoritiesAction[]>;
  history: React.MutableRefObject<{ done: UndoStep[]; undone: UndoStep[] }>;
  selectedRef: React.MutableRefObject<string | undefined>;
  setPreview: React.Dispatch<React.SetStateAction<AuthoritiesProduct | undefined>>;
  setSelectedId: (id: string) => void;
  setHeld: React.Dispatch<React.SetStateAction<{ changes: number; doing: string }>>;
  setFailure: React.Dispatch<React.SetStateAction<{ text: string; inStep?: boolean } | undefined>>;
  adopt: (next?: AuthoritiesProduct, navigate?: boolean, preserveTab?: boolean) => boolean;
}) {
  const applyPending = (base: AuthoritiesProduct) => saving.current.reduce((product, item) => previewEdit(product, item) ?? product, base);
  const carryOn = (action: AuthoritiesAction, before: AuthoritiesProduct, next: AuthoritiesProduct) => {
    const prior = "occurrenceId" in action ? before.state.occurrences[action.occurrenceId] : null;
    const unit = prior && next.state.units.find(({ id }) => id === prior.unitId);
    const items = unit?.occurrenceIds.flatMap((id) => next.state.occurrences[id] ? [next.state.occurrences[id]] : []) ?? [];
    const replacement = prior && (next.state.occurrences[prior.id] ??
      items.find(({ start, end }) => start <= prior.start && end >= prior.end));
    if (replacement) setSelectedId(replacement.id);
  };
  function change(action: AuthoritiesAction, done?: Parameters<ActionHandler>[1], failed?: () => void, replayed = false) {
    const targetId = draftRef.current?.id;
    if (!targetId) return;
    const viewNow = applyPending(draftRef.current!), view = previewEdit(viewNow, action);
    const blocking = !view && action.type !== "rename-authority";
    if (blocking) setHeld((current) => ({ ...current, changes: current.changes + 1 }));
    const from = selectedRef.current;
    if (view) {
      saving.current = [...saving.current, action];
      if (!replayed) {
        const step = undoStep(viewNow, view, action);
        if (step) { step.from = from; history.current = { done: [...history.current.done, step], undone: [] }; }
      }
      setPreview(view); carryOn(action, viewNow, view); void done?.(view);
    }
    const before = draftRef.current!;
    void host.act(targetId, action).then(async (next) => {
      if (view) saving.current = saving.current.filter((item) => item !== action);
      else if (!replayed) {
        const step = undoStep(before, next, action);
        if (step) { step.from = from; history.current = { done: [...history.current.done, step], undone: [] }; }
      }
      if (!adopt(next)) return;
      setFailure(undefined);
      if (!view) { carryOn(action, before, next); await done?.(next); }
    }, (caught) => {
      if (view) { saving.current = saving.current.filter((item) => item !== action); adopt(draftRef.current); }
      setFailure({ text: errorText(caught) }); failed?.();
    }).finally(() => { if (blocking) setHeld((held) => ({ ...held, changes: held.changes - 1 })); });
  }
  const travel = (back: boolean) => {
    const { done, undone } = history.current, step = (back ? done : undone).at(-1);
    if (!step || !draftRef.current) return false;
    history.current = back
      ? { done: done.slice(0, -1), undone: [...undone, step] }
      : { done: [...done, step], undone: undone.slice(0, -1) };
    const order = orderedOccurrences(applyPending(draftRef.current)).map(({ id }) => id);
    for (const action of back ? step.undo : step.redo) change(action, undefined, undefined, true);
    const now = new Set(orderedOccurrences(applyPending(draftRef.current)).map(({ id }) => id)), at = order.indexOf(step.target);
    setSelectedId([step.target, step.from, ...order.slice(at + 1), ...order.slice(0, Math.max(0, at)).reverse()]
      .find((id) => id && now.has(id)) ?? "");
    return true;
  };
  return { applyPending, change, travel };
}

function useImportAndBuild({ host, app, projectId, preferences, setPreferences, draftRef, importRequest, pendingImport,
  setPendingImport, closeDialog, setFailure, setMessage, setDrafts, newDraft, adopt, adoptSourceWrite, gather, run,
  setDialog, inspectionRequest, setSourceIssueState, setBuildLinks }: {
  host: AuthoritiesHost; app?: AuthoritiesApp; projectId?: string; preferences: Remembered;
  setPreferences: (value: Remembered) => void; draftRef: React.MutableRefObject<AuthoritiesProduct | undefined>;
  importRequest: React.MutableRefObject<number>; pendingImport?: PendingImport;
  setPendingImport: React.Dispatch<React.SetStateAction<PendingImport | undefined>>;
  closeDialog: () => void;
  setFailure: React.Dispatch<React.SetStateAction<{ text: string; inStep?: boolean } | undefined>>;
  setMessage: React.Dispatch<React.SetStateAction<string>>;
  setDrafts: React.Dispatch<React.SetStateAction<WorkProductMetadata[]>>;
  newDraft: (forget?: boolean) => void;
  adopt: (next?: AuthoritiesProduct, navigate?: boolean, preserveTab?: boolean) => boolean;
  adoptSourceWrite: (next: AuthoritiesProduct) => boolean;
  gather: ReturnType<typeof useSourceGathering>;
  run: <T>(operationFn: () => Promise<T>, done: (value: T) => void, success?: string, started?: GatherWork) => Promise<void>;
  setDialog: (next: Dialog) => void; inspectionRequest: React.MutableRefObject<number>;
  setSourceIssueState: React.Dispatch<React.SetStateAction<{ draftId: string; sourceKey: string; issues: Record<string, AuthoritiesSourceIssue> }>>;
  setBuildLinks: React.Dispatch<React.SetStateAction<{ draftId: string; revision: number; warnings: NonNullable<AuthoritiesBuildReceipt["linkWarnings"]> } | undefined>>;
}) {
  function startImport(source: NonNullable<Parameters<AuthoritiesHost["create"]>[0]["source"]>, name: string) {
    closeDialog(); setFailure(undefined); setMessage("");
    const request = ++importRequest.current, title = name.replace(/\.[^.]+$/u, "") || "Authorities";
    const staged = host.create({ source, title, projectId, settings: preferences }).then((next) => {
      if (request !== importRequest.current) { void host.drafts.remove(next.id).catch(() => undefined); return undefined; }
      adopt(next, true);
      if (app) gather.findSources();
      return next;
    }, (caught) => {
      if (request === importRequest.current) {
        if (app) setFailure({ text: errorText(caught) });
        else setPendingImport((current) => current && {
          file: current.file, staged: current.staged, stage: "failed", error: errorText(caught),
        });
      }
      return undefined;
    });
    if (!app) setPendingImport({ file: name, staged, stage: "reading" });
  }
  const queueFile = (selected?: AuthoritiesFile) => {
    if (!selected) return;
    if (/\.pdf$/iu.test(selected.file.name)) void openPdfAhead(selected.file).catch(() => undefined);
    startImport({ kind: "file", selected }, selected.file.name);
  };
  function cancelImport() {
    importRequest.current += 1; setPendingImport(undefined);
    const current = draftRef.current;
    if (!current) return;
    newDraft();
    setDrafts((items) => items.filter((item) => item.id !== current.id));
    void host.drafts.remove(current.id).catch(() => undefined);
  }
  function finishImport(actionsFor: (state: AuthoritiesProduct["state"]) => AuthoritiesAction[], chosen: Remembered,
    own: ReadonlyArray<readonly [AuthoritiesBookSlot, AuthoritiesFile]> = []) {
    const request = importRequest.current;
    setPendingImport((current) => current?.stage === "reading" ? { ...current, stage: "finishing" } : current);
    void pendingImport?.staged.then((created) => {
      if (!created || request !== importRequest.current) return;
      setPreferences(chosen); setPendingImport(undefined);
      const pending = draftRef.current ? pendingImportActions(draftRef.current.state, actionsFor(draftRef.current.state)) : [];
      if (!draftRef.current || (!pending.length && !own.length)) return;
      void run(async () => {
        let current = draftRef.current!;
        for (const action of pending) { current = await host.act(current.id, action); adopt(current); }
        for (const [slot, selected] of own) { current = await gather.writeBookFile(current.id, slot, selected); adoptSourceWrite(current); }
        return current;
      }, adopt);
    });
  }
  async function build(given?: AuthoritiesProduct, force = false) {
    if (!given && !draftRef.current) return;
    const request = new AbortController();
    void run(async () => {
      await gather.sourcesFound.current;
      const current = given ?? draftRef.current;
      if (!current) return null;
      const inspection = await host.inspectDraft(current);
      request.signal.throwIfAborted();
      setSourceIssueState({ draftId: current.id, sourceKey: sourceIssueKey(current), issues: inspection.sourceIssues });
      if (!force && missingSources(current, inspection.sourceIssues).length) {
        setDialog({ kind: "missing", before: "build" }); return null;
      }
      return host.build(current, setMessage, request.signal);
    }, (result) => {
      if (!result) return;
      const { product, notice, receipt } = result;
      inspectionRequest.current += 1;
      setSourceIssueState((current) => {
        const key = sourceIssueKey(product);
        return { draftId: product.id, sourceKey: key,
          issues: current.draftId === product.id && current.sourceKey === key ? current.issues : {} };
      });
      adopt(product); setMessage(notice || "");
      setBuildLinks({ draftId: product.id, revision: product.revision, warnings: receipt.linkWarnings ?? [] });
    }, "", { kind: "building", request });
  }
  return { startImport, queueFile, cancelImport, finishImport, build };
}

function workspaceSourceStatus(host: AuthoritiesHost, draft: AuthoritiesProduct | undefined, sourceKey: string,
  sourceIssueState: { draftId: string; sourceKey: string; issues: Record<string, AuthoritiesSourceIssue> },
  accessPrompt?: { draftId: string; denied: boolean }) {
  const sourceIssues = draft && sourceIssueState.draftId === draft.id && sourceIssueState.sourceKey === sourceKey
    ? sourceIssueState.issues : NO_SOURCE_ISSUES;
  const importedRole = draft?.state.import.kind === "document" ? draft.state.import.bindingRole : undefined;
  const importedIssue = importedRole ? sourceIssues[importedRole] : undefined;
  const unreadable = unreadableLocalFiles(draft, sourceIssues, !!host.requestSourceAccess);
  return {
    sourceIssues, importedRole, importedIssue, unreadable,
    briefMoved: importedIssue?.status === "missing" && importedIssue.reason === "deleted",
    accessOpen: !!draft && unreadable.length > 0 && (accessPrompt?.draftId !== draft.id || accessPrompt.denied),
  };
}

function workspaceUiStatus({ host, projectId, draft, sourceKey, sourceIssueState,
  accessPrompt, work, held, building, pendingImport, failure, error, message, reviewError, LibraryPicker, loading, requested, restoredScope, stage }: {
  host: AuthoritiesHost; projectId?: string; draft?: AuthoritiesProduct; sourceKey: string;
  sourceIssueState: { draftId: string; sourceKey: string; issues: Record<string, AuthoritiesSourceIssue> };
  accessPrompt?: { draftId: string; denied: boolean };
  work: GatherWork; held: { changes: number; doing: string }; building: boolean; pendingImport?: PendingImport;
  failure?: { text: string; inStep?: boolean }; error: string; message: string; reviewError: string;
  LibraryPicker?: LibraryPicker; loading: boolean; requested: string; restoredScope: string; stage: Step;
}) {
  const src = workspaceSourceStatus(host, draft, sourceKey, sourceIssueState, accessPrompt);
  const stepError = failure?.inStep ? failure.text : "";
  const operation = work.kind === "working" || work.kind === "searching" ? work.label : held.doing;
  const stepOperation = STEP_PROGRESS.has(operation) ? operation : "";
  const reviewable = !!draft && draft.state.import.kind === "document";
  const libraryAvailable = !!LibraryPicker;
  return {
    ...src, stepError, stepOperation, reviewable, libraryAvailable,
    status: (stepError ? "" : error) || message || reviewError,
    busyText: workspaceBusyText(stepOperation, building, !!pendingImport, operation),
    attachLibraryAvailable: libraryAvailable && !!host.attachLibraryPdf,
    sourceLabel: (draft?.projectId ?? projectId) ? "Project" : "Library",
    reviewing: reviewable && stage === "citations",
    awaitingRestore: loading || (!requested && !!localStorage.getItem(lastDraftKey(projectId, host.mode)) && restoredScope !== (projectId ?? "local")),
  };
}

function workspaceStepMeta({ app, draft, tab, reached, stage, reviewing, preview, findingId, gather, viewStep, advance }: {
  app?: AuthoritiesApp; draft?: AuthoritiesProduct; tab: WorkspaceTab; reached: Step; stage: Step;
  reviewing: boolean; preview?: AuthoritiesProduct; findingId: string;
  gather: ReturnType<typeof useSourceGathering>; viewStep: (value: Step) => void; advance: (next: Step) => void;
}) {
  const steps = STEPS.filter(({ value }) => (value !== "citations" || draft?.state.import.kind !== "manual") && (!app || value in app.steps))
    .map(step => ({
      ...step, label: app?.steps[step.value] ?? step.label,
      disabled: STEPS.findIndex(({ value }) => value === step.value) > STEPS.findIndex(({ value }) => value === reached),
    }));
  const stepNext = app?.embedded ? app.embedded.onNext : reviewing ? () => reached === "citations" || !!preview ? gather.findSources() : viewStep("sources")
    : stage === "sources" ? () => advance(app ? "build" : "highlights")
      : stage === "highlights" ? () => advance("build") : undefined;
  return {
    steps, stepNext,
    citationsVisible: reviewing && !findingId && tab !== "drafts",
    stepping: !!draft && tab !== "drafts",
  };
}

function workspaceDerivedCitations({ draft, preview, draftId, authorityPlan, review, currentReview, selectedId, appReviewOff }: {
  draft?: AuthoritiesProduct; preview?: AuthoritiesProduct; draftId?: string;
  authorityPlan: ReturnType<typeof authorityProcedure>;
  review?: { id: string; key: string; items: AuthoritiesDiscrepancy[]; error: string };
  currentReview?: { id: string; key: string; items: AuthoritiesDiscrepancy[]; error: string };
  selectedId: string; appReviewOff: boolean;
}) {
  const shown = preview ?? draft;
  const occurrences = orderedOccurrences(shown);
  const discrepancies = currentReview?.items ?? [];
  const quoteFindings = review && review.id === draftId ? review.items : [];
  const findings = allFindings(shown, appReviewOff ? [] : quoteFindings);
  const openFindings = allFindings(shown, discrepancies);
  const selected = occurrences.find(({ id }) => id === selectedId) ?? occurrences[0];
  const authorities = shown ? authorityPlan.map(({ id }) => shown.state.authorities[id]) : [];
  const authorityTabs = new Map(authorityPlan.map(({ id, tab }) => [id, tab]));
  const authorityGroups = new Map(authorityPlan.map(({ id, group }) => [id, group]));
  const units = shown?.state.units ?? [], labels = noteLabels(units);
  const notes = new Map(units.flatMap((unit) => unit.footnoteId === null ? [] : [[String(unit.footnoteId), labels.get(unit.id)]]));
  return { shown, occurrences, discrepancies, findings, openFindings, selected, authorities, authorityTabs, authorityGroups, notes };
}

function workspaceStepContext({ app, draft, viewedStep, review, reviewKey, globalTab }: {
  app?: AuthoritiesApp; draft?: AuthoritiesProduct; viewedStep?: ViewedStep;
  review?: { id: string; key: string; items: AuthoritiesDiscrepancy[]; error: string };
  reviewKey: string; globalTab: boolean;
}) {
  const reached = reachedStep(draft), stepKey = `${draft?.id}:${reached}`;
  const stage = activeStep(draft, viewedStep, app?.embedded?.stage);
  const currentReview = review && draft && review.id === draft.id && review.key === reviewKey ? review : undefined;
  const reviewError = !globalTab ? currentReview?.error || "" : "";
  return {
    reached, stepKey, stage, currentReview, reviewError,
    reviewOff: app?.review === false,
    embeddedFinding: app?.embedded?.finding,
  };
}

function useWorkspaceSideEffects({ draft, busy, reviewing, reviewed, setReviewed, appSourceSettings, selectedId, onFocusChange, act }: {
  draft?: AuthoritiesProduct; busy: boolean; reviewing: boolean; reviewed: string; setReviewed: (id: string) => void;
  appSourceSettings?: AuthoritiesApp["sourceSettings"]; selectedId?: string;
  onFocusChange?: (focus?: WorkProductFocus) => void; act: ActionHandler;
}) {
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  useEffect(() => { if (!selectedId) onFocusChange?.(); }, [selectedId, onFocusChange]);
  useEffect(() => {
    const fixed = appSourceSettings;
    if (draft && fixed && !busy && Object.entries(fixed).some(([key, value]) =>
      draft.state.settings[key as keyof typeof fixed] !== value)) act({ type: "set-settings", settings: fixed });
  }, [draft?.id, draft?.state.settings.sourceMode, draft?.state.settings.scannedPdfPolicy, busy, appSourceSettings]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (reviewing && draft && reviewed !== draft.id) setReviewed(draft.id); }, [reviewing, draft, reviewed, setReviewed]);
  return selectedRef;
}

function useWorkspaceActions({ host, draftRef, modeDrafts, dialog, inspectionRequest,
  findingId, findingTrigger, latestWork, gather, setTab, setFailure, setMessage, setDialog,
  setAccessPrompt, setSourceAccessVersion, setViewedStep, setFindingId, setRevealed, setSelectedId,
  stepKey, reached, adopt, load, newDraft, run, act, startImport, openFindings, findings, occurrences, attachLibraryAvailable }: {
  host: AuthoritiesHost;
  draftRef: React.MutableRefObject<AuthoritiesProduct | undefined>;
  modeDrafts: React.MutableRefObject<{ automatic?: string; manual?: string }>;
  dialog: Dialog; inspectionRequest: React.MutableRefObject<number>; findingId: string;
  findingTrigger: React.MutableRefObject<HTMLElement | null>;
  latestWork: React.MutableRefObject<GatherWork>; gather: ReturnType<typeof useSourceGathering>;
  setTab: (tab: WorkspaceTab) => void;
  setFailure: (next: { text: string; inStep?: boolean } | undefined) => void;
  setMessage: (text: string) => void; setDialog: React.Dispatch<React.SetStateAction<Dialog>>;
  setAccessPrompt: (next: { draftId: string; denied: boolean }) => void;
  setSourceAccessVersion: React.Dispatch<React.SetStateAction<number>>;
  setViewedStep: (next: ViewedStep | undefined) => void; setFindingId: (id: string) => void;
  setRevealed: React.Dispatch<React.SetStateAction<number>>; setSelectedId: (id: string) => void;
  stepKey: string; reached: Step;
  adopt: (next?: AuthoritiesProduct, navigate?: boolean, preserveTab?: boolean) => boolean;
  load: (id: string, preserveTab?: boolean, remembered?: boolean) => Promise<void>;
  newDraft: (forget?: boolean) => void;
  run: <T>(operationFn: () => Promise<T>, done: (value: T) => void, success?: string, started?: GatherWork) => Promise<void>;
  act: ActionHandler; startImport: (source: NonNullable<Parameters<AuthoritiesHost["create"]>[0]["source"]>, name: string) => void;
  openFindings: Finding[]; findings: Finding[]; occurrences: ReturnType<typeof orderedOccurrences>; attachLibraryAvailable: boolean;
}) {
  const closeDialog = () => setDialog(NO_DIALOG);
  async function requestSourceAccess() {
    const current = draftRef.current;
    if (!current || !host.requestSourceAccess) return;
    const granted = await host.requestSourceAccess(current).catch(() => false);
    setAccessPrompt({ draftId: current.id, denied: !granted });
    if (granted) { inspectionRequest.current += 1; setSourceAccessVersion((value) => value + 1); }
  }
  function changeTab(next: WorkspaceTab) {
    if (next === "automatic" || next === "manual") {
      const current = draftRef.current;
      if (!current || next !== draftMode(current)) {
        const target = modeDrafts.current[next];
        if (target) { adopt(undefined, true); void load(target); } else newDraft(false);
      }
    }
    setTab(next); setFailure(undefined); setMessage("");
  }
  const resolveDiscrepancy: DiscrepancyHandler = (finding, action, done) => {
    const id = draftRef.current?.id;
    if (!id || !host.resolveDiscrepancy) return;
    void run(() => host.resolveDiscrepancy!(id, { id: finding.id, action }), (next) => { adopt(next); done(); },
      "", working("Saving the decision"));
  };
  async function pickFiles(multiple: boolean, accept: "source" | "pdf", done: (files: AuthoritiesFile[]) => void) {
    try { done(await host.pickFiles?.({ multiple, accept }) ?? []); }
    catch (caught) { if ((caught as { name?: string })?.name !== "AbortError") setFailure({ text: errorText(caught) }); }
  }
  function chooseLibrary(document: Document) {
    if (dialog.kind !== "library") return;
    const { target } = dialog;
    closeDialog();
    if (target.kind === "import") startImport({ kind: "document", document }, document.filename);
    else if (target.kind === "manual") gather.appendManual([document]);
    else if (target.kind === "authority") gather.attach(target.authorityId, document);
    else gather.attachBookFiles(target.slot, [document]);
  }
  function openSource(role: string, quote?: string) {
    const current = draftRef.current;
    if (!current || !host.readSource) return;
    const authority = Object.values(current.state.authorities).find((item) =>
      item.source.kind === "attached" && item.source.sources.some((source) => source.bindingRole === role));
    const opened = {}, name = authority ? authorityName(authority) : current.title;
    const shownPreview = (change: Partial<SourcePreview>) =>
      setDialog((value) => value.kind === "preview" && value.opened === opened ? { ...value, ...change } : value);
    setDialog({ kind: "preview", opened, role, name, quote, pdf: { status: "reading" } });
    void host.readSource(current, role).then((blob) => blob.arrayBuffer()).then(
      (buffer) => shownPreview({ pdf: { status: "read", bytes: new Uint8Array(buffer) } }),
      (caught) => shownPreview({ pdf: { status: "failed", error: errorText(caught) } }));
    void host.readSourceText?.(current, role).then((recognizedText) => shownPreview({ recognizedText }), () => {});
  }
  const viewStep = (value: Step) => {
    const running = latestWork.current, movingTo = running.kind === "working" || running.kind === "searching" ? running.movingTo : undefined;
    setMessage(""); setViewedStep({ key: movingTo ? `${draftRef.current?.id}:${movingTo}` : stepKey, value });
  };
  const advance = (next: Step) => {
    if (STEPS.findIndex(({ value }) => value === next) <= STEPS.findIndex(({ value }) => value === reached)) viewStep(next);
    else { setMessage(""); setViewedStep({ key: stepKey, value: next }); act({ type: "set-stage", stage: next }, undefined, () => setViewedStep(undefined)); }
  };
  const openFinding = (id: string) => {
    if (!findingId) findingTrigger.current = document.activeElement as HTMLElement;
    setFindingId(id); setRevealed((count) => count + 1);
    const occurrence = [...openFindings, ...findings].find((finding) => finding.id === id)?.occurrenceId;
    if (occurrence && occurrences.some((item) => item.id === occurrence)) setSelectedId(occurrence);
  };
  const bookFiles: BookFiles = {
    onFiles: (slot, files) => gather.attachBookFiles(slot, files.map((file) => ({ file }))),
    onPick: host.pickFiles ? (slot) => void pickFiles(false, "pdf", (files) => gather.attachBookFiles(slot, files)) : undefined,
    onLibrary: attachLibraryAvailable ? (slot) => setDialog({ kind: "library", target: { kind: "book", slot } }) : undefined,
    onSelected: (slot, selected) => gather.attachBookFiles(slot, [selected]),
  };
  return { requestSourceAccess, changeTab, resolveDiscrepancy, pickFiles, chooseLibrary, openSource, viewStep, advance, openFinding, bookFiles };
}

function useWorkspaceDraftOps({ host, projectId, draftRef, openingRequest, saving, history, reviewRequest, inspectionRequest,
  latestWork, ocr, modeDrafts, setLoading, setDraft, setPreview, setViewedStep, setReview, setFindingId, setSelectedId,
  setFailure, setMessage, setBuildLinks, setTab, setManualTitle, setDrafts, setSourceAccessVersion, setWork, setHeld, closeDialog }: {
  host: AuthoritiesHost; projectId?: string;
  draftRef: React.MutableRefObject<AuthoritiesProduct | undefined>;
  openingRequest: React.MutableRefObject<number>;
  saving: React.MutableRefObject<AuthoritiesAction[]>;
  history: React.MutableRefObject<{ done: UndoStep[]; undone: UndoStep[] }>;
  reviewRequest: React.MutableRefObject<AbortController | null>;
  inspectionRequest: React.MutableRefObject<number>;
  latestWork: React.MutableRefObject<GatherWork>;
  ocr: ReturnType<typeof useSourceOcr>;
  modeDrafts: React.MutableRefObject<{ automatic?: string; manual?: string }>;
  setLoading: (value: boolean) => void;
  setDraft: (next: AuthoritiesProduct | undefined) => void;
  setPreview: (next: AuthoritiesProduct | undefined) => void;
  setViewedStep: React.Dispatch<React.SetStateAction<ViewedStep | undefined>>;
  setReview: (next: { id: string; key: string; items: AuthoritiesDiscrepancy[]; error: string } | undefined) => void;
  setFindingId: (id: string) => void; setSelectedId: (id: string) => void;
  setFailure: (next: { text: string; inStep?: boolean } | undefined) => void;
  setMessage: (text: string) => void;
  setBuildLinks: (next: { draftId: string; revision: number; warnings: NonNullable<AuthoritiesBuildReceipt["linkWarnings"]> } | undefined) => void;
  setTab: (tab: WorkspaceTab) => void; setManualTitle: (title: string) => void;
  setDrafts: React.Dispatch<React.SetStateAction<WorkProductMetadata[]>>;
  setSourceAccessVersion: React.Dispatch<React.SetStateAction<number>>;
  setWork: (next: GatherWork) => void;
  setHeld: React.Dispatch<React.SetStateAction<{ changes: number; doing: string }>>;
  closeDialog: () => void;
}) {
  const resetOcr = ocr.reset;
  const adopt = useCallback((next?: AuthoritiesProduct, navigate = false, preserveTab = false) => {
    const current = draftRef.current;
    if (!navigate && (!next || current?.id !== next.id || next.revision < current.revision)) return false;
    setViewedStep((prev) => nextViewedStep(prev, current, next, navigate));
    if (navigate) {
      saving.current = []; history.current = { done: [], undone: [] };
      reviewRequest.current?.abort(); reviewRequest.current = null; setReview(undefined); setFindingId("");
      const running = latestWork.current;
      if (running.kind === "searching") running.request.abort();
      resetOcr(); closeDialog();
      setSelectedId(orderedOccurrences(next)[0]?.id ?? "");
      setFailure(undefined); setMessage(""); setBuildLinks(undefined);
    }
    draftRef.current = next; setDraft(next);
    setPreview(next && saving.current.length
      ? saving.current.reduce((product, item) => previewEdit(product, item) ?? product, next) : undefined);
    if (next) {
      const mode = draftMode(next);
      modeDrafts.current[mode] = next.id;
      if (navigate && !preserveTab) setTab(mode);
      if (mode === "manual") setManualTitle(next.title);
      localStorage.setItem(lastDraftKey(projectId, host.mode), next.id);
      setDrafts((items) => [metadata(next), ...items.filter(({ id }) => id !== next.id)]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    }
    return true;
  }, [projectId, host.mode, resetOcr, latestWork]); // eslint-disable-line react-hooks/exhaustive-deps

  function adoptSourceWrite(next: AuthoritiesProduct) {
    if (!adopt(next)) return false;
    inspectionRequest.current += 1;
    setSourceAccessVersion((value) => value + 1);
    return true;
  }

  const load = useCallback(async (id: string, preserveTab = false, remembered = false) => {
    const request = ++openingRequest.current;
    if (!draftRef.current) setLoading(true);
    try {
      const next = await host.drafts.get<AuthoritiesProduct["state"]>(id);
      if (next.kind !== "authorities") throw new Error("This is not an Authorities draft.");
      if (request !== openingRequest.current || draftRef.current?.id === next.id && draftRef.current.revision > next.revision) return;
      adopt(next, true, preserveTab);
    } catch (caught) {
      if (request === openingRequest.current) {
        setFailure({ text: errorText(caught) });
        if (remembered && localStorage.getItem(lastDraftKey(projectId, host.mode)) === id)
          localStorage.removeItem(lastDraftKey(projectId, host.mode));
      }
    } finally { if (request === openingRequest.current) setLoading(false); }
  }, [host, adopt, projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const newDraft = useCallback((forget = true) => {
    openingRequest.current += 1;
    setLoading(false);
    if (forget) {
      if (draftRef.current) delete modeDrafts.current[draftMode(draftRef.current)];
      localStorage.removeItem(lastDraftKey(projectId, host.mode));
    }
    adopt(undefined, true);
  }, [adopt, projectId, host.mode]); // eslint-disable-line react-hooks/exhaustive-deps

  async function run<T>(operationFn: () => Promise<T>, done: (value: T) => void,
    success = "", started = working("Updating authorities")) {
    if (latestWork.current.kind !== "idle") return;
    setWork(started); setFailure(undefined);
    try { const value = await operationFn(); setMessage(success); done(value); }
    catch (caught) {
      if ((caught as { name?: string })?.name === "AbortError")
        setMessage(started.kind === "searching" ? "Search cancelled" : "Build cancelled");
      else setFailure({ text: errorText(caught), inStep: "label" in started && STEP_PROGRESS.has(started.label) });
    }
    finally { setWork(NO_WORK); }
  }
  async function doing<T>(label: string, task: () => Promise<T>) {
    setHeld((current) => ({ ...current, doing: label }));
    try { return await task(); }
    finally { setHeld((current) => ({ ...current, doing: "" })); }
  }
  return { adopt, adoptSourceWrite, load, newDraft, run, doing };
}

function WorkspaceShell({ ctx }: { ctx: WorkspaceCtx }) {
  const { host, app, draft, shown, tab, globalTab, busy, locked, headerActions, drafts, draftsLoading,
    awaitingRestore, stepping, reviewing, reviewable, status, reviewError, error, message, busyText, importedRole,
    importedIssue, briefMoved, gather, work, stepOperation, stepError, stepNext, sourceLabel, preferences,
    jurisdictionOrder, draftRef, dialog, closeDialog, pendingImport, importKey, cancelImport, finishImport,
    projectId, LibraryPicker, chooseLibrary, accessOpen, unreadable, accessPrompt, setAccessPrompt,
    requestSourceAccess, setDrafts, changeTab, newDraft, act, adopt, build, doing, viewStep, setDialog, run,
    missingPdfs, authorityTabs } = ctx;
  const recognition = host.recognitionAvailable !== false;
  const sourceSettings = draft && !app?.sourceSettings && (reviewable || recognition) && <SourceChoices settings={draft.state.settings}
    sources={reviewable} recognition={recognition}
    disabled={busy} onChange={({ sourceMode, ...patch }) => sourceMode
      ? setDialog({ kind: "source-mode", sourceMode }) : act({ type: "set-settings", settings: patch })} />;
  const statusLine = <Status busy={busy} inline={stepping} busyText={busyText} status={status} error={!!(error || (!message && reviewError))} />;
  const stepActions = <StepActionBar statusLine={statusLine} host={host} importedRole={importedRole} importedIssue={importedIssue}
    briefMoved={briefMoved} busy={busy} gather={gather} work={work} stepOperation={stepOperation} stepError={stepError} stepNext={stepNext} />;
  return <div className={cn("authorities-workspace @container/workspace relative bg-app-background [scrollbar-gutter:stable]", app?.className,
    app?.embedded ? "" : host.mode === "standalone" ? "h-dvh overflow-y-auto" : "min-h-full lg:h-full lg:min-h-0 lg:overflow-y-auto")}>
    <AuthoritiesHeaderBar host={host} app={app} draft={draft} tab={tab} busy={busy} locked={locked} headerActions={headerActions}
      onChangeTab={changeTab} onNewDraft={newDraft} onOpenSettings={() => setDialog({ kind: "settings" })}
      onRename={(title) => void run(() => host.rename(draft!.id, title), adopt)}
      onDuplicate={() => void run(() => host.drafts.duplicate<AuthoritiesProduct["state"]>(draft!.id, { title: `${draft!.title} copy` }), (next) => adopt(next, true))}
      onDelete={() => void run(() => host.drafts.remove(draft!.id), () => {
        setDrafts((current) => current.filter((item) => item.id !== draft!.id)); newDraft();
      })} />
    <div inert={locked} aria-busy={locked || undefined}>
      <main className={cn(FRAME, "min-h-80", stepping ? "pt-1" : "pt-4", reviewing ? "pb-0" : "pb-4")}>
        {!stepping && statusLine}
        <div id="authorities-panel" role="tabpanel"
          aria-labelledby={`authorities-panel-tab-${TABS.findIndex(({ value }) => value === tab)}`}>
          {awaitingRestore ? <Loading /> : <>
            {globalTab && <DraftsPanel drafts={drafts} loading={draftsLoading} busy={busy}
              onOpen={(id) => void run(() => host.drafts.get<AuthoritiesProduct["state"]>(id), (next) => {
                adopt(next, true);
              }, "", working("Opening draft"))} />}
            {draft ? <DraftStepView ctx={{ ...ctx, draft, shown: shown! }} sourceSettings={sourceSettings} stepActions={stepActions} />
              : <WorkspaceStartView ctx={ctx} />}
          </>}
        </div>
      </main>
      <WorkspaceModals host={host} draft={draft} draftRef={draftRef} dialog={dialog} closeDialog={closeDialog}
        pendingImport={pendingImport} importKey={importKey} cancelImport={cancelImport} finishImport={finishImport}
        preferences={preferences} jurisdictionOrder={jurisdictionOrder} projectId={projectId} sourceLabel={sourceLabel} busy={busy}
        LibraryPicker={LibraryPicker} chooseLibrary={chooseLibrary} missingPdfs={missingPdfs} authorityTabs={authorityTabs}
        accessOpen={accessOpen} unreadable={unreadable} accessPrompt={accessPrompt} setAccessPrompt={setAccessPrompt}
        requestSourceAccess={requestSourceAccess} gather={gather} act={act} doing={doing} adopt={adopt} build={build}
        viewStep={viewStep} />
    </div>
  </div>;
}

export function AuthoritiesWorkspace({ host, headerActions, onDraftChange, initialDraftId,
  onFocusChange, refreshToken, locked = false, LibraryPicker, projectId, jurisdictionOrder = [],
  initialNewDraft = false, onInitialConsumed, app }: {
  host: AuthoritiesHost;
  app?: AuthoritiesApp;
  headerActions?: ReactNode;
  onDraftChange?: (draft: AuthoritiesProduct | undefined, synced: boolean) => void;
  onFocusChange?: (focus?: WorkProductFocus) => void;
  refreshToken?: WorkProductRefresh;
  initialDraftId?: string;
  projectId?: string;
  locked?: boolean;
  LibraryPicker?: LibraryPicker;
  jurisdictionOrder?: string[];
  /** A workflow launch asks for a fresh draft instead of the remembered one. */
  initialNewDraft?: boolean;
  onInitialConsumed?: () => void;
}) {
  const requested = initialDraftId ?? "";
  const [loading, setLoading] = useState(!!requested);
  const openingRequest = useRef(0);
  const [tab, setTab] = useState<WorkspaceTab>("automatic");
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const globalTab = tab === "drafts";
  const [preferences, setPreferences] = useState(loadPreferences);
  const [manualTitle, setManualTitle] = useState("Book of Authorities");
  const [drafts, setDrafts] = useState<WorkProductMetadata[]>([]);
  const [draftsLoading, setDraftsLoading] = useState(true);
  const [restoredScope, setRestoredScope] = useState("");
  const [draft, setDraft] = useState<AuthoritiesProduct>();
  const [selectedId, setSelectedId] = useState("");
  const [work, setWork, latestWork] = useMachine(toValue<GatherWork>, NO_WORK);
  const [held, setHeld] = useState({ changes: 0, doing: "" });
  const busy = work.kind !== "idle" || held.changes > 0, building = work.kind === "building";
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState<{ text: string; inStep?: boolean }>();
  const error = failure?.text ?? "";
  const [dialog, setDialog] = useState<Dialog>(NO_DIALOG), closeDialog = () => setDialog(NO_DIALOG);
  const [pendingImport, setPendingImport] = useState<PendingImport>();
  const importRequest = useRef(0);
  const [findingId, setFindingId] = useState("");
  const findingTrigger = useRef<HTMLElement | null>(null), citationsPanel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (findingId || !findingTrigger.current) return;
    const trigger = findingTrigger.current; findingTrigger.current = null;
    (trigger.isConnected && !trigger.matches(":disabled") ? trigger : citationsPanel.current)?.focus({ preventScroll: true });
  }, [findingId]);
  const revealFinding = useCallback((node: HTMLDivElement | null) => node?.scrollIntoView?.({ block: "nearest" }), []);
  const [viewedStep, setViewedStep] = useState<ViewedStep>();
  const ocr = useSourceOcr(host, draft?.id);
  const [wordToPdf, setWordToPdf] = useState<{ host: AuthoritiesHost; value: boolean }>();
  const convertsWord = wordToPdf?.host === host ? wordToPdf.value : undefined;
  const [buildLinks, setBuildLinks] = useState<{ draftId: string; revision: number;
    warnings: NonNullable<AuthoritiesBuildReceipt["linkWarnings"]> }>();
  const [sourceIssueState, setSourceIssueState] = useState<{
    draftId: string; sourceKey: string; issues: Record<string, AuthoritiesSourceIssue>;
  }>({ draftId: "", sourceKey: "", issues: {} });
  const [sourceAccessVersion, setSourceAccessVersion] = useState(0);
  const [accessPrompt, setAccessPrompt] = useState<{ draftId: string; denied: boolean }>();
  const [review, setReview] = useState<{ id: string; key: string;
    items: AuthoritiesDiscrepancy[]; error: string }>();
  const draftRef = useRef(draft);
  const reviewRequest = useRef<AbortController | null>(null);
  const inspectionRequest = useRef(0), relinked = useRef(new Set<string>());
  const history = useRef<{ done: UndoStep[]; undone: UndoStep[] }>({ done: [], undone: [] });
  const saving = useRef<AuthoritiesAction[]>([]);
  const [preview, setPreview] = useState<AuthoritiesProduct>();
  const modeDrafts = useRef<{ automatic?: string; manual?: string }>({});

  const { adopt, adoptSourceWrite, load, newDraft, run, doing } = useWorkspaceDraftOps({
    host, projectId, draftRef, openingRequest, saving, history, reviewRequest, inspectionRequest,
    latestWork, ocr, modeDrafts, setLoading, setDraft, setPreview, setViewedStep, setReview, setFindingId,
    setSelectedId, setFailure, setMessage, setBuildLinks, setTab, setManualTitle, setDrafts,
    setSourceAccessVersion, setWork, setHeld, closeDialog,
  });

  const draftId = draft?.id, sourceKey = useMemo(() => sourceIssueKey(draft), [draft]);
  const { settled, citationKey, scannedSources, reviewKey } = useWorkspaceLifecycle({
    host, draft, draftRef, preview, busy, projectId, requested, initialNewDraft, restoredScope,
    setRestoredScope, load, newDraft, adopt, setDrafts, setDraftsLoading, setFailure, setWordToPdf,
    setReview, tabRef, latestWork, reviewRequest, ocr, refreshToken, onDraftChange, onInitialConsumed,
    preferences, appReviewOff: app?.review === false,
  });

  const authorityPlan = useMemo(() => draft ? authorityProcedure(draft.state) : [], [draft]);
  const { reached, stepKey, stage, currentReview, reviewError, reviewOff, embeddedFinding } = workspaceStepContext({
    app, draft, viewedStep, review, reviewKey, globalTab,
  });
  const { sourceIssues, importedRole, importedIssue, unreadable, stepError, stepOperation, reviewable,
    libraryAvailable, briefMoved, accessOpen, status, busyText, attachLibraryAvailable, sourceLabel, reviewing, awaitingRestore } =
    workspaceUiStatus({
      host, projectId, draft, sourceKey, sourceIssueState, accessPrompt,
      work, held, building, pendingImport, failure, error, message, reviewError, LibraryPicker, loading, requested, restoredScope, stage,
    });
  const missingPdfs = useMemo(() => draft ? missingSources(draft, sourceIssues, authorityPlan) : [],
    [draft, sourceIssues, authorityPlan]);

  const gather = useSourceGathering({
    host, draft, draftRef, settled, citationKey, stage, busy, projectId, manualTitle, preferences,
    missingPdfsCount: missingPdfs.length, app: !!app, appFinding: embeddedFinding, latestWork, setWork,
    adopt, adoptSourceWrite, run, doing, setMessage, setFailure,
    setLanguageDialog: (authorityId, selected) => setDialog({ kind: "language", authorityId, selected }),
    setSourceIssueState,
  });
  useDraftInspection({
    host, draftId, draftRef, sourceKey, sourceAccessVersion, refreshToken, inspectionRequest,
    relinked, setSourceIssueState, adoptSourceWrite, relinkAdopted: gather.relinkAdopted, setFailure,
  });

  const { shown, occurrences, findings, openFindings, selected, authorities, authorityTabs, authorityGroups, notes } =
    useMemo(() => workspaceDerivedCitations({
      draft, preview, draftId, authorityPlan, review, currentReview, selectedId, appReviewOff: reviewOff,
    }), [draft, preview, draftId, authorityPlan, review, currentReview, selectedId, reviewOff]);
  const selectedRef = useRef<string | undefined>(selected?.id);
  selectedRef.current = selected?.id;

  const { change, travel } = useDraftEditing({
    host, draftRef, saving, history, selectedRef, setPreview, setSelectedId, setHeld, setFailure, adopt,
  });
  const act: ActionHandler = (action, done, failed) => change(action, done, failed);

  const { startImport, queueFile, cancelImport, finishImport, build } = useImportAndBuild({
    host, app, projectId, preferences, setPreferences, draftRef, importRequest, pendingImport,
    setPendingImport, closeDialog, setFailure, setMessage, setDrafts, newDraft, adopt, adoptSourceWrite, gather, run,
    setDialog, inspectionRequest, setSourceIssueState, setBuildLinks,
  });

  const [revealed, setRevealed] = useState(0);
  const { requestSourceAccess, changeTab, resolveDiscrepancy, pickFiles, chooseLibrary, openSource, viewStep, advance, openFinding, bookFiles } =
    useWorkspaceActions({
      host, draftRef, modeDrafts, dialog, inspectionRequest, findingId, findingTrigger, latestWork,
      gather, setTab, setFailure, setMessage, setDialog, setAccessPrompt, setSourceAccessVersion, setViewedStep,
      setFindingId, setRevealed, setSelectedId, stepKey, reached, adopt, load, newDraft, run, act, startImport,
      openFindings, findings, occurrences, attachLibraryAvailable,
    });

  const copies = useSourceCopies(host, draft, shown, stage === "sources" || stage === "highlights");
  const { steps, stepNext, citationsVisible, stepping } = workspaceStepMeta({
    app, draft, tab, reached, stage, reviewing, preview, findingId, gather, viewStep, advance,
  });
  const [reviewed, setReviewed] = useState("");
  useWorkspaceSideEffects({
    draft, busy, reviewing, reviewed, setReviewed, appSourceSettings: app?.sourceSettings,
    selectedId: selected?.id, onFocusChange, act,
  });

  const citationsCheck = draftReviewStatus(!!(currentReview || reviewError), reviewKey, !!app, gather.gathered, gather.gathering.phase);

  return <WorkspaceShell ctx={{
    host, app, draft, shown, tab, globalTab, busy, building, locked, headerActions, drafts, draftsLoading,
    awaitingRestore, stepping, reviewing, reviewable, status, reviewError, error, message, busyText,
    importedRole, importedIssue, briefMoved, gather, work, stepOperation, stepError, stepNext, stage, steps,
    citationsVisible, reviewed, citationsPanel, occurrences, authorities, authorityTabs, authorityGroups,
    authorityPlan, missingPdfs, copies, sourceIssues, sourceAccessVersion, sourceLabel, convertsWord,
    jurisdictionOrder, buildLinks, bookFiles, ocr, scannedSources, selected, findings, openFindings,
    currentReview, findingId, revealFinding, revealed, notes, citationsCheck, attachLibraryAvailable,
    libraryAvailable, manualTitle, setManualTitle, preferences, setPreferences, draftRef, dialog, closeDialog,
    pendingImport, importKey: importRequest.current, cancelImport, finishImport, projectId, LibraryPicker,
    chooseLibrary, accessOpen, unreadable, accessPrompt, setAccessPrompt, requestSourceAccess, setDrafts,
    changeTab, newDraft, openSource, openFinding, resolveDiscrepancy, viewStep, act, adopt, pickFiles,
    setDialog, setSelectedId, setFailure, setFindingId, build, doing, travel, onFocusChange, queueFile, run,
    abortBuilding: () => { if (work.kind === "building") work.request.abort(); },
  }} />;
}
