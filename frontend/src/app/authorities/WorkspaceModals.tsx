import type { ComponentType, Dispatch, MutableRefObject, ReactNode, SetStateAction } from "react";
import { Modal } from "@/app/components/modals/Modal";
import { ClearDataSetting } from "@/app/components/shared/ClearDataSetting";
import { OfflineLegalDataSetting } from "@/app/components/shared/OfflineLegalDataSetting";
import { OutputFolderSetting } from "@/app/components/shared/OutputFolderSetting";
import { PdfCanvas } from "@/app/components/shared/views/PdfCanvas";
import type { Document, PdfRecognizedText } from "@/app/lib/api/documents";
import { authorityReproducedInBook } from "../../../../shared/authorities-sources.mjs";
import { SourcesExplainer } from "./AuthoritySources";
import type { ActionHandler } from "./BuildPanel";
import type { AuthoritiesBookSlot, AuthoritiesFile, AuthoritiesHost } from "./host";
import { ImportWizard, type Remembered } from "./ImportWizard";
import { OptionCard, OptionCards } from "./OptionCards";
import { authoritiesProfile } from "./profiles";
import type { AuthoritiesAction, AuthoritiesBuildSettings, AuthoritiesProduct, AuthorityIdentity } from "./types";
import type { useSourceGathering } from "./useSourceGathering";
import { authorityCitationLine, authorityCitationText, authorityLabel, authorityName, authorityNameItalic,
  libraryTitle, pdfChoiceName, SOURCE_LANGUAGE_OPTIONS, sourcePageLabels,
  type LibraryTarget, type PdfChoice, type Step } from "./workspaceHelpers";
import { AuthorityDetailsModal } from "./WorkspaceStart";

export type PendingImport = { file: string; staged: Promise<AuthoritiesProduct | undefined> } &
  ({ stage: "reading" | "finishing" } | { stage: "failed"; error: string });
export type SourcePreview = { opened: object; role: string; name: string; quote?: string; recognizedText?: PdfRecognizedText;
  pdf: { status: "reading" } | { status: "read"; bytes: Uint8Array } | { status: "failed"; error: string } };
export type AuthoritiesDocumentPickerProps = {
  open: boolean; title: string; busy?: boolean; projectId?: string;
  formats: readonly ("pdf" | "docx")[];
  onSelect: (document: Document) => void; onClose: () => void;
};
export type LibraryPicker = ComponentType<AuthoritiesDocumentPickerProps>;
export type Dialog = { kind: "none" } | { kind: "settings" } | { kind: "add" } | { kind: "edit"; authority: AuthorityIdentity } |
  { kind: "library"; target: LibraryTarget } | { kind: "source-mode"; sourceMode: AuthoritiesBuildSettings["sourceMode"] } |
  { kind: "missing"; before: "review" | "build" } | { kind: "language"; authorityId: string; selected: PdfChoice } |
  ({ kind: "preview" } & SourcePreview);
export const NO_DIALOG: Dialog = { kind: "none" };

function PermissionModal({ open, title, target, onClose, onDeny, onAllow, children }: {
  open: boolean; title: string; target: ReactNode; onClose: () => void; onDeny: () => void; onAllow: () => void;
  children?: ReactNode;
}) {
  return <Modal open={open} size="md" breadcrumbs={[title]} fit onClose={onClose}
    secondaryAction={{ label: "Not now", onClick: onDeny }}
    primaryAction={{ label: "Allow access", onClick: onAllow }}>
    <p className="pb-3 text-sm leading-6 text-gray-700">Chrome asks again before {target}. Choose{" "}
      <strong>Allow on every visit</strong> so it won’t ask next time.</p>
    {children}
  </Modal>;
}

