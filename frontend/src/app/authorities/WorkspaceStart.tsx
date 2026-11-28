import { useState } from "react";
import { BookOpen, ChevronRight, FilePlus2, FolderSearch, History, Loader2, Scale } from "lucide-react";
import { Modal } from "@/app/components/modals/Modal";
import { Pagination } from "@/app/components/shared/TablePrimitive";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { cn, formatDateTime } from "@/app/lib/utils";
import type { WorkProductMetadata } from "@/app/lib/workProducts";
import { AuthoritiesCourtField } from "./BookFront";
import { SelectField } from "./BuildPanel";
import { FileInputButton } from "./FileInputButton";
import type { AuthorityIdentity, AuthorityKind } from "./types";
import { authorityName, courtChosen, type StartPreferences } from "./workspaceHelpers";

export function Loading() {
  return <div className="beaver-loading-indicator grid h-80 place-items-center rounded-xl border border-gray-300 bg-white text-sm text-gray-600" role="status">
    <span className="inline-flex items-center"><Loader2 className="mr-2 h-4 w-4 motion-safe:animate-spin" /> Loading authorities</span>
  </div>;
}

export function AutomaticStart({ busy, onFile, onPick, onLibrary, sourceLabel = "Library" }: {
  busy: boolean; onFile: (file?: File) => void;
  onPick?: () => void; onLibrary?: () => void; sourceLabel?: string;
}) {
  return <section className="max-w-xl rounded-xl border border-gray-300 bg-white p-4 shadow-sm sm:p-5">
    <div className="flex items-center gap-3"><Scale className="h-6 w-6 shrink-0 text-accent-700" aria-hidden="true" />
      <div className="min-w-0"><h2 className="font-semibold text-gray-950">Import and review</h2>
        <p className="text-sm text-gray-600">Add a factum, brief, or other PDF or Word document.</p></div></div>
    <div className="mt-5 flex flex-wrap gap-2">
      {onPick ? <Button type="button" disabled={busy} onClick={onPick}>
        <FilePlus2 /> Add file</Button> : <FileInputButton multiple={false} disabled={busy}
          label="Add file" accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          onFiles={(files) => onFile(files[0])} />}
      {onLibrary && <Button type="button" variant="outline" className="border-gray-400"
        disabled={busy} onClick={onLibrary}><FolderSearch /> {sourceLabel}</Button>}
    </div>
  </section>;
}

export function ManualStart({ title, busy, preferences, jurisdictionOrder,
  onTitle, onPreferences, onPick, onFiles, onLibrary, sourceLabel = "Library" }: {
  title: string; busy: boolean; onTitle: (value: string) => void;
  preferences: StartPreferences; jurisdictionOrder: string[];
  onPreferences: (value: StartPreferences) => void;
  onPick?: () => void; onFiles: (files: File[]) => void;
  onLibrary?: () => void; sourceLabel?: string;
}) {
  return <section className="rounded-xl border border-gray-300 bg-white p-4 shadow-sm sm:p-5">
    <div className="flex items-center gap-3"><BookOpen className="h-6 w-6 shrink-0 text-accent-700" aria-hidden="true" />
      <div className="min-w-0"><h2 className="font-semibold text-gray-950">Build a book from PDFs</h2>
        <p className="text-sm text-gray-600">Add the authorities in the order you want them.</p></div></div>
    <label className="mt-5 block text-sm font-medium text-gray-800">Book title
      <Input value={title} onChange={(event) => onTitle(event.target.value)}
        className="mt-1 h-10 border-gray-400 md:text-base" /></label>
    <AuthoritiesCourtField value={preferences.profileId} disabled={busy}
      preferredKeys={jurisdictionOrder} className="mt-4 w-full" bookOnly
      onChange={(profileId) => onPreferences(courtChosen(preferences, profileId))} />
    <div className="mt-4 flex flex-wrap gap-2">
      {onPick ? <Button type="button" className="h-11" disabled={busy} onClick={onPick}>
        <FilePlus2 /> Add files</Button> : <FileInputButton multiple disabled={busy}
          label="Add files" accept=".pdf,application/pdf" onFiles={onFiles} />}
      {onLibrary && <Button type="button" variant="outline" className="h-11 border-gray-400"
        disabled={busy} onClick={onLibrary}><FolderSearch /> {sourceLabel}</Button>}
    </div>
  </section>;
}

