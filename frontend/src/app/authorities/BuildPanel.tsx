import { BookOpen, Check, CircleAlert, Download, FileStack, FileText, ListChecks, ListOrdered, Loader2, Scale, ScrollText, SlidersHorizontal, TableProperties, Upload } from "lucide-react";
import { useEffect, useId, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Modal } from "@/app/components/modals/Modal";
import { MoreActionsMenu } from "@/app/components/shared/MoreActionsMenu";
import { Button } from "@/app/components/ui/button";
import { cn } from "@/app/lib/utils";
import { tabLabel } from "../../../../shared/authorities-order.mjs";
import { rowControl, type BookFiles } from "./AuthoritySources";
import { AuthoritiesOutputOptions, briefPdfAdvice, FinalPdfOptions } from "./AuthoritiesOutputOptions";
import { BookFrontModal, Choice, completeFederalCover, courtActions, CourtPicker, coverForm, type OwnPdfs } from "./BookFront";
import { prefetchFront } from "./FrontPreview";
import { changedSettings, pickSinglePdf, previewEdit } from "./workspaceHelpers";
import { FileInputButton } from "./FileInputButton";
import type { AuthoritiesBookSlot, AuthoritiesHost, AuthoritiesSourceIssue } from "./host";
import { FileCard, OptionCard } from "./OptionCards";
import { authoritiesProfile } from "./profiles";
import type { AuthoritiesAction, AuthoritiesBuildReceipt, AuthoritiesBuildSettings, AuthoritiesProduct,
  AuthoritiesProfileId } from "./types";

type Output = AuthoritiesProduct["outputs"][string];
export type OutputRow = { key: string; title: string; sentence: ReactNode; roles: string[];
  made?: boolean; onMade?: (made: boolean) => void; madeLocked?: boolean; onChange?: () => void };
const FILE_LABEL: Record<string, string> = { pdf: "PDF", docx: "Word", xlsx: "Excel", json: "JSON" };
const ICON: Record<string, ComponentType<{ className?: string }>> = { book: BookOpen, word: TableProperties, final: FileStack };
const ARRIVE: Keyframe[] = [{ opacity: 0, transform: "scale(.6)" }, { opacity: 1, transform: "scale(1)" }];
const GLOW: Keyframe[] = [{ boxShadow: "0 0 0 0 rgb(185 28 28 / 0)" },
  { boxShadow: "0 0 0 3px rgb(185 28 28 / .22), 0 0 22px 2px rgb(185 28 28 / .28)", offset: 0.3 },
  { boxShadow: "0 0 0 0 rgb(185 28 28 / 0)" }];
