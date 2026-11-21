import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleAlert, ExternalLink, Eye, FileCheck2, FilePlus2, FileType2, FileX2, LockKeyhole,
  ChevronDown, FolderInput, FolderSearch, Loader2, Pencil, Plus, RotateCw, ScrollText, SlidersHorizontal, Square, Upload } from "lucide-react";
import { Modal } from "@/app/components/modals/Modal";
import { MoreActionsMenu } from "@/app/components/shared/MoreActionsMenu";
import { ActionMenu } from "@/app/components/ui/action-menu";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { cn } from "@/app/lib/utils";
import { FileInputButton } from "./FileInputButton";
import { TabFormatModal } from "./TabFormatModal";
import { authorityName, authorityLabel, authorityCitationLine, authorityNameItalic, requiresBilingualSources,
  requiresPdf, sourceLanguageLabel, relinkable } from "./authorityPresentation";
import type { AuthoritiesAction, AuthoritiesBookSupplement, AuthoritiesDraft, AuthoritiesProduct,
  AuthorityIdentity, AuthorityOccurrence } from "./types";
import type { AuthoritiesBookSlot, AuthoritiesFile, AuthoritiesSourceIssue } from "./host";
import { SourceOcrInline } from "./AuthoritiesHighlightEditor";
import type { SourceOcrPanel, SourceOcrStatus } from "./sourceOcr";
import type { SourceCopy } from "./sourceCopies";
import canliiLogo from "./canlii.ico";

const control = "h-8 shrink-0 border-gray-300 px-2.5 text-[0.8125rem]";
/** A row's action: quiet, as the citation bar's, one width and icon size wherever a list of sources
 *  or book parts shows them, an icon alone where the list (a `@container/sources`) is narrow. */
export const rowControl = "inline-flex h-8 w-10 shrink-0 items-center justify-center gap-1.5 rounded-md border border-gray-300 bg-white px-1 text-[0.8125rem] font-medium text-gray-700 outline-none hover:bg-gray-50 hover:text-gray-950 focus-visible:ring-2 focus-visible:ring-accent-600 disabled:pointer-events-none disabled:text-gray-400 [&_svg]:size-3.5 [&_svg]:shrink-0 @min-[44rem]/sources:w-[5.625rem] @min-[44rem]/sources:px-2";
export const rowLabel = "hidden @min-[44rem]/sources:inline";
type LookupFailure = NonNullable<AuthorityIdentity["sourceLookupFailure"]>;
const lookupReason = ({ reason, detail, provider = "A2AJ" }: LookupFailure) => ({
  "rate-limited": `${provider} is limiting requests`, timeout: `${provider} took too long to answer`,
  unreachable: `${provider} couldn't be reached`, error: `${provider} answered with an error`,
  defect: `Authorities failed with an error of its own (${detail ?? "no message"})`,
})[reason];
/** Why the publisher's original is not there, when its download did not bring it. */
const publisherReason = ({ sourceDownloadFailure }: AuthorityIdentity) => sourceDownloadFailure === "refused"
  ? "Automatic downloads don't work from this page's address." : sourceDownloadFailure === "failed"
    ? "Couldn't download the PDF from the publisher." : "The publisher blocked the automatic download.";
const clock = (time: number) => new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const MINUTE = 60_000;
/** Rows drawn in one frame: about half a screen of them. */
const SLICE = 12;
export type AuthorityPanelProps = {
  authorities: AuthorityIdentity[]; tabs: ReadonlyMap<string, string>; busy: boolean;
  sourceIssues: Record<string, AuthoritiesSourceIssue>;
  onAction: (action: AuthoritiesAction) => void; onAdd: () => void;
  onPick?: (id: string) => void; onAttach: (id: string, file?: File) => void;
  onLibrary?: (id: string) => void; sourceLabel?: string;
  onRelink: (role: string) => void; onOpenSource?: (role: string) => void;
  onRetrySource?: (id: string) => void;
  onEditIdentity: (authority: AuthorityIdentity) => void;
  onWatchFolder?: () => void; watchedFolder?: string;
  /** Each authority's book copy, by authority: every row the book reproduces has its line. */
  copies?: ReadonlyMap<string, SourceCopy>;
  /** Each authority's group in the book ("Cases", "Legislation", ...), by authority. */
  groups?: ReadonlyMap<string, string>;
};
/** The book's own PDFs, chosen from a file, a picker or the library. */
export type BookFiles = {
  onFiles: (slot: AuthoritiesBookSlot, files: File[], supplementId?: string) => void;
  onPick?: (slot: AuthoritiesBookSlot, multiple: boolean, supplementId?: string) => void;
  onLibrary?: (slot: AuthoritiesBookSlot, supplementId?: string) => void;
  /** Adds a PDF already chosen (the cover's or the index's, from its step), with its kept file handle. */
  onSelected?: (slot: AuthoritiesBookSlot, selected: AuthoritiesFile) => void;
};
type PanelProps = AuthorityPanelProps & {
  state: AuthoritiesDraft; occurrences: AuthorityOccurrence[];
  onPickMany?: () => void; onLibraryAdd?: () => void; onFiles?: (files: File[]) => void;
  ocr?: SourceOcrPanel;
  /** Sources still being gathered in the background: a row without its PDF yet says it is being looked for. */
  finding?: boolean;
  /** Any other PDF in the book, each under a tab of its own after the authorities: listed with them,
   *  and added here where the authorities come from a brief. */
  others?: BookFiles & { parts: Array<{ part: AuthoritiesBookSupplement; tab: string }> };
  /** The import's choices about sources, shown above the list. */
  settings?: ReactNode;
  onSourceHelp?: () => void;
  /** Where the list gathers several documents' authorities: the documents citing each, by authority. */
  citedIn?: ReadonlyMap<string, string>;
};
export function Sources({ draft, ...props }: Omit<PanelProps, "state"> & { draft: AuthoritiesProduct }) {
  return <SourcePanel {...props} state={draft.state} />;
}