function MissingPdfsModal({ dialog, draft, draftRef, missingPdfs, authorityTabs, busy, closeDialog, viewStep, act, build }: {
  dialog: Dialog; draft?: AuthoritiesProduct; draftRef: MutableRefObject<AuthoritiesProduct | undefined>;
  missingPdfs: AuthorityIdentity[]; authorityTabs: ReadonlyMap<string, string>; busy: boolean;
  closeDialog: () => void; viewStep: (step: Step) => void; act: ActionHandler;
  build: (given?: AuthoritiesProduct, force?: boolean) => Promise<void>;
}) {
  const beforeBuild = dialog.kind === "missing" && dialog.before === "build";
  return <Modal open={dialog.kind === "missing"} onClose={closeDialog} size="lg"
    breadcrumbs={["Authorities without a PDF"]} fit
    secondaryAction={beforeBuild ? { label: "Review sources", disabled: busy, onClick: () => {
      closeDialog(); viewStep("sources");
    } } : { label: "Close", onClick: closeDialog }}
    primaryAction={beforeBuild ? { label: "Build", disabled: busy, onClick: () => {
      closeDialog();
      if (!draftRef.current?.state.settings.allowIncomplete)
        act({ type: "set-settings", settings: { allowIncomplete: true } });
      void build(undefined, true);
    } } : { label: "Go to Sources", onClick: () => { closeDialog(); viewStep("sources"); } }}>
    <p className="text-sm leading-6 text-gray-700">{missingPdfs.length === 1 ? "One authority has" : `${missingPdfs.length} authorities have`} no
      PDF. {draft && missingPdfs.some(({ id }) => !authorityReproducedInBook({
        ...draft.state,
        settings: { ...draft.state.settings, allowIncomplete: true },
      }, draft.state.authorities[id]))
        ? `The book is built without ${missingPdfs.length === 1 ? "it" : "them"}, and every tab keeps its number.`
        : `${missingPdfs.length === 1 ? "It keeps" : "Each keeps"} its tab, with a page naming it where its PDF goes.`}</p>
    {draft && authoritiesProfile(draft.state.settings.profileId).options?.missingSourcePolicy &&
      <OptionCards legend="In the book" value={draft.state.settings.missingSourcePolicy} columns className="mt-3"
        disabled={busy} options={[{ value: "placeholder", label: "Keep their tabs", detail: "A page naming the authority takes its place." },
          { value: "omit", label: "Leave out of the book", detail: "The other tabs keep their numbers." }]}
        onChange={(missingSourcePolicy) => act({ type: "set-settings", settings: { missingSourcePolicy } })} />}
    <ul className="mb-5 mt-3 divide-y divide-gray-200 rounded-lg border border-gray-300">
      {missingPdfs.map(item => <li key={item.id} className="grid min-h-11 grid-cols-[3.5rem_minmax(0,3fr)_minmax(0,2fr)] items-center gap-3 px-3 py-1.5">
        <span className="truncate text-[0.8125rem] font-medium tabular-nums text-gray-600">{authorityTabs.get(item.id)}</span>
        <span className="truncate text-sm font-medium text-gray-950" title={draft ? authorityCitationText(draft.state, item) : authorityLabel(item)}>{draft && authorityNameItalic(draft.state, item)
          ? <i>{authorityName(item)}</i> : authorityName(item)}</span>
        <span className="truncate text-[0.8125rem] text-gray-500">{draft && authorityCitationLine(draft.state, item)}</span>
      </li>)}
    </ul>
  </Modal>;
}

