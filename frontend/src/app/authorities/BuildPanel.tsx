import { CircleAlert, FileStack, FileText, ListChecks, ListOrdered, Scale, ScrollText, SlidersHorizontal, Upload } from "lucide-react";
import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { Modal } from "@/app/components/modals/Modal";
import { ModalSelect } from "@/app/components/modals/ModalSelect";
import { MoreActionsMenu } from "@/app/components/shared/MoreActionsMenu";
import { Button } from "@/app/components/ui/button";
import { cn } from "@/app/lib/utils";
import { tabLabel } from "../../../../shared/authorities-order.mjs";
import { rowControl, type BookFiles } from "./AuthoritySources";
import { AuthoritiesOutputOptions, briefPdfAdvice, FinalPdfOptions } from "./AuthoritiesOutputOptions";
import { BookFrontModal, completeFederalCover, courtActions, CourtPicker, coverForm, type OwnPdfs } from "./BookFront";
import { prefetchFront } from "./FrontPreview";
import { changedSettings, relinkable } from "./workspaceHelpers";
import { FileInputButton } from "./FileInputButton";
import type { AuthoritiesBookSlot, AuthoritiesHost, AuthoritiesSourceIssue } from "./host";
import { FileCard, OptionCard } from "./OptionCards";
import { buildAction, BuildHeading, IconTile, OutputDock, type OutputRow } from "./OutputCards";
import { authoritiesProfile } from "./profiles";
import type { AuthoritiesAction, AuthoritiesBuildReceipt, AuthoritiesBuildSettings, AuthoritiesProduct,
  AuthoritiesProfileId } from "./types";

export type ActionHandler = (action: AuthoritiesAction,
  done?: (next: AuthoritiesProduct) => void | Promise<void>, failed?: () => void) => void;