function SourcePanel({ state, authorities, tabs, occurrences, busy, sourceIssues,
  onAction, onAdd, onPickMany, onLibraryAdd, onFiles, onPick, onLibrary,
  sourceLabel = "Library", onAttach, onRelink, onOpenSource, onRetrySource, onEditIdentity, onWatchFolder, watchedFolder,
  ocr, copies, groups, others, settings, onSourceHelp, finding = false, citedIn }: PanelProps) {
  const [tabSettings, setTabSettings] = useState(false), [settingsOpen, setSettingsOpen] = useState(false);
  // A row is drawn again only when what it shows changes. The workspace's own changes (a source opened, a
  // status line) give the panel new callbacks each time; the rows get stable ones that call the latest.
  const live = useRef({ onAction, onPick, onLibrary, onAttach, onRelink, onOpenSource, onRetrySource, onEditIdentity, authorities, ocr });
  live.current = { onAction, onPick, onLibrary, onAttach, onRelink, onOpenSource, onRetrySource, onEditIdentity, authorities, ocr };
  // One file input serves the whole list; a row that asks for it says where its file goes.
  const picker = useRef<HTMLInputElement>(null), picked = useRef<(file: File) => void>(undefined);
  const calls = useMemo(() => ({ action: (action: AuthoritiesAction) => live.current.onAction(action),
    relink: (role: string) => live.current.onRelink(role), open: (role: string) => live.current.onOpenSource?.(role),
    choose: (to: (file: File) => void) => { picked.current = to; picker.current?.click(); },
    rows: new Map<string, RowCalls>() }), []);
  const callsFor = (id: string) => {
    let row = calls.rows.get(id);
    if (!row) calls.rows.set(id, row = {
      pick: () => { if (live.current.onPick) live.current.onPick(id); else calls.choose((file) => live.current.onAttach(id, file)); },
      library: () => live.current.onLibrary?.(id),
      attach: (file?: File) => live.current.onAttach(id, file), retry: () => live.current.onRetrySource?.(id),
      edit: () => { const authority = live.current.authorities.find((item) => item.id === id); if (authority) live.current.onEditIdentity(authority); } });
    return row;
  };
  const recognition = useMemo(() => ocr && {
    begin: (...args: Parameters<SourceOcrPanel["begin"]>) => live.current.ocr!.begin(...args),
    stop: (...args: Parameters<SourceOcrPanel["stop"]>) => live.current.ocr!.stop(...args) }, [!!ocr]); // eslint-disable-line react-hooks/exhaustive-deps
  const orderKey = authorities.map(({ id }) => id).join("\0");
  const shown = useMemo(() => orderKey ? orderKey.split("\0") : [], [orderKey]);
  const headed = authorities.some(({ id }) => groups?.get(id) && groups.get(id) !== "Authorities");
  // A long list opens a screen of rows at a time, one slice a frame, so drawing it never holds the page.
  const [drawn, setDrawn] = useState(SLICE);
  useEffect(() => {
    if (drawn >= authorities.length) return;
    const frame = requestAnimationFrame(() => setDrawn((count) => count + SLICE));
    return () => cancelAnimationFrame(frame);
  }, [drawn, authorities.length]);
  const longestTab = [...authorities.map((authority) => authority.excluded ? "Excluded" : tabs.get(authority.id) ?? ""),
    ...others?.parts.map(({ tab }) => tab) ?? []].reduce((longest, tab) => tab.length > longest.length ? tab : longest, "");
  return <><section className="@container/sources mt-3 rounded-xl border border-gray-300 bg-white shadow-sm">
    <div className="p-3 sm:p-4"
      onDragOver={(event) => { if (!busy && onFiles && event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={(event) => {
        if (!busy && onFiles && event.dataTransfer.files.length) {
          event.preventDefault(); onFiles(Array.from(event.dataTransfer.files));
        }
      }}>
      {/* The list's actions in one row, Settings first; its choices open under the row. */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {settings && <Button type="button" variant="outline" aria-expanded={settingsOpen} className={cn(control,
          settingsOpen && "border-accent-600 bg-accent-50 text-accent-800 hover:bg-accent-50")} onClick={() => setSettingsOpen((open) => !open)}>
          <SlidersHorizontal /> Source settings <ChevronDown className={cn("transition-transform motion-reduce:transition-none", settingsOpen && "rotate-180")} /></Button>}
        {onWatchFolder && <Button type="button" variant="outline" className={control}
          disabled={busy && !watchedFolder} onClick={onWatchFolder}
          title={watchedFolder ? "Stop watching this folder"
            : "Choose the folder Chrome saves into, such as Downloads\\Authorities; Chrome won't share Downloads itself. PDFs saved there are added to the authorities that need them."}>
          {watchedFolder ? <><Loader2 className="motion-safe:animate-spin" />Watching {watchedFolder}<Square className="fill-current" /></>
            : <><FolderInput /> Auto-fetch from folder</>}</Button>}
        {state.outputMode !== "table" && <Button type="button" variant="outline" className={control}
          disabled={busy} onClick={() => setTabSettings(true)}>Tab labels</Button>}
        {onFiles && (onPickMany ? <Button type="button" variant="outline" className={control}
          disabled={busy} onClick={onPickMany}><FilePlus2 /> Upload</Button>
          : <FileInputButton multiple disabled={busy} label="Upload" accept=".pdf,application/pdf"
            onFiles={onFiles} variant="outline" compact />)}
        {onLibraryAdd && <Button type="button" variant="outline" className={control} disabled={busy}
          onClick={onLibraryAdd}><FolderSearch /> {sourceLabel}</Button>}
        {onSourceHelp && <Button type="button" variant="outline" className={control} disabled={busy}
          onClick={onSourceHelp}>Find missing PDFs</Button>}
      </div>
      {settings && settingsOpen && <div className="mb-3 rounded-lg border border-gray-300 bg-gray-50 p-3">{settings}</div>}
      {onRetrySource && <LookupFailures authorities={authorities} busy={busy} onRetry={onRetrySource} />}
      {/* A list whose sources go in as excerpts or whole keeps room for Excerpt and Whole beside the actions on every row. */}
      <div role="list" aria-label="Authority tab slots"
        className="grid grid-cols-[fit-content(8rem)_1rem_minmax(0,1fr)] gap-x-3 overflow-hidden rounded-lg border border-gray-300 bg-white @min-[30rem]/sources:grid-cols-[fit-content(8rem)_1rem_minmax(0,1fr)_2.5rem_minmax(8rem,max-content)] @min-[44rem]/sources:grid-cols-[fit-content(8rem)_1rem_minmax(0,1fr)_5.625rem_minmax(17rem,max-content)]">
        {/* The tab column is as wide as the longest tab of the whole list from the first frame, not of the rows
            drawn so far: "Tab 100" drawn after "Tab 13" would move every row. */}
        <span aria-hidden className="invisible col-start-1 row-start-1 h-0 overflow-hidden whitespace-nowrap pl-3 text-[0.8125rem] font-medium tabular-nums">
          {longestTab.startsWith("Tab ") ? <><span className={rowLabel}>{longestTab}</span>
            <span className="@min-[44rem]/sources:hidden">{longestTab.slice(4)}</span></> : longestTab}</span>
        {authorities.slice(0, drawn).map((authority, index) => <Fragment key={authority.id}>
          {/* Each group under its heading, as the book and the table set them out. */}
          {headed && groups?.get(authority.id) !== groups?.get(authorities[index - 1]?.id) &&
            <p className={GROUP}>{groups?.get(authority.id)}</p>}
          <AuthorityRow authority={authority} busy={busy} finding={finding && !authority.excluded}
          caseWarning={!authority.excluded && authority.citedCase && !state.discrepancyDecisions?.[authority.citedCase.id] ? authority.citedCase : undefined}
          order={shown} copy={copies?.get(authority.id)} choosing={!!copies?.size}
          tab={authority.excluded ? "Excluded" : tabs.get(authority.id)} citedIn={citedIn?.get(authority.id)}
          citationLine={authorityCitationLine(state, authority)} italicName={authorityNameItalic(state, authority)}
          needsPdf={!authority.excluded && requiresPdf(state, authority)}
          requireLanguages={requiresBilingualSources(state, authority)} sourceIssues={sourceIssues}
          editableIdentity={state.import.kind === "manual" || !!authority.userAdded}
          rebuildsFromText={state.settings.sourceMode !== "manual-originals"}
          removable={!occurrences.some(({ authorityId }) => authorityId === authority.id)}
          onAction={calls.action} onPick={callsFor(authority.id).pick}
          onLibrary={onLibrary ? callsFor(authority.id).library : undefined} sourceLabel={sourceLabel}
          onAttach={callsFor(authority.id).attach} onRelink={calls.relink}
          onOpen={onOpenSource ? calls.open : undefined} onRetry={onRetrySource ? callsFor(authority.id).retry : undefined}
          onEditIdentity={callsFor(authority.id).edit} ocr={recognition}
          recognition={sourceRecognition(authority, ocr)} /></Fragment>)}
        {drawn >= authorities.length && <>{headed && !!others?.parts.length && <p className={GROUP}>Documents</p>}
        {others?.parts.map(({ part, tab }) => <OtherPdfRow key={part.id} part={part} tab={tab} busy={busy}
          issue={sourceIssues[part.bindingRole]} files={others} sourceLabel={sourceLabel} choose={calls.choose}
          onAction={onAction} onRelink={onRelink} onOpen={onOpenSource} />)}</>}
        {!authorities.length && !others?.parts.length && <p className="col-span-full px-4 py-8 text-center text-sm text-gray-500">Add sources to begin.</p>}
      </div>
      <Button type="button" variant="outline" className={cn(control, "mt-3")} disabled={busy} onClick={onAdd}><Plus /> Add source</Button>
      <input ref={picker} className="sr-only" tabIndex={-1} type="file" accept=".pdf,application/pdf"
        disabled={busy} aria-label="Upload a PDF" onChange={(event) => {
          const file = event.target.files?.[0]; event.target.value = "";
          if (file) picked.current?.(file);
        }} />
    </div>
  </section>
  {tabSettings && <TabFormatModal settings={state.settings} busy={busy} onClose={() => setTabSettings(false)}
    onSave={(settings) => onAction({ type: "set-settings", settings })} />}</>;
}

type RowCalls = { pick: () => void; library: () => void; attach: (file?: File) => void; retry: () => void; edit: () => void };
/** The unfinished source of a bilingual pair reports in its row. Finished jobs leave the citation visible. */
const sourceRecognition = (authority: AuthorityIdentity, ocr?: SourceOcrPanel) =>
  (authority.source.kind === "attached" ? authority.source.sources : [])
    .flatMap(({ bindingRole }) => ocr?.tracked[bindingRole] ?? []).find(({ state }) => state !== "done");
const AuthorityRow = memo(Row);
function Row({ authority, tab, citationLine, italicName, busy, needsPdf, requireLanguages, sourceIssues,
  editableIdentity, rebuildsFromText, removable, sourceLabel, onAction, onPick, onLibrary, onAttach,
  onRelink, onOpen, onRetry, onEditIdentity, order, ocr, recognition, copy, choosing, finding = false, citedIn, caseWarning }: {
  order: string[]; copy?: SourceCopy; choosing: boolean; finding?: boolean; citedIn?: string;
  caseWarning?: AuthorityIdentity["citedCase"];
  authority: AuthorityIdentity; tab?: string; citationLine: string; busy: boolean; needsPdf: boolean;
  /** The name is a style of cause or title, set in italics. */
  italicName: boolean;
  requireLanguages: boolean; sourceIssues: Record<string, AuthoritiesSourceIssue>;
  editableIdentity: boolean; rebuildsFromText: boolean; removable: boolean; sourceLabel: string;
  onAction: (action: AuthoritiesAction) => void; onPick: () => void; onLibrary?: () => void;
  onAttach: (file?: File) => void; onRelink: (role: string) => void;
  onOpen?: (role: string) => void; onEditIdentity: () => void;
  onRetry?: () => void;
  ocr?: Omit<SourceOcrPanel, "tracked">;
  recognition?: SourceOcrStatus;
}) {
  // A case the note cites by its citation alone is known by the name the sentence it hangs from gives it.
  const name = authority.displayName || authority.name || authority.mentionedAs || "";
  const nameLabel = authority.kind === "case" ? "Style of cause" : "Title";
  const [editing, setEditing] = useState(false), [linking, setLinking] = useState(false);
  const sources = authority.source.kind === "attached" ? authority.source.sources : [];
  const title = authorityName(authority);
  const issue = sources.find(({ bindingRole }) => relinkable(sourceIssues[bindingRole]));
  const loaded = sources.length && sources.every(({ bindingRole }) => !sourceIssues[bindingRole]);
  const missingLanguage = requireLanguages && !sources.some(source => source.language === "bilingual") &&
    !(sources.some(source => source.language === "en") && sources.some(source => source.language === "fr"));
  // A court that files both languages takes another PDF until it has them; then a PDF replaces.
  const replacement = sources.length && !missingLanguage ? "Replace" : "Upload";
  // The original the publisher's download did not bring: its row opens the publisher while the PDF
  // is missing, and its options do beside a PDF built from source text. A source's own address opens only as a web page.
  const external = authority.sourceIdentity?.externalUrl;
  const publisher = needsPdf ? /\/robocop\/captcha\//iu.test(authority.sourceVerificationUrl ?? "")
    ? (external && /^https?:\/\//iu.test(external) ? external : authority.sourceUrl) : authority.sourceVerificationUrl : undefined;
  const publisherUrl = !sources.length || missingLanguage ? publisher : undefined;
  const fromText = sources.length ? sources.every(({ origin }) => origin === "reconstructed")
    : rebuildsFromText && authority.source.kind === "resolved";
  const missing = needsPdf && !loaded;
  const uploadHint = missing && !authority.sourceIdentity && !publisherUrl &&
    authority.source.kind !== "pending-canlii" && authority.citationFormat
    ? authority.citationFormat === "database"
      ? "Database citation. Upload a PDF of the decision."
      : "Unreported decision. Upload a PDF of the decision."
    : null;
  const missingIssue = sources.map(({ bindingRole }) => sourceIssues[bindingRole]).find(Boolean);
  const lookup = !sources.length ? authority.sourceLookupFailure : undefined;
  const missingLabel = issue ? "File access was denied. Allow access to this PDF to use it."
    : lookup ? `${lookupReason(lookup)}, so this authority wasn't checked. ${lookup.reason === "rate-limited"
      ? "The app will try again" : "Retry"}, or upload the PDF.`
    : missingIssue?.status === "changed" ? "The PDF changed. Its source is being refreshed."
    : missingIssue?.status === "missing" && missingIssue.reason === "deleted"
      ? "The PDF could not be found. Upload it again."
    : publisherUrl ? publisherReason(authority)
    : authority.source.kind === "pending-canlii"
      ? "CanLII doesn't allow automatic downloads. Download the PDF from CanLII, then upload it here."
    : sources.length ? "This PDF is unavailable. Upload it again."
    : uploadHint ? uploadHint
    : "No PDF attached. Upload a PDF for this authority.";
  // Still being gathered: its PDF may yet arrive, so it is not called missing.
  const looking = finding && missing && !issue && !lookup && !publisherUrl && authority.source.kind !== "pending-canlii";
  const mark = looking ? { Icon: Loader2, tone: "animate-spin text-gray-500 motion-reduce:animate-none", label: "Looking for a PDF" }
    : missing ? { Icon: issue ? LockKeyhole
      : lookup || publisherUrl || authority.source.kind === "pending-canlii" ? CircleAlert : FileX2,
      tone: lookup ? "text-amber-700" : "text-red-700", label: missingLabel }
    : fromText ? { Icon: FileType2, tone: "text-indigo-700",
      label: !loaded ? "Will be built from source text"
        : `Built from source text${publisher ? `. ${publisherReason(authority)}` : ""}` }
    : loaded ? { Icon: FileCheck2, tone: "text-green-700",
      label: sources.map(({ filename }) => filename).join("\n") || "PDF loaded" } : null;
  const edit = () => setEditing(true);
  // The citation beside the name; a row without one gives the name both columns.
  const subline = recognition ? "" : [name ? citationLine : "", citedIn && `Cited in ${citedIn}`].filter(Boolean).join(" · ");
  const save = (value: string) => { setEditing(false);
    if (value.trim() !== name) onAction({ type: "rename-authority",
      authorityId: authority.id, displayName: value.trim() || null }); };
  // A link the sources found none for, or a better one; written without its scheme, it is a web address.
  const saveLink = (value: string) => { setLinking(false);
    const url = value.trim() && (/^https?:\/\//iu.test(value.trim()) ? value.trim() : `https://${value.trim()}`);
    if ((url || null) !== (authority.sourceUrl ?? null)) onAction({ type: "set-authority-link", authorityId: authority.id, url: url || null }); };
  // The authority in the book as an excerpt or whole, chosen among the row's actions.
  const choose = (excerpt: boolean) => onAction({ type: "set-authority-excerpt", authorityId: authority.id, excerpt });
  const statute = authority.kind === "legislation";
  const choice = <ActionMenu label={`${title} in the book`} triggerClassName={rowControl}
    items={[{ label: statute ? "Cited provisions only" : "Cited passages only",
      disabled: busy || copy?.excerpt === true || copy?.cited === false, onSelect: () => choose(true) },
      { label: statute ? "Whole statute" : authority.kind === "case" ? "Whole case" : "Whole document",
        disabled: busy || copy?.excerpt === false, onSelect: () => choose(false) }]}>
    <ScrollText /><span className={rowLabel}>{copy?.excerpt === false ? "Whole" : "Excerpt"}</span></ActionMenu>;
  const sourceLink = <a href={authority.sourceUrl} target="_blank" rel="noopener noreferrer"
    title={authority.sourceUrl} aria-label={`Open the link for ${title}`} className={rowControl}>
    <ExternalLink /><span className={rowLabel}>Link</span></a>;
  return <article role="listitem" data-authority-id={authority.id}
    className={cn("group/row col-span-full grid min-h-14 min-w-0 grid-cols-subgrid items-center gap-y-1 border-t border-gray-200 px-3 py-2 first:border-t-0 hover:bg-gray-50 [p+&]:border-t-0",
      authority.excluded && "opacity-65")}
    onDragOver={(event) => { if (!busy && (event.dataTransfer.types.includes("application/x-authority") ||
      needsPdf && event.dataTransfer.types.includes("Files"))) event.preventDefault(); }}
    onDrop={(event) => {
      const id = event.dataTransfer.getData("application/x-authority");
      if (!busy && order.includes(id)) { event.preventDefault(); event.stopPropagation();
        onAction({ type: "move-authority", authorityId: id, toIndex: order.indexOf(authority.id) }); return; }
      if (!event.dataTransfer.files.length) return;
      event.preventDefault(); event.stopPropagation();
      if (!busy && needsPdf) onAttach(event.dataTransfer.files[0]);
    }}>
    <button type="button" draggable={!busy} disabled={busy} title="Drag to reorder, or use arrow keys"
      aria-label={`Reorder ${title}`} className="min-w-6 cursor-grab truncate rounded py-2 text-left text-[0.8125rem] font-medium tabular-nums text-gray-600 focus-visible:ring-2 focus-visible:ring-accent-600"
      onDragStart={event => event.dataTransfer.setData("application/x-authority", authority.id)}
      onKeyDown={event => { if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
        event.preventDefault(); onAction({ type: "move-authority", authorityId: authority.id,
          toIndex: Math.max(0, Math.min(order.length - 1, order.indexOf(authority.id) + (event.key === "ArrowUp" ? -1 : 1))) }); }}>{tab?.startsWith("Tab ") ? <><span className={rowLabel}>{tab}</span><span className="@min-[44rem]/sources:hidden">{tab.slice(4)}</span></> : tab}</button>
    <span className="flex h-4 w-4 items-center justify-center">
      {mark && <mark.Icon role="img" aria-label={mark.label} className={cn("h-4 w-4", mark.tone)}>
        <title>{mark.label}</title></mark.Icon>}
    </span>
    {/* Name and citation side by side where the list is wide, the citation under the name where not.
        Editing the name, or a scan being recognized, takes its own place in the same cells, so the
        row never changes size or moves its actions. */}
    <div className="min-w-0 @min-[44rem]/sources:grid @min-[44rem]/sources:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @min-[44rem]/sources:items-center @min-[44rem]/sources:gap-4">
      <div className={cn("flex min-h-8 min-w-0 items-center gap-1", !subline && !recognition && "@min-[44rem]/sources:col-span-2")}>
        {editing ? <AuthorityName value={name} label={nameLabel} onSave={save} onCancel={() => setEditing(false)} />
          : linking ? <AuthorityName value={authority.sourceUrl ?? ""} label="Link" onSave={saveLink} onCancel={() => setLinking(false)} /> : <>
          <h3 className="truncate text-sm font-medium text-gray-950" title={title}>{name ? italicName ? <i>{name}</i> : name : citationLine}</h3>
          <button type="button" disabled={busy} onClick={edit} aria-label={`Edit ${nameLabel.toLocaleLowerCase()} for ${title}`}
            className="shrink-0 rounded p-1 text-gray-500 opacity-0 hover:bg-gray-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent-600 group-hover/row:opacity-100">
            <Pencil className="h-3.5 w-3.5" /></button></>}
      </div>
      {recognition && ocr ? <SourceOcrInline status={recognition} ocr={ocr} className="w-full max-w-sm" />
        : subline && <p className="line-clamp-2 text-[0.8125rem] leading-5 text-gray-500" title={subline}>{subline}</p>}
    </div>
    {/* Excerpt or Whole has its own column, so it sits in one place on every row whatever actions follow it; the actions
        end at the row's edge, so the options menu sits in one place on every row however many actions come before it. */}
    {choosing && <div className="hidden @min-[30rem]/sources:col-start-4 @min-[30rem]/sources:row-start-1 @min-[30rem]/sources:flex">
      {copy?.choosable && choice}</div>}
    <div className="col-span-3 row-start-1 flex items-center justify-end gap-1 @min-[30rem]/sources:col-span-1 @min-[30rem]/sources:col-start-5">
      {choosing && <span className="contents @min-[30rem]/sources:hidden">{copy?.choosable ? choice : <span className="w-10" />}</span>}
      {!needsPdf && authority.sourceUrl && sourceLink}
      {needsPdf && (publisherUrl
        ? <a href={publisherUrl} target="_blank" rel="noopener noreferrer"
              title="Download the PDF from the publisher, then upload it here."
              aria-label={`Open publisher for ${title}`}
              // One line, as wide as its words where the row shows them; the actions stay right-aligned.
              className={cn(rowControl, "@min-[44rem]/sources:w-auto")}>
              <ExternalLink className="h-3.5 w-3.5" /><span className={rowLabel}>Open publisher</span></a>
        : authority.source.kind === "pending-canlii"
        ? <a href={authority.source.pdfUrl} target="_blank" rel="noopener noreferrer"
            aria-label={`CanLII PDF for ${title}`}
            className={rowControl}>
            <img src={canliiLogo} alt="" className="h-4 w-4" /><span className={rowLabel}>CanLII</span></a>
        : issue ? <Button type="button" variant="ghost" className={cn(rowControl, "text-red-800")}
            disabled={busy} onClick={() => onRelink(issue.bindingRole)}><FilePlus2 />
            <span className="truncate">Allow file access</span></Button>
        : sources.length && !loaded ? <span className={cn(rowControl, "text-red-800 hover:bg-transparent")}>Unavailable</span>
        : sources.length && onOpen ? (sources.length === 1
          ? <Button type="button" variant="ghost" className={rowControl} disabled={busy || !loaded}
              aria-label={`View PDF for ${title}`} title="View" onClick={() => onOpen(sources[0].bindingRole)}><Eye /><span className={rowLabel}>View</span></Button>
          : <ActionMenu label={`View PDFs for ${title}`} triggerClassName={rowControl}
              items={sources.map((source) => ({ label: sourceLanguageLabel(source.language),
                disabled: busy || !!sourceIssues[source.bindingRole], onSelect: () => onOpen(source.bindingRole) }))}>
              <Eye className="h-3.5 w-3.5" /><span className={rowLabel}>View</span></ActionMenu>)
        // A citation that prints its own link (a news story, a report online) opens it, as CanLII's do.
        : authority.sourceUrl ? sourceLink : null)}
      {/* A lookup can change the source while this chooser is open. Its actions depend on the host,
          so the same chooser stays mounted; one available action needs no menu. */}
      {needsPdf && (onLibrary
        ? <ActionMenu label={`${replacement} PDF for ${title}`}
        triggerClassName={rowControl}
        items={[{ label: "Upload from computer", disabled: busy, onSelect: onPick },
          { label: `Choose from ${sourceLabel}`, disabled: busy, onSelect: onLibrary }]}>
        <Upload className="h-3.5 w-3.5" /><span className={rowLabel}>{replacement}</span></ActionMenu>
        : <Button type="button" variant="ghost" className={rowControl} disabled={busy}
            aria-label={`${replacement} PDF for ${title}`} title={replacement} onClick={onPick}>
            <Upload /><span className={rowLabel}>{replacement}</span></Button>)}
      <MoreActionsMenu label={`Options for ${title}`} triggerClassName="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-accent-600"
        items={[{ label: editableIdentity ? "Edit details" : "Edit title", disabled: busy,
          onSelect: () => { if (editableIdentity) onEditIdentity(); else edit(); } },
          { label: authority.sourceUrl ? "Change link" : "Add link", disabled: busy, onSelect: () => setLinking(true) },
          // A PDF built from source text in place of the publisher's original asks for the original again.
          ...((publisherUrl || fromText && publisher) && onRetry && authority.sourceDownloadFailure !== "refused"
            ? [{ label: "Retry download", disabled: busy, onSelect: onRetry }] : []),
          ...(publisher && !publisherUrl ? [{ label: "Open publisher",
            onSelect: () => window.open(publisher, "_blank", "noopener,noreferrer") }] : []),
          ...(publisherUrl && onOpen ? sources.map(source => ({
            label: `View ${sourceLanguageLabel(source.language)} PDF`, disabled: busy || !!sourceIssues[source.bindingRole],
            onSelect: () => onOpen(source.bindingRole),
          })) : []),
          ...(sources.length ? [{ label: sources.length === 1 ? "Remove PDF" : "Remove PDFs", disabled: busy,
            onSelect: () => onAction({ type: "clear-authority-source", authorityId: authority.id }) }] : []),
          { label: authority.excluded ? "Include in book" : "Leave out of book", disabled: busy,
            onSelect: () => onAction({ type: "exclude-authority", authorityId: authority.id, excluded: !authority.excluded }) },
          { label: "Delete entry", disabled: busy || !removable,
            onSelect: () => onAction({ type: "remove-authority", authorityId: authority.id }) }]} />
    </div>
    {caseWarning && <p role="status" className="col-span-full text-sm text-amber-800">
      {name ? <>The manuscript names <i>{name}</i>, but {caseWarning.citation} is <i>{caseWarning.name}</i>.</>
        : <>{caseWarning.citation} is <i>{caseWarning.name}</i>, not the case the manuscript names.</>}
      {caseWarning.named ? <> <i>{caseWarning.named.name}</i> is {caseWarning.named.citation}.</> : null} Check the citation.
    </p>}
  </article>;
}

/** Another PDF in the book, laid out as an authority's row: its tab, its file, View, Replace and Remove.
 *  Its name is the one the book's index gives it. */
function OtherPdfRow({ part, tab, busy, issue, files, sourceLabel, choose, onAction, onRelink, onOpen }: {
  part: AuthoritiesBookSupplement; tab: string; busy: boolean; issue?: AuthoritiesSourceIssue;
  files: BookFiles; sourceLabel: string; choose: (to: (file: File) => void) => void; onAction: (action: AuthoritiesAction) => void;
  onRelink: (role: string) => void; onOpen?: (role: string) => void;
}) {
  const name = part.filename.replace(/\.pdf$/iu, "").trim() || part.filename;
  const pick = () => { if (files.onPick) files.onPick("supplemental", false, part.id); else choose((file) => files.onFiles("supplemental", [file], part.id)); };
  const mark = relinkable(issue) ? { Icon: LockKeyhole, tone: "text-red-700", label: "File access was denied. Allow access to this PDF to use it." }
    : issue ? { Icon: FileX2, tone: "text-red-700", label: "This PDF is unavailable. Upload it again." }
    : { Icon: FileCheck2, tone: "text-green-700", label: part.filename };
  return <article role="listitem" data-supplement-id={part.id}
    className="group/row col-span-full grid min-h-14 min-w-0 grid-cols-subgrid items-center gap-y-1 border-t border-gray-200 px-3 py-2 first:border-t-0 hover:bg-gray-50 [p+&]:border-t-0">
    <span className="min-w-6 truncate py-2 text-[0.8125rem] font-medium tabular-nums text-gray-600">{tab.startsWith("Tab ")
      ? <><span className={rowLabel}>{tab}</span><span className="@min-[44rem]/sources:hidden">{tab.slice(4)}</span></> : tab}</span>
    <span className="flex h-4 w-4 items-center justify-center">
      <mark.Icon role="img" aria-label={mark.label} className={cn("h-4 w-4", mark.tone)}><title>{mark.label}</title></mark.Icon>
    </span>
    <h3 className="min-w-0 truncate text-sm font-medium text-gray-950" title={part.filename}>{name}</h3>
    <div className="col-span-3 flex items-center justify-end gap-1 @min-[30rem]/sources:col-span-1 @min-[30rem]/sources:col-start-5 @min-[30rem]/sources:-ml-2">
      {relinkable(issue) ? <Button type="button" variant="ghost" className={cn(rowControl, "text-red-800")} disabled={busy}
          onClick={() => onRelink(part.bindingRole)}><FilePlus2 /><span className="truncate">Allow file access</span></Button>
        : onOpen ? <Button type="button" variant="ghost" className={rowControl} disabled={busy || !!issue}
          aria-label={`View ${part.filename}`} title="View" onClick={() => onOpen(part.bindingRole)}><Eye /><span className={rowLabel}>View</span></Button>
        : <span className="w-10 @min-[44rem]/sources:w-[6.5rem]" />}
      <ActionMenu label={`Replace ${part.filename}`}
        triggerClassName={rowControl}
        items={[{ label: "Upload from computer", disabled: busy, onSelect: pick },
          ...(files.onLibrary ? [{ label: `Choose from ${sourceLabel}`, disabled: busy, onSelect: () => files.onLibrary!("supplemental", part.id) }] : [])]}>
        <Upload className="h-3.5 w-3.5" /><span className={rowLabel}>Replace</span></ActionMenu>
      <MoreActionsMenu label={`${part.filename} options`} triggerClassName="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-accent-600"
        items={[{ label: "Remove from book", disabled: busy, onSelect: () => onAction({ type: "remove-book-supplement", id: part.id }) }]} />
    </div>
  </article>;
}

const GROUP = "col-span-full border-b border-gray-200 bg-gray-50 px-3 py-2 text-sm font-semibold text-gray-900 [&:not(:first-child)]:border-t [&:not(:first-child)]:border-t-gray-300";

/** A2AJ's limit, asked again by Beaver itself. A page cannot read the Retry-After A2AJ sends with
 *  it, so Beaver waits about a minute (or until the time A2AJ named, where it could be read), asks
 *  once again, and waits twice as long each time A2AJ is still limiting. */
function useLimitRetry(limited: AuthorityIdentity[], busy: boolean, onRetry: (id: string) => void) {
  const first = limited[0]?.id, named = Math.max(0, ...limited.map(({ sourceLookupFailure }) =>
    Date.parse(sourceLookupFailure!.retryAfter ?? "") || 0));
  const [plan, setPlan] = useState<{ tries: number; due: number; named: boolean }>();
  useEffect(() => {
    const wait = (tries: number) => named > Date.now() ? { tries, due: named, named: true }
      : { tries, due: Date.now() + Math.min(MINUTE * 2 ** tries, 10 * MINUTE), named: false };
    if (!first) return setPlan(undefined);
    if (!plan || named > plan.due) return setPlan(wait(plan?.tries ?? 0));
    if (busy) return;
    const timer = setTimeout(() => { setPlan(wait(plan.tries + 1)); onRetry(first); },
      Math.max(0, plan.due - Date.now()));
    return () => clearTimeout(timer);
  }, [first, named, plan, busy, onRetry]);
  return !plan ? "" : plan.named ? `at ${clock(plan.due)}` : plan.tries ? `in about ${Math.min(2 ** plan.tries, 10)} minutes`
    : "in about a minute";
}

/** Authorities A2AJ left unchecked, by reason: its limit retried by Beaver, anything else on request. */
function LookupFailures({ authorities, busy, onRetry }: {
  authorities: AuthorityIdentity[]; busy: boolean; onRetry: (id: string) => void;
}) {
  const failed = authorities.filter((authority) => authority.sourceLookupFailure);
  const limited = failed.filter(({ sourceLookupFailure }) => sourceLookupFailure!.reason === "rate-limited");
  const again = useLimitRetry(limited, busy, onRetry);
  if (!failed.length) return null;
  const reasons = [...new Set(failed.map(({ sourceLookupFailure }) => lookupReason(sourceLookupFailure!)))];
  // Decisions sharing a style of cause in the book are told apart by their citations.
  const named = (authority: AuthorityIdentity) => authorities.filter((other) =>
    authorityName(other) === authorityName(authority)).length > 1 ? authorityLabel(authority) : authorityName(authority);
  return <div role="status" className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950">
    <CircleAlert className="h-4 w-4 shrink-0 text-amber-700" aria-hidden />
    <div className="min-w-0 flex-1">
      {reasons.map((reason) => {
        const items = failed.filter(({ sourceLookupFailure }) => lookupReason(sourceLookupFailure!) === reason);
        const names = items.map(named);
        // A few are named; more are left to their rows, each marked.
        return <p key={reason}>{reason}, so {names.length === 1 ? "this authority wasn't" : `${names.length} authorities weren't`} checked{names.length <= 3
          ? `: ${names.join("; ")}.` : ". Each is marked in the list."}
          {again && items[0].sourceLookupFailure!.reason === "rate-limited" && ` The app will try again ${again}.`}</p>;
      })}
    </div>
    {failed.length > limited.length && <Button type="button" variant="outline" className={cn(control, "bg-white")}
      disabled={busy} onClick={() => onRetry(failed[0].id)}><RotateCw />Retry</Button>}
  </div>;
}

function AuthorityName({ value, label, onSave, onCancel }: {
  value: string; label: string; onSave: (value: string) => void; onCancel: () => void;
}) {
  const [name, setName] = useState(value), finished = useRef(false);
  return <Input autoFocus aria-label={label} placeholder={`Add ${label.toLocaleLowerCase()}`} value={name}
    onChange={(event) => setName(event.target.value)}
    onBlur={() => { if (!finished.current) { finished.current = true; onSave(name); } }}
    onKeyDown={(event) => {
      if (event.key === "Enter") event.currentTarget.blur();
      if (event.key === "Escape") { finished.current = true; onCancel(); }
    }} className="h-8 w-full min-w-0 border-gray-400 text-sm md:text-sm" />;
}

/** Help requested for sources that could not be fetched: adding them by hand or from a folder. */
export function SourcesExplainer({ open, missing, onClose, onChooseFolder }: {
  open: boolean; missing: number;
  onClose: () => void;
  /** The toolbar's Auto-fetch from folder, offered while no folder is watched. */
  onChooseFolder?: () => void;
}) {
  // Without folder access (Firefox, Safari) the folder chosen is read once, not watched.
  const watches = typeof window !== "undefined" && "showDirectoryPicker" in window;
  const icon = "size-4 shrink-0";
  return <Modal open={open} onClose={onClose} size="xl" breadcrumbs={["Some sources need adding"]} fit
    secondaryAction={onChooseFolder && { label: <><FolderInput /> Choose folder</>, onClick: onChooseFolder }}
    primaryAction={{ label: "Got it", onClick: onClose }}>
    <ul className="grid gap-3 pb-4 text-sm text-gray-900">
      {[[<FileX2 key="x" aria-hidden="true" className={cn(icon, "text-red-700")} />,
        `${missing === 1 ? "1 source couldn't be fetched, so add it" : `${missing} sources couldn't be fetched, so add them`} yourself.`],
      [<img key="c" src={canliiLogo} alt="" className={icon} />, "For a case, click CanLII and save its PDF to your Auto-fetch folder."],
      [<FolderInput key="f" aria-hidden="true" className={cn(icon, "text-gray-700")} />, watches
        ? "Choose that folder once, and PDFs saved there are added automatically."
        : "Choose that folder, and the PDFs in it are added."],
      ].map(([mark, line], index) => <li key={index} className="flex items-start gap-3">{mark}<span>{line}</span></li>)}
    </ul>
  </Modal>;
}