/** Saved drafts, eight to a page. */
export function DraftsPanel({ drafts, loading, busy, onOpen }: { drafts: WorkProductMetadata[]; loading: boolean; busy: boolean;
  onOpen: (id: string) => void }) {
  const pages = Math.max(1, Math.ceil(drafts.length / 8));
  const [requestedPage, setPage] = useState(1), page = Math.min(requestedPage, pages);
  return <section className="overflow-hidden rounded-xl border border-gray-300 bg-white shadow-sm">
    <div className="flex min-h-12 items-center gap-2 border-b border-gray-200 px-4">
      <History className="h-4 w-4 shrink-0 text-accent-700" />
      <h2 className="font-semibold text-gray-950">Saved drafts</h2></div>
    <div className="h-[28rem] overflow-y-auto">
      {loading ? <div className="beaver-loading-indicator grid h-full place-items-center px-4 py-12 text-sm text-gray-500"
        role="status"><span className="inline-flex items-center"><Loader2
          className="mr-2 h-4 w-4 motion-safe:animate-spin" />Loading saved drafts</span></div>
        : drafts.slice((page - 1) * 8, page * 8).map((item) => <button key={item.id} type="button" disabled={busy}
        onClick={() => onOpen(item.id)} className="grid min-h-14 w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-gray-100 px-4 text-left outline-none last:border-0 hover:bg-accent-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-600">
        <span className="min-w-0"><span className="block truncate text-sm font-medium text-gray-950">{item.title}</span>
          <span className="block truncate text-xs text-gray-500">{formatDateTime(item.updatedAt)}</span></span>
        <ChevronRight className="h-4 w-4 text-gray-500" />
      </button>)}
      {!loading && !drafts.length && <p className="grid h-full place-items-center px-4 py-12 text-center text-sm text-gray-500">No saved drafts yet.</p>}
    </div>
    {!loading && !!drafts.length && <Pagination page={page} pages={pages}
      label="Saved drafts" disabled={busy} onPage={setPage} />}
  </section>;
}

export function AuthorityDetailsModal({ open, busy, authority, onClose, onSave }: {
  open: boolean; busy: boolean; authority?: AuthorityIdentity; onClose: () => void;
  onSave: (kind: AuthorityKind, citation: string, name: string | null) => void;
}) {
  const [citation, setCitation] = useState(authority?.citation ?? "");
  const [name, setName] = useState(authority ? authorityName(authority) : "");
  const [kind, setKind] = useState<AuthorityKind>(authority?.kind ?? "case");
  const submit = () => {
    if (!citation.trim()) return;
    onSave(kind, citation.trim(), name.trim() || null);
    if (!authority) { setCitation(""); setName(""); setKind("case"); }
  };
  const action = authority ? "Save" : "Add";
  return <Modal open={open} onClose={onClose} size="md"
    breadcrumbs={[authority ? "Edit source" : "Add source"]}
    fit
    primaryAction={{ label: action, disabled: busy || !citation.trim(), onClick: submit }}>
    <div className="grid gap-4 pb-5">
      <SelectField label="Type" value={kind} onChange={setKind}
        options={[{ value: "case", label: "Case" }, { value: "legislation", label: "Legislation" },
          { value: "commentary", label: "Commentary" }, { value: "other", label: "Other" }]} />
      <label className="text-sm font-medium text-gray-800">Citation
        <Input autoFocus value={citation} onChange={(event) => setCitation(event.target.value)}
          onKeyDown={(event) => event.key === "Enter" && submit()}
          className="mt-1 h-10 border-gray-400 md:text-base" /></label>
      <label className="text-sm font-medium text-gray-800">Displayed title <span className="font-normal text-gray-500">(optional)</span>
        <Input value={name} onChange={(event) => setName(event.target.value)}
          className="mt-1 h-10 border-gray-400 md:text-base" /></label>
    </div>
  </Modal>;
}

export function Status({ busy, busyText, status, error, inline = false }: { busy: boolean; busyText: string;
  status: string; error: boolean; inline?: boolean }) {
  const visible = (busy && !!busyText) || !!status;
  // The line keeps its height when empty so the step below never shifts as work starts and ends;
  // beside the steps it fills the row's free width, so a longer message never moves its box.
  return <p className={cn("flex items-center px-1 text-sm", inline ? "min-w-0 flex-1 justify-end truncate" : "mb-1 min-h-6",
    visible && "font-medium", busy && !status && "beaver-loading-indicator",
    error ? "text-red-800" : "text-gray-600")}
    role="status" aria-live="polite" aria-atomic="true" aria-busy={busy || undefined}
    title={inline ? status || undefined : undefined}>
    {visible && <span className="mr-2 grid size-4 shrink-0 place-items-center" aria-hidden="true">
      {busy && <Loader2 className="size-4 motion-safe:animate-spin" />}
    </span>}
    {/* Its own box, so a long message ends in an ellipsis rather than losing its start. */}
    <span className="min-w-0 truncate">{busy ? status || busyText : status}</span>
  </p>;
}