export function BuildPanel({ host, draft, busy, building, progress, jurisdictionOrder, onAction, sourceIssues,
  convertsWord, linkWarnings, onRelink, files, sourceLabel, onBuild, onCancel, onDownload, tabs, missing, finding = false, onReview }: {
  host: AuthoritiesHost; draft: AuthoritiesProduct; busy: boolean; building: boolean;
  /** What the build is doing now. */
  progress: string;
  convertsWord?: boolean;
  linkWarnings?: AuthoritiesBuildReceipt["linkWarnings"];
  jurisdictionOrder: string[];
  onAction: ActionHandler; onBuild: () => void; onCancel: () => void;
  sourceIssues: Record<string, AuthoritiesSourceIssue>; onRelink: (role: string) => void;
  files: BookFiles;
  sourceLabel?: string;
  onDownload: (documentId: string, versionId: string, filename: string) => void;
  /** The authorities the book gives a tab, and how many of them have no PDF. */
  tabs: number; missing: number; finding?: boolean; onReview: () => void;
}) {
  const [front, setFront] = useState<"Cover" | "Index" | "Pages">();
  // The Book dialog's cover and index, drawn while Build is idle, so Change opens with them drawn.
  useEffect(() => busy ? undefined : prefetchFront(host, draft), [host, draft, busy]);
  const [output, setOutput] = useState<"word" | "final">();
  const { state } = draft, settings = state.settings;
  const profile = authoritiesProfile(settings.profileId);
  const manual = state.import.kind === "manual";
  const wordDocument = state.import.kind === "document" && state.import.fileType === "docx";
  const book = state.outputMode !== "table", table = state.outputMode !== "book";
  const bookContents = book || !!settings.finalPdf;
  const generatedFederalCover = bookContents && coverForm(settings.profileId) === "federal" && !state.bookParts.cover;
  const coverDetailsReady = !generatedFederalCover || completeFederalCover(state.cover);
  const filingRoleReady = !generatedFederalCover || !!settings.bookRole;
  const indexShows = settings.indexShows ?? "tabs";
  // Without a converter here, a Word brief reaches the final PDF as a PDF the user saved from Word.
  const briefSlot = wordDocument && convertsWord === false;
  const brief = state.bookParts.brief ?? undefined;
  // What Build still needs is said beside it. A missing PDF is no such thing: the book builds without it.
  const note = !coverDetailsReady ? "Add the cover details to build." : !filingRoleReady ? "Choose who is filing to build." : "";
  const lockedMode = profile.locked?.outputMode ? `${profile.label} takes a Table of Authorities, not a book.` : undefined;
  const tabbed = (settings.citationSuffix ?? "none") !== "none";
  const delivery = settings.tableDelivery === "native-marks" ? "each citation marked for Word’s Table of Authorities"
    : settings.tableDelivery === "linked-append" ? "a linked Table of Authorities on a new last page"
    : settings.tableDelivery === "ruled-append" ? "a Table of Authorities set out as a ruled table on a new last page"
      : "each citation marked and Word’s Table of Authorities on a new last page";
  const wordParts = [...state.insertIntoDocument || !tabbed ? [delivery] : [], ...tabbed ? ["its tab after each citation"] : []];
  const wordMade = state.insertIntoDocument || tabbed || table;
  // Turning the Word copy off makes none of it; on, the copy with its marks and table.
  const makeWord = (made: boolean) => {
    onAction({ type: "set-document-output", enabled: made });
    if (!made && tabbed) onAction({ type: "set-settings", settings: { citationSuffix: "none" } });
    if (!made && table && !profile.locked?.outputMode) onAction({ type: "set-output-mode", outputMode: "book" });
  };
  // The cover's and the index's own PDFs, chosen, viewed and let go in their steps.
  const pdfs: OwnPdfs = { attach: !!host.attachBookPdf || !!files.onLibrary,
    choose: host.pickFiles ? async () => (await host.pickFiles!({ multiple: false, accept: "pdf" }).catch(() => []))[0] : undefined,
    library: files.onLibrary ? { label: sourceLabel ?? "Library", open: (slot) => files.onLibrary!(slot) } : undefined,
    kept: (slot) => {
      const own = state.bookParts[slot], issue = own ? sourceIssues[own.bindingRole] : undefined;
      return own ? { filename: own.filename, role: own.bindingRole, issue: issue ? relinkable(issue) ? "denied" : "unavailable" : undefined } : undefined;
    },
    read: host.readSource ? (role) => host.readSource!(draft, role) : undefined,
    relink: onRelink,
  };
  const rows: OutputRow[] = [
    { key: "book", title: "Book of Authorities", roles: Object.keys(draft.outputs).filter((role) => /^book(?:-\d+)?$/u.test(role)),
      made: manual ? undefined : book, madeLocked: !!profile.locked?.outputMode,
      onMade: (made: boolean) => onAction({ type: "set-output-mode", outputMode: made ? table ? "both" : "book" : "table" }),
      sentence: lockedMode ?? "Creates a PDF that contains the cover, the index and each authority behind its tab." },
    ...manual ? [] : [wordDocument ? { key: "word", title: "Word copy", roles: ["annotated-document", "table"],
      made: wordMade, onMade: makeWord, onChange: () => setOutput("word"),
      sentence: [`Creates a copy of your brief with ${wordParts.join(", and ")}.`,
        table ? "Creates a Table of Authorities as a separate Word document." : ""].join(" ").trim() }
      : { key: "word", title: "Table of Authorities", roles: ["table", "annotated-document"],
        made: table, madeLocked: !!profile.locked?.outputMode, onChange: () => setOutput("word"),
        onMade: (made: boolean) => onAction({ type: "set-output-mode", outputMode: made ? "both" : "book" }),
        sentence: ["Creates a Table of Authorities as a Word document.",
          state.insertIntoDocument ? "Creates a PDF that contains your brief followed by the table and the authorities." : ""].join(" ").trim() }],
    { key: "final", title: "Final PDF", roles: ["final-pdf", "link-report"], made: !!settings.finalPdf,
      onMade: (finalPdf: boolean) => onAction({ type: "set-settings", settings: { finalPdf } }), onChange: () => setOutput("final"),
      sentence: `Creates a PDF that contains your brief followed by the book.${briefSlot && !brief ? " Note: Requires you to upload your brief as a PDF." : ""}` },
  ];
  // The book on the left, the outputs and Build on the right, one above the other where narrow.
  return <section className="@container/build mt-3 rounded-xl border border-gray-300 bg-white p-4 shadow-sm">
    <div className="grid items-start gap-6 @min-[46rem]/build:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]">
      <BookRows draft={draft} busy={busy} book={bookContents} lockedMode={lockedMode} pdfs={pdfs} onFront={setFront}
        jurisdictionOrder={jurisdictionOrder} onCourt={(profileId) => courtActions(state, profileId).forEach((action) => onAction(action))}
        coverDetail={generatedFederalCover && !(coverDetailsReady && filingRoleReady) ? "Details required"
          : `Generated${state.cover.title ? ` · ${state.cover.title}` : ""}`}
        indexDetail={`Generated · ${indexShows === "tabs-and-pages" ? "tabs and pages" : "tabs"}`}
        tabs={tabs} missing={missing} finding={finding} onReview={onReview} />
      <OutputDock draft={draft} rows={rows} busy={busy} building={building} progress={progress} note={note}
        linkWarnings={linkWarnings} onBuild={note ? () => setFront("Cover") : onBuild} onCancel={onCancel} onDownload={onDownload} />
    </div>
    {front && <BookFrontModal host={host} draft={draft} busy={busy} step={front} jurisdictionOrder={jurisdictionOrder} pdfs={pdfs}
      onOwn={(slot, chosen) => files.onSelected?.(slot, chosen)}
      onClose={() => setFront(undefined)} onActions={(actions) => actions.forEach((action) => onAction(action))} />}
    {output && <OutputModal title={output === "word" ? rows[1].title : "Final PDF"} draft={draft} busy={busy}
      onClose={() => setOutput(undefined)} onActions={(actions) => actions.forEach((action) => onAction(action))}>
      {(view, act) => output === "word" ? wordDocument ? <>
        <AuthoritiesOutputOptions disabled={busy} value={{ ...view.state.settings, insertIntoDocument: view.state.insertIntoDocument }}
          lockedDelivery={profile.locked?.settings?.tableDelivery} firstTab={tabLabel(1, settings.tabStyle, settings)}
          onChange={({ insertIntoDocument, ...changed }) => {
            if (insertIntoDocument !== undefined) act({ type: "set-document-output", enabled: insertIntoDocument });
            if (Object.keys(changed).length) act({ type: "set-settings", settings: changed });
          }} />
        <TableOptions draft={view} busy={busy} onAction={act}
          onMade={(made) => act({ type: "set-output-mode", outputMode: made ? book ? "both" : "table" : "book" })} />
      </> : <TableOptions draft={view} busy={busy} onAction={act} pdfBrief
          onMade={(made) => act({ type: "set-output-mode", outputMode: made ? book ? "both" : "table" : "book" })} />
      : <FinalPdfOptions value={view.state.settings} disabled={busy} onChange={(changed) => act({ type: "set-settings", settings: changed })}
          brief={briefSlot ? <BriefPdf draft={draft} busy={busy} part={brief}
            onAction={onAction} onPick={files.onPick} onFiles={files.onFiles} /> : undefined} />}
    </OutputModal>}
  </section>;
}