function PreviewAndLanguageModals({ dialog, draft, host, gather, closeDialog }: {
  dialog: Dialog; draft?: AuthoritiesProduct; host: AuthoritiesHost;
  gather: ReturnType<typeof useSourceGathering>; closeDialog: () => void;
}) {
  return <>
    {dialog.kind === "preview" && <Modal open size="2xl" breadcrumbs={[dialog.name]}
      className="h-[min(900px,calc(100dvh-2rem))]" bodyClassName="pb-5"
      onClose={closeDialog}>
      <div className="flex min-h-60 flex-1">
        <PdfCanvas bytes={dialog.pdf.status === "read" ? dialog.pdf.bytes : undefined}
          loading={dialog.pdf.status === "reading"}
          recognizedText={dialog.recognizedText} pageLabels={sourcePageLabels(draft, dialog.role)}
          error={dialog.pdf.status === "failed" ? dialog.pdf.error : undefined} quoteFocusKey={dialog.quote}
          quotes={dialog.quote ? [{ quote: dialog.quote }] : undefined}
          locateQuotes={draft && host.sourceQuotes ? async (quotes, signal) =>
            host.sourceQuotes!(draft, dialog.role, quotes, signal) : undefined} />
      </div>
    </Modal>}
    {dialog.kind === "language" && <Modal open size="md" fit breadcrumbs={["PDF language"]} onClose={closeDialog}
      secondaryAction={{ label: "Cancel", onClick: closeDialog }}>
      <div className="grid gap-2 pb-4">
        <p className="mb-1 text-sm text-gray-700">The court files statutes in English and French. Choose the language
          of {pdfChoiceName(dialog.selected)}.</p>
        {SOURCE_LANGUAGE_OPTIONS.map((option) => <OptionCard key={option.value} name="authorities-pdf-language" checked={false}
          label={option.label} detail={option.description} onChange={() => {
            const { authorityId, selected } = dialog; closeDialog();
            gather.attach(authorityId, selected, option.value);
          }} />)}
      </div>
    </Modal>}
  </>;
}

function SettingsModal({ host, open, busy, onClose }: { host: AuthoritiesHost; open: boolean; busy: boolean; onClose: () => void }) {
  if (!host.outputFolder && !host.offlineLegalData && !host.clearData) return null;
  return <Modal open={open} onClose={onClose} size="xl" breadcrumbs={["Settings"]} fit
    primaryAction={{ label: "Done", onClick: onClose }}>
    <div className="grid gap-5 pb-4">
      {host.outputFolder && <OutputFolderSetting port={host.outputFolder} busy={busy} />}
      {host.offlineLegalData && <OfflineLegalDataSetting port={host.offlineLegalData} busy={busy} />}
      {host.clearData && <ClearDataSetting clear={host.clearData} busy={busy} />}
    </div>
  </Modal>;
}