const tint = (color: string, share: number) => `color-mix(in srgb, ${color} ${share}%, transparent)`;
function glow(row: HTMLElement): Keyframe[] {
  const color = getComputedStyle(row).getPropertyValue("--output-glow").trim();
  return !color ? GLOW : [{ boxShadow: `0 0 0 0 ${tint(color, 0)}` },
    { boxShadow: `0 0 0 3px ${tint(color, 22)}, 0 0 22px 2px ${tint(color, 28)}`, offset: 0.3 },
    { boxShadow: `0 0 0 0 ${tint(color, 0)}` }];
}
const listed = (names: string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
const buildAction = "h-8 shrink-0 gap-1.5 border-gray-300 px-2.5 text-[0.8125rem] font-medium text-accent-800 hover:bg-accent-50 hover:text-accent-900 [&_svg]:size-3.5";

function IconTile({ icon: Icon, muted = false }: { icon: ComponentType<{ className?: string }>; muted?: boolean }) {
  return <span aria-hidden="true" className={cn("grid size-10 shrink-0 place-items-center rounded-lg border border-gray-200 bg-gray-50",
    muted ? "text-gray-400" : "text-gray-800")}><Icon className="size-5" /></span>;
}
function BuildHeading({ id, title, detail }: { id?: string; title: string; detail?: string }) {
  return <header className="mb-3">
    <h3 id={id} className="text-base font-semibold leading-6 text-gray-950">{title}</h3>
    {detail && <p className="text-[0.8125rem] leading-5 text-gray-600">{detail}</p>}
  </header>;
}
function MadeSwitch({ checked, disabled, labelledBy, onChange }: {
  checked: boolean; disabled: boolean; labelledBy: string; onChange: (checked: boolean) => void;
}) {
  return <span className="relative inline-flex shrink-0">
    <input type="checkbox" role="switch" checked={checked} disabled={disabled} aria-labelledby={labelledBy}
      onChange={(event) => onChange(event.target.checked)}
      className="peer absolute inset-0 z-10 m-0 cursor-pointer opacity-0 disabled:cursor-default" />
    <span aria-hidden="true" className={cn("flex h-6 w-11 items-center rounded-full border p-0.5 transition-colors motion-reduce:transition-none peer-focus-visible:ring-2 peer-focus-visible:ring-accent-600 peer-focus-visible:ring-offset-2 peer-disabled:opacity-50",
      checked ? "border-accent-700 bg-accent-700" : "border-gray-400 bg-gray-100")}>
      <span className={cn("size-[1.125rem] rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none",
        checked ? "translate-x-5" : "border border-gray-300")} />
    </span>
  </span>;
}

export function OutputDock({ draft, rows, busy, building, progress, note, linkWarnings, onBuild, onCancel, onDownload,
  heading = { title: "Outputs" }, action = { label: "Build", icon: BookOpen } }: {
  draft: AuthoritiesProduct; rows: OutputRow[]; busy: boolean; building: boolean;
  progress: string; note: string; linkWarnings?: AuthoritiesBuildReceipt["linkWarnings"];
  onBuild: () => void; onCancel: () => void;
  onDownload: (documentId: string, versionId: string, filename: string) => void;
  heading?: { title: string; detail?: string }; action?: { label: string; icon: ComponentType };
}) {
  const { outputs } = draft, id = useId(), ActionIcon = action.icon;
  const list = useRef<HTMLUListElement>(null);
  const versions = Object.keys(outputs).map((role) => `${role}:${outputs[role].versionId}`).join(",");
  const seen = useRef({ id: draft.id, versions });
  useEffect(() => {
    if (building) return;
    const before = seen.current;
    seen.current = { id: draft.id, versions };
    if (before.id !== draft.id || before.versions === versions ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const kept = new Set(before.versions.split(","));
    list.current?.querySelectorAll<HTMLElement>("[data-output]").forEach((row) => {
      if ((row.dataset.roles ?? "").split(" ").some((role) => outputs[role] && !kept.has(`${role}:${outputs[role].versionId}`))) {
        row.querySelectorAll<HTMLElement>("[data-arrive]").forEach((item) => item.animate?.(ARRIVE, { duration: 180, easing: "ease-out" }));
        row.animate?.(glow(row), { duration: 1800, easing: "ease-out" });
      }
    });
  }, [versions, building, draft.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const built = rows.filter(({ roles, made }) => made !== false && roles.some((role) => outputs[role]));
  const everything = rows.flatMap(({ roles, made }) => made === false ? [] : roles.flatMap((role) => outputs[role] ? [outputs[role]] : []));
  const status = building ? progress || "Building…" : note
    || (built.length ? `${listed(built.map(({ title }) => title))} ${built.length === 1 ? "is" : "are"} ready.` : "");
  return <section aria-labelledby={`${id}-outputs`} className="min-w-0">
    <BuildHeading id={`${id}-outputs`} title={heading.title} detail={heading.detail} />
    <ul ref={list} className="grid gap-3">
      {rows.map((row) => {
        const files = row.made === false ? [] : row.roles.flatMap((role) => outputs[role] ? [[role, outputs[role]] as [string, Output]] : []);
        const titleId = `${id}-${row.key}`, off = row.made === false;
        return <li key={row.key} data-output={row.key} data-roles={row.roles.join(" ")}
          className={cn("rounded-lg border bg-white px-3 pb-3 pt-3", off ? "border-gray-300" : "border-gray-400")}>
          <div className="flex items-start gap-3">
            <IconTile icon={ICON[row.key] ?? FileText} muted={off} />
            <div className="min-w-0 flex-1">
              <div className="flex min-h-6 items-center justify-between gap-2">
                <h4 id={titleId} className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-gray-950">
                  <span className="truncate">{row.title}</span>
                  <Check data-arrive aria-label={files.length ? "Built" : undefined} aria-hidden={!files.length || undefined}
                    className={cn("size-4 shrink-0 text-gray-950", !files.length && "invisible")} /></h4>
                {row.made === undefined ? <span className="text-xs text-gray-500">Always</span>
                  : <MadeSwitch checked={row.made} labelledBy={titleId} disabled={busy || !!row.madeLocked || !row.onMade}
                    onChange={(made) => row.onMade?.(made)} />}
              </div>
              {row.sentence && <p className="mt-0.5 text-xs leading-4 text-gray-600">{row.sentence}</p>}
            </div>
          </div>
          <div className="mt-3 border-t border-gray-200 pt-3"><div className="flex min-h-8 flex-wrap items-center gap-1.5">
            {files.length ? files.map(([role, output], index) => <button key={role} type="button" data-arrive title={output.filename}
              aria-label={`Download ${output.filename}`} onClick={() => onDownload(output.documentId, output.versionId, output.filename)}
              className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-md border border-gray-950 bg-gray-950 px-2.5 text-xs font-medium text-white outline-none hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-accent-600 focus-visible:ring-offset-1">
              <Download className="size-3.5 shrink-0" />
              <span className="truncate">{role === "link-report" ? linkWarnings?.length
                ? `${linkWarnings.length} citation${linkWarnings.length === 1 ? "" : "s"} not linked` : "Unlinked citations"
                : files.filter(([key]) => key !== "link-report").length > 1 && /^book-\d+$/u.test(role) ? `Volume ${index + 1}`
                : FILE_LABEL[output.filename.split(".").at(-1)?.toLowerCase() ?? ""] ?? "Download"}</span></button>)
              : <span className="text-xs text-gray-500">{off ? "Not made" : "Not built yet"}</span>}
            {row.onChange && <Button type="button" variant="outline" className={cn(buildAction, "ml-auto")}
              aria-label={`Options for ${row.title}`} disabled={busy} onClick={row.onChange}><SlidersHorizontal />Options</Button>}
          </div></div>
        </li>;
      })}
    </ul>
    <div className="mt-3 flex min-h-10 items-center justify-end">
      <p role="status" aria-live="polite" title={status} className="line-clamp-2 text-right text-sm leading-5 text-gray-700">{status}</p></div>
    <div className="mt-2 flex items-center justify-end gap-3">
      <Button type="button" variant="outline" className="h-10 shrink-0 border-gray-400" disabled={busy || !everything.length}
        onClick={() => everything.forEach((output) => onDownload(output.documentId, output.versionId, output.filename))}>
        <Download /> Download all</Button>
      <Button type="button" className="h-10 min-w-32 shrink-0" disabled={busy && !building} onClick={building ? onCancel : onBuild}>
        {building ? <><Loader2 className="motion-safe:animate-spin" /> Cancel</> : <><ActionIcon /> {action.label}</>}</Button>
    </div>
  </section>;
}

export type ActionHandler = (action: AuthoritiesAction,
  done?: (next: AuthoritiesProduct) => void | Promise<void>, failed?: () => void) => void;

function buildOutputRows(draft: AuthoritiesProduct, briefNote: string, onAction: ActionHandler,
  onConfigure: (target: "word" | "final") => void): OutputRow[] {
  const { state } = draft, settings = state.settings, profile = authoritiesProfile(settings.profileId);
  const manual = state.import.kind === "manual";
  const wordDocument = state.import.kind === "document" && state.import.fileType === "docx";
  const book = state.outputMode !== "table", table = state.outputMode !== "book";
  const lockedMode = profile.locked?.outputMode ? `${profile.label} takes a Table of Authorities, not a book.` : undefined;
  const tabbed = (settings.citationSuffix ?? "none") !== "none";
  const makeWord = (made: boolean) => {
    onAction({ type: "set-document-output", enabled: made });
    if (!made && tabbed) onAction({ type: "set-settings", settings: { citationSuffix: "none" } });
    if (!made && table && !profile.locked?.outputMode) onAction({ type: "set-output-mode", outputMode: "book" });
  };
  return [
    { key: "book", title: "Book of Authorities", roles: Object.keys(draft.outputs).filter((role) => /^book(?:-\d+)?$/u.test(role)),
      made: manual ? undefined : book, madeLocked: !!profile.locked?.outputMode,
      onMade: (made: boolean) => onAction({ type: "set-output-mode", outputMode: made ? table ? "both" : "book" : "table" }),
      sentence: lockedMode ?? "" },
    ...manual ? [] : [wordDocument ? { key: "word", title: "Word copy", roles: ["annotated-document", "table"],
      made: state.insertIntoDocument || tabbed || table, onMade: makeWord, onChange: () => onConfigure("word"),
      sentence: "Mark the .docx file with Word's built-in legal citations feature, optionally appending a table at the end of the document." }
      : { key: "word", title: "Table of Authorities", roles: ["table", "annotated-document"],
        made: table, madeLocked: !!profile.locked?.outputMode, onChange: () => onConfigure("word"),
        onMade: (made: boolean) => onAction({ type: "set-output-mode", outputMode: made ? "both" : "book" }),
        sentence: ["Creates a Table of Authorities as a Word document.",
          state.insertIntoDocument ? "Creates a PDF that contains your brief followed by the table and the authorities." : ""].join(" ").trim() }],
    { key: "final", title: "Final PDF", roles: ["final-pdf", "link-report"], made: !!settings.finalPdf,
      onMade: (finalPdf: boolean) => onAction({ type: "set-settings", settings: { finalPdf } }), onChange: () => onConfigure("final"),
      sentence: `Creates a PDF that contains your brief followed by the book.${briefNote}` },
  ];
}

function ownPdfsPort(host: AuthoritiesHost, draft: AuthoritiesProduct, files: BookFiles, sourceIssues: Record<string, AuthoritiesSourceIssue>,
  onRelink: (role: string) => void, sourceLabel?: string): OwnPdfs {
  return {
    attach: !!host.attachBookPdf || !!files.onLibrary,
    choose: pickSinglePdf(host),
    library: files.onLibrary ? { label: sourceLabel ?? "Library", open: (slot) => files.onLibrary!(slot) } : undefined,
    kept: (slot) => {
      const own = draft.state.bookParts[slot], issue = own ? sourceIssues[own.bindingRole] : undefined;
      return own ? { filename: own.filename, role: own.bindingRole, issue: issue?.status === "missing" ? issue.reason === "permission" ? "denied" : "unavailable" : undefined } : undefined;
    },
    read: host.readSource ? (role) => host.readSource!(draft, role) : undefined,
    relink: onRelink,
  };
}

function federalCoverState(state: AuthoritiesProduct["state"], bookContents: boolean) {
  const generated = bookContents && coverForm(state.settings.profileId) === "federal" && !state.bookParts.cover;
  const coverReady = !generated || completeFederalCover(state.cover);
  const roleReady = !generated || !!state.settings.bookRole;
  const note = !coverReady ? "Add the cover details to build." : !roleReady ? "Choose who is filing to build." : "";
  const coverDetail = generated && !(coverReady && roleReady) ? "Details required" : `Generated${state.cover.title ? ` · ${state.cover.title}` : ""}`;
  return { note, coverDetail };
}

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
  const wordDocument = state.import.kind === "document" && state.import.fileType === "docx";
  const book = state.outputMode !== "table";
  const bookContents = book || !!settings.finalPdf;
  const { note, coverDetail } = federalCoverState(state, bookContents);
  const briefSlot = wordDocument && convertsWord === false;
  const brief = state.bookParts.brief ?? undefined;
  const lockedMode = profile.locked?.outputMode ? `${profile.label} takes a Table of Authorities, not a book.` : undefined;
  const pdfs = ownPdfsPort(host, draft, files, sourceIssues, onRelink, sourceLabel);
  const rows = buildOutputRows(draft, briefSlot && !brief ? " Note: Requires you to upload your brief as a PDF." : "", onAction, setOutput);
  const applyAll = (actions: AuthoritiesAction[]) => actions.forEach((action) => onAction(action));
  // The book on the left, the outputs and Build on the right, one above the other where narrow.
  return <section className="@container/build mt-3 rounded-xl border border-gray-300 bg-white p-4 shadow-sm">
    <div className="grid items-start gap-6 @min-[46rem]/build:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]">
      <BookRows draft={draft} busy={busy} book={bookContents} lockedMode={lockedMode} pdfs={pdfs} onFront={setFront}
        jurisdictionOrder={jurisdictionOrder} onCourt={(profileId) => applyAll(courtActions(state, profileId))}
        coverDetail={coverDetail}
        indexDetail={`Generated · ${(settings.indexShows ?? "tabs") === "tabs-and-pages" ? "tabs and pages" : "tabs"}`}
        tabs={tabs} missing={missing} finding={finding} onReview={onReview} />
      <OutputDock draft={draft} rows={rows} busy={busy} building={building} progress={progress} note={note}
        linkWarnings={linkWarnings} onBuild={note ? () => setFront("Cover") : onBuild} onCancel={onCancel} onDownload={onDownload} />
    </div>
    {front && <BookFrontModal host={host} draft={draft} busy={busy} step={front} jurisdictionOrder={jurisdictionOrder} pdfs={pdfs}
      onOwn={(slot, chosen) => files.onSelected?.(slot, chosen)}
      onClose={() => setFront(undefined)} onActions={applyAll} />}
    {output && <OutputModal title={output === "word" ? rows[1].title : "Final PDF"} draft={draft} busy={busy}
      onClose={() => setOutput(undefined)} onActions={applyAll}>
      {(view, act) => <OutputModalBody output={output} wordDocument={wordDocument} book={book} view={view} busy={busy}
        firstTab={tabLabel(1, settings.tabStyle, settings)} lockedDelivery={profile.locked?.settings?.tableDelivery}
        briefSlot={briefSlot} brief={brief} draft={draft} files={files} act={act} onAction={onAction} />}
    </OutputModal>}
  </section>;
}

function OutputModalBody({ output, wordDocument, book, view, busy, firstTab, lockedDelivery, briefSlot, brief, draft, files, act, onAction }: {
  output: "word" | "final"; wordDocument: boolean; book: boolean; view: AuthoritiesProduct; busy: boolean;
  firstTab: string; lockedDelivery?: AuthoritiesBuildSettings["tableDelivery"]; briefSlot: boolean;
  brief?: NonNullable<AuthoritiesProduct["state"]["bookParts"]["brief"]>; draft: AuthoritiesProduct; files: BookFiles;
  act: ActionHandler; onAction: ActionHandler;
}) {
  const onMade = (made: boolean) => act({ type: "set-output-mode", outputMode: made ? book ? "both" : "table" : "book" });
  if (output === "final") return <FinalPdfOptions value={view.state.settings} disabled={busy}
    onChange={(changed) => act({ type: "set-settings", settings: changed })}
    brief={briefSlot ? <BriefPdf draft={draft} busy={busy} part={brief} onAction={onAction} onPick={files.onPick} onFiles={files.onFiles} /> : undefined} />;
  if (!wordDocument) return <TableOptions draft={view} busy={busy} onAction={act} pdfBrief onMade={onMade} />;
  return <>
    <AuthoritiesOutputOptions disabled={busy} value={{ ...view.state.settings, insertIntoDocument: view.state.insertIntoDocument }}
      lockedDelivery={lockedDelivery} firstTab={firstTab} onChange={({ insertIntoDocument, ...changed }) => {
        if (insertIntoDocument !== undefined) act({ type: "set-document-output", enabled: insertIntoDocument });
        if (Object.keys(changed).length) act({ type: "set-settings", settings: changed });
      }} />
    <TableOptions draft={view} busy={busy} onAction={act} onMade={onMade} />
  </>;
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
    <div className="grid gap-5 pb-4">{children(view, (action) => setView((current) => previewEdit(current, action) ?? current))}</div>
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
      {pdfBrief && <Choice label="Table" value={state.settings.tableDelivery}
        disabled={busy || !!profile.locked?.settings?.tableDelivery}
        onChange={(tableDelivery) => onAction({ type: "set-settings", settings: { tableDelivery } })}
        options={[{ value: "native-append", label: "Word’s table" }, { value: "ruled-append", label: "Ruled table" },
          { value: "linked-append", label: "Linked table" },
          { value: "native-marks", label: "Marked citations only" }]} />}
      <Choice label="Cited at" value={state.settings.tableLocation} disabled={busy}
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
  const row = (label: string, icon: ComponentType<{ className?: string }>, value: ReactNode,
    button: ReactNode, detail?: ReactNode, alert?: boolean) => ({ label, icon, value, button, detail, alert });
  const frontBtn = (label: string, onClick: () => void, on = true) => <Button type="button" variant="outline"
    className={action} aria-label={label} disabled={busy || !on} onClick={onClick}><SlidersHorizontal />Change</Button>;
  const rows = [
    row("Court", Scale, authoritiesProfile(draft.state.settings.profileId).label, frontBtn("Change the court", () => setChoosingCourt(true))),
    row("Cover", FileText, book ? part("cover") : lockedMode, frontBtn("Change the cover", () => onFront("Cover"), book),
      undefined, book && (coverDetail === "Details required" && !draft.state.bookParts.cover || !!pdfs.kept?.("cover")?.issue)),
    row("Index", ListOrdered, book ? part("index") : lockedMode, frontBtn("Change the index", () => onFront("Index"), book),
      book && <span className="text-gray-500">Bookmarks: {draft.state.settings.bookmarks === "headings" ? "the source's own headings" : "highlighted passages"}</span>,
      book && !!pdfs.kept?.("index")?.issue),
    row("Pages", ScrollText, book ? pagesSummary(draft.state.settings) : lockedMode, frontBtn("Change the pages", () => onFront("Pages"), book),
      book && draft.state.settings.caseLinks && <span className="text-gray-500">Each case’s link printed on its first page</span>),
    row("Tabs", missing && !finding ? CircleAlert : FileStack, `${tabs} ${tabs === 1 ? "authority" : "authorities"}`,
      <Button type="button" variant="outline" className={action} aria-label="Review the authorities without a PDF"
        disabled={busy || !missing} onClick={onReview}><ListChecks />Review</Button>,
      // While sources are still being gathered, an authority without a PDF may yet get one.
      <span className={missing && !finding ? "font-medium text-red-800" : "text-gray-500"}>
        {!missing ? "Each with a PDF" : finding ? `Looking for PDFs for ${missing}` : `${missing} without a PDF`}</span>),
  ];
  // One card, a row each: its icon, a small label over its value, and its action.
  return <section aria-label="Book" className="min-w-0">
    <BuildHeading title="Book" />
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