/** An output's choices as the import's steps are: chosen here, and saved together. */
function OutputModal({ title, draft, busy, onClose, onActions, children }: {
  title: string; draft: AuthoritiesProduct; busy: boolean; onClose: () => void;
  onActions: (actions: AuthoritiesAction[]) => void;
  children: (view: AuthoritiesProduct, act: ActionHandler) => ReactNode;
}) {
  const [view, setView] = useState(draft);
  const { state: before } = draft, { state: after } = view;
  const settings = changedSettings(before, after.settings);
  const actions: AuthoritiesAction[] = [
    ...after.outputMode !== before.outputMode ? [{ type: "set-output-mode", outputMode: after.outputMode } as const] : [],
    ...after.insertIntoDocument !== before.insertIntoDocument ? [{ type: "set-document-output", enabled: after.insertIntoDocument } as const] : [],
    ...Object.keys(settings).length ? [{ type: "set-settings", settings } as const] : [],
  ];
  return <Modal open onClose={onClose} breadcrumbs={[title]} size="xl" fit
    secondaryAction={{ label: "Cancel", onClick: onClose }}
    primaryAction={{ label: "Save", disabled: busy || !actions.length, onClick: () => { onActions(actions); onClose(); } }}>
    <div className="grid gap-5 pb-4">{children(view, (action) => setView(({ state, ...rest }) => ({
      ...rest,
      state: action.type === "set-settings" ? { ...state, settings: { ...state.settings, ...action.settings } }
        : action.type === "set-document-output" ? { ...state, insertIntoDocument: action.enabled }
        : action.type === "set-output-mode" ? { ...state, outputMode: action.outputMode } : state,
    })))}</div>
  </Modal>;
}

/** The Table of Authorities as a Word document of its own: whether it is made and where it says an
 *  authority is cited; for a PDF brief, also how the table is made and the brief with it in one PDF. */