export function WorkspaceModals({
  host, draft, draftRef, dialog, closeDialog, pendingImport, importKey, cancelImport, finishImport,
  preferences, jurisdictionOrder, projectId, sourceLabel, busy, LibraryPicker, chooseLibrary,
  missingPdfs, authorityTabs, accessOpen, unreadable, accessPrompt, setAccessPrompt, requestSourceAccess,
  gather, act, doing, adopt, build, viewStep,
}: {
  host: AuthoritiesHost; draft?: AuthoritiesProduct; draftRef: MutableRefObject<AuthoritiesProduct | undefined>;
  dialog: Dialog; closeDialog: () => void; pendingImport?: PendingImport; importKey: number;
  cancelImport: () => void;
  finishImport: (actionsFor: (state: AuthoritiesProduct["state"]) => AuthoritiesAction[], chosen: Remembered,
    own?: ReadonlyArray<readonly [AuthoritiesBookSlot, AuthoritiesFile]>) => void;
  preferences: Remembered; jurisdictionOrder: string[]; projectId?: string; sourceLabel: string; busy: boolean;
  LibraryPicker?: LibraryPicker; chooseLibrary: (document: Document) => void;
  missingPdfs: AuthorityIdentity[]; authorityTabs: ReadonlyMap<string, string>;
  accessOpen: boolean; unreadable: Array<{ role: string; name: string }>;
  accessPrompt?: { draftId: string; denied: boolean };
  setAccessPrompt: Dispatch<SetStateAction<{ draftId: string; denied: boolean } | undefined>>;
  requestSourceAccess: () => Promise<void>;
  gather: ReturnType<typeof useSourceGathering>; act: ActionHandler;
  doing: <T>(label: string, task: () => Promise<T>) => Promise<T>;
  adopt: (next?: AuthoritiesProduct, navigate?: boolean, preserveTab?: boolean) => boolean;
  build: (given?: AuthoritiesProduct, force?: boolean) => Promise<void>;
  viewStep: (step: Step) => void;
}) {
  const dismissAccess = () => draft && setAccessPrompt({ draftId: draft.id, denied: false });
  return <>
    {dialog.kind === "source-mode" && <Modal open fit onClose={closeDialog} breadcrumbs={["Change source handling"]} size="md"
      secondaryAction={{ label: "Cancel", onClick: closeDialog }}
      primaryAction={{ label: "Change", disabled: busy, onClick: () => gather.changeSources(dialog.sourceMode, act, closeDialog) }}>
      <p className="pb-4 text-sm text-gray-700">Changing source handling removes the PDFs the app found and finds them
        again for the new choice. PDFs you uploaded stay.</p></Modal>}
    {LibraryPicker && <LibraryPicker open={dialog.kind === "library"}
      key={`${draft?.id}:${draft?.projectId ?? projectId}:${dialog.kind === "library" ? dialog.target.kind : ""}`}
      title={libraryTitle(dialog.kind === "library" ? dialog.target : undefined, sourceLabel)}
      projectId={draft?.projectId ?? projectId}
      formats={dialog.kind === "library" && dialog.target.kind === "import" ? ["pdf", "docx"] : ["pdf"]}
      onSelect={chooseLibrary} onClose={closeDialog} />}
    <SettingsModal host={host} open={dialog.kind === "settings"} busy={busy} onClose={closeDialog} />
    {pendingImport && <ImportWizard key={importKey} file={pendingImport.file} host={host}
      draft={draft} remembered={preferences} jurisdictionOrder={jurisdictionOrder}
      finishing={pendingImport.stage === "finishing"}
      error={pendingImport.stage === "failed" ? pendingImport.error : ""} onCancel={cancelImport} onFinish={finishImport} />}
    {dialog.kind === "add" && <AuthorityDetailsModal open busy={busy} onClose={closeDialog}
      onSave={(kind, citation, name) => {
        closeDialog();
        act({ type: "add-authority", kind, citation, name }, async (next) => {
          if (next.state.stage !== "citations") await doing("Finding source PDF", async () => {
            adopt(await host.prepareSources(next.id, { saved: adopt }));
          });
        });
      }} />}
    {dialog.kind === "edit" && <AuthorityDetailsModal open busy={busy} authority={dialog.authority}
      onClose={closeDialog} onSave={(kind, citation, name) => {
        act({ type: "edit-authority", authorityId: dialog.authority.id, kind, citation, name });
        closeDialog();
      }} />}
    <PermissionModal open={accessOpen} title="File access" target="this draft can read its files"
      onClose={dismissAccess} onDeny={dismissAccess} onAllow={() => void requestSourceAccess()}>
      <ul className="mb-3 max-h-36 divide-y divide-gray-200 overflow-y-auto rounded-lg border border-gray-300 bg-gray-50 text-sm">
        {unreadable.map(file => <li key={file.role} className="truncate px-3 py-2" title={file.name}>{file.name}</li>)}
      </ul>
      {accessPrompt?.denied && <p role="alert" className="pb-3 text-sm text-red-800">Chrome did not allow
        access. Allow it again, or choose the file with Allow file access.</p>}
    </PermissionModal>
    <PermissionModal open={!!gather.folderAccess?.open} title="Folder access"
      target={<>Authorities can watch <strong>{gather.folderAccess?.name}</strong></>}
      onClose={() => gather.folderAccess?.close()} onDeny={() => gather.folderAccess?.deny()}
      onAllow={() => void gather.folderAccess?.allow()} />
    <SourcesExplainer open={gather.explaining} missing={missingPdfs.length}
      onClose={gather.closeExplainer} onChooseFolder={gather.watchedFolder ? undefined : () => { gather.closeExplainer(); void gather.watchFolder(); }} />
    {dialog.kind === "missing" && <MissingPdfsModal dialog={dialog} draft={draft} draftRef={draftRef} missingPdfs={missingPdfs}
      authorityTabs={authorityTabs} busy={busy} closeDialog={closeDialog} viewStep={viewStep} act={act} build={build} />}
    <PreviewAndLanguageModals dialog={dialog} draft={draft} host={host} gather={gather} closeDialog={closeDialog} />
  </>;
}