function TableOptions({ draft, busy, onMade, onAction, pdfBrief = false }: { draft: AuthoritiesProduct; busy: boolean;
  onMade: (made: boolean) => void; onAction: ActionHandler; pdfBrief?: boolean }) {
  const { state } = draft, profile = authoritiesProfile(state.settings.profileId);
  const table = state.outputMode !== "book";
  return <>
    <OptionCard type="checkbox" checked={table} disabled={busy || !!profile.locked?.outputMode}
      onChange={(event) => onMade(event.target.checked)} label="A Table of Authorities in its own Word document"
      detail={profile.locked?.outputMode ? `${profile.label} takes a Table of Authorities.` : "Each authority, grouped and ordered as the book is, with where the brief cites it."} />
    {table && <div className="grid gap-3 sm:grid-cols-2">
      {pdfBrief && <SelectField label="Table" value={state.settings.tableDelivery}
        disabled={busy || !!profile.locked?.settings?.tableDelivery}
        onChange={(tableDelivery) => onAction({ type: "set-settings", settings: { tableDelivery } })}
        options={[{ value: "native-append", label: "Word’s table" }, { value: "ruled-append", label: "Ruled table" },
          { value: "linked-append", label: "Linked table" },
          { value: "native-marks", label: "Marked citations only" }]} />}
      <SelectField label="Cited at" value={state.settings.tableLocation} disabled={busy}
        onChange={(tableLocation) => onAction({ type: "set-settings", settings: { tableLocation } })}
        options={[{ value: "pages", label: "Pages" }, { value: "pinpoints", label: "Pinpoints" },
          { value: "combined", label: "Pages and pinpoints" }]} />
    </div>}
    {pdfBrief && <OptionCard type="checkbox" checked={state.insertIntoDocument} disabled={busy}
      onChange={(event) => onAction({ type: "set-document-output", enabled: event.target.checked })}
      label="Filing PDF" detail="Creates a PDF that contains your brief followed by the Table of Authorities and the authorities." />}
  </>;
}

/** The brief saved as PDF from Word: what a final PDF is built from where Word is not converted here. */
function BriefPdf({ draft, busy, part, onAction, onPick, onFiles }: {
  draft: AuthoritiesProduct; busy: boolean; part?: { filename: string };
  onAction: (action: AuthoritiesAction) => void;
  onPick?: (slot: AuthoritiesBookSlot) => void;
  onFiles?: (slot: AuthoritiesBookSlot, files: File[]) => void;
}) {
  const filename = draft.state.import.kind === "document" ? draft.state.import.filename : "the brief";
  const label = part ? "Replace" : "Upload", control = cn(rowControl, "w-[5.625rem] px-2.5");
  return <FileCard disabled={busy} label={part?.filename ?? "Not added yet"} detail={part
    ? "If you change the brief, save it as PDF again and replace this one."
    : briefPdfAdvice(filename, { ...draft.state.settings, insertIntoDocument: draft.state.insertIntoDocument })}
    action={<span className="flex items-center gap-1">
      {onPick ? <Button type="button" variant="outline" className={control} disabled={busy}
        aria-label={`${label} the brief PDF`} onClick={() => onPick("brief")}><Upload />{label}</Button>
        : onFiles && <FileInputButton multiple={false} disabled={busy} label={label}
          ariaLabel={`${label} the brief PDF`} accept=".pdf,application/pdf" variant="outline"
          className={control} icon={<Upload />} onFiles={(files) => onFiles("brief", files)} />}
      {/* The menu keeps its room when there is nothing to remove, so the button never moves. */}
      {part ? <MoreActionsMenu label="Brief PDF options" items={[{ label: "Remove", disabled: busy,
        onSelect: () => onAction({ type: "clear-book-part", slot: "brief" }) }]}
        triggerClassName="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-accent-600" />
        : <span className="w-8 shrink-0" />}
    </span>} />;
}

/** How the book has its cases and statutes, in plain words: "Whole cases · statutes by length". */
const pagesSummary = ({ caseCopy, legislationCopy }: AuthoritiesBuildSettings) =>
  `${caseCopy === "excerpt" ? "Case excerpts" : "Whole cases"} · ${legislationCopy === "whole" ? "whole statutes"
    : legislationCopy === "excerpt" ? "statute excerpts" : "statutes by length"}`;

/** The book, a row each for its court, cover, index, pages and tabs: what each is, in plain words, and the
 *  button that changes it, down one column. A cover or index can be a PDF of the user's own. */
function BookRows({ draft, busy, book, lockedMode, pdfs, onFront, jurisdictionOrder, onCourt, coverDetail, indexDetail, tabs, missing, finding = false, onReview }: {
  draft: AuthoritiesProduct; busy: boolean; book: boolean; lockedMode?: string; pdfs: OwnPdfs;
  onFront: (step: "Cover" | "Index" | "Pages") => void; jurisdictionOrder: string[]; onCourt: (profileId: AuthoritiesProfileId) => void;
  coverDetail: string; indexDetail: string;
  tabs: number; missing: number; finding?: boolean; onReview: () => void;
}) {
  const action = buildAction;
  // The court is chosen in the court chooser itself, opened by its Change.
  const [choosingCourt, setChoosingCourt] = useState(false);
  // Generated, or the name of the user's own PDF (and what keeps it from the book).
  const part = (slot: "cover" | "index") => {
    const own = pdfs.kept?.(slot);
    return own ? `${own.filename}${own.issue === "denied" ? " · file access was denied" : own.issue ? " · unavailable" : ""}`
      : slot === "cover" ? coverDetail : indexDetail;
  };
  const rows: Array<{ label: string; icon: ComponentType<{ className?: string }>; value: ReactNode; detail?: ReactNode;
    button: ReactNode; alert?: boolean }> = [
    { label: "Court", icon: Scale, value: authoritiesProfile(draft.state.settings.profileId).label,
      button: <Button type="button" variant="outline" className={action} aria-label="Change the court" disabled={busy} onClick={() => setChoosingCourt(true)}><SlidersHorizontal />Change</Button> },
    { label: "Cover", icon: FileText, value: book ? part("cover") : lockedMode,
      alert: book && (coverDetail === "Details required" && !draft.state.bookParts.cover || !!pdfs.kept?.("cover")?.issue),
      button: <Button type="button" variant="outline" className={action} aria-label="Change the cover" disabled={busy || !book}
        onClick={() => onFront("Cover")}><SlidersHorizontal />Change</Button> },
    { label: "Index", icon: ListOrdered, value: book ? part("index") : lockedMode, alert: book && !!pdfs.kept?.("index")?.issue,
      detail: book && <span className="text-gray-500">Bookmarks: {draft.state.settings.bookmarks === "headings" ? "the source's own headings" : "highlighted passages"}</span>,
      button: <Button type="button" variant="outline" className={action} aria-label="Change the index" disabled={busy || !book}
        onClick={() => onFront("Index")}><SlidersHorizontal />Change</Button> },
    { label: "Pages", icon: ScrollText, value: book ? pagesSummary(draft.state.settings) : lockedMode,
      detail: book && draft.state.settings.caseLinks && <span className="text-gray-500">Each case’s link printed on its first page</span>,
      button: <Button type="button" variant="outline" className={action} aria-label="Change the pages" disabled={busy || !book}
        onClick={() => onFront("Pages")}><SlidersHorizontal />Change</Button> },
    { label: "Tabs", icon: missing && !finding ? CircleAlert : FileStack, value: `${tabs} ${tabs === 1 ? "authority" : "authorities"}`,
      // While sources are still being gathered, an authority without a PDF may yet get one.
      detail: <span className={missing && !finding ? "font-medium text-red-800" : "text-gray-500"}>
        {!missing ? "Each with a PDF" : finding ? `Looking for PDFs for ${missing}` : `${missing} without a PDF`}</span>,
      button: <Button type="button" variant="outline" className={action} aria-label="Review the authorities without a PDF"
        disabled={busy || !missing} onClick={onReview}><ListChecks />Review</Button> },
  ];
  // One card, a row each: its icon, a small label over its value, and its action.
  return <section aria-label="Book" className="min-w-0">
    <BuildHeading title="Book" detail="What the book is made of." />
    <dl className="divide-y divide-gray-200 rounded-lg border border-gray-400 bg-white px-3">
      {rows.map((row) => <div key={row.label} className="flex min-h-16 items-center gap-3 py-3">
        <IconTile icon={row.icon} />
        <div className="min-w-0 flex-1">
          <dt className="text-xs font-medium text-gray-500">{row.label}</dt>
          <dd className={cn("truncate text-base font-medium", row.alert ? "text-red-800" : "text-gray-950")}
            title={typeof row.value === "string" ? row.value : undefined}>{row.value}</dd>
          {row.detail && <dd className="text-xs">{row.detail}</dd>}
        </div>
        <dd>{row.button}</dd>
      </div>)}
    </dl>
    <CourtPicker open={choosingCourt} value={draft.state.settings.profileId} preferredKeys={jurisdictionOrder}
      bookOnly={draft.state.import.kind === "manual"} onChange={onCourt} onClose={() => setChoosingCourt(false)} />
  </section>;
}

export function SelectField<T extends string>({ label, value, options, onChange, disabled }: {
  label: string; value: T | ""; options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void; disabled?: boolean;
}) {
  return <label className="block min-w-0 text-sm font-medium text-gray-800">{label}
    <ModalSelect id={`authorities-${label.toLowerCase().replaceAll(" ", "-")}`}
      value={value} disabled={disabled} onChange={(next) => next && onChange(next as T)}
      placeholder={null} className="mt-1" options={options} />
  </label>;
}
