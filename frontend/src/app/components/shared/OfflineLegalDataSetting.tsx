import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Download, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/app/components/ui/button";

export type OfflineCourtEntry = {
  kind: "cases" | "laws";
  court: string;
  documents: number;
  installedSha256: string | null;
  installedSize: number | null;
  remoteSha256: string | null;
  remoteSize: number | null;
  updateAvailable: boolean;
};

export type OfflineLegalDataState = {
  installed: boolean;
  localOnly: boolean;
  remoteError: string | null;
  courts: OfflineCourtEntry[];
};

export type OfflineLegalDataProgress = {
  kind: "cases" | "laws";
  court: string;
  phase: "download" | "import" | "installed" | "removed";
  downloaded: number;
  toDownload: number;
  documents: number;
};

export type OfflineLegalDataPort = {
  status(fetchRemote?: boolean): Promise<OfflineLegalDataState>;
  install(
    courts: string[],
    remove: string[],
    onProgress: (progress: OfflineLegalDataProgress) => void,
    signal: AbortSignal,
  ): Promise<OfflineLegalDataState>;
  removeAll(): Promise<OfflineLegalDataState>;
  setLocalOnly?(localOnly: boolean): Promise<boolean>;
};

const RECOMMENDED = new Set(["cases/SCC", "cases/FCA", "cases/FC", "laws/LEGISLATION-FED"]);
const courtKey = (entry: { kind: string; court: string }) => `${entry.kind}/${entry.court}`;
const isInstalled = (entry: OfflineCourtEntry) => entry.installedSha256 !== null || entry.documents > 0;

function defaultSelection(next: OfflineLegalDataState) {
  if (next.installed) return new Set(next.courts.filter(isInstalled).map(courtKey));
  const picked = new Set(next.courts.map(courtKey).filter((key) => RECOMMENDED.has(key)));
  return picked.size ? picked : new Set(next.courts.slice(0, 4).map(courtKey));
}

function formatBytes(bytes: number | null) {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function OfflineLegalDataSetting({ port, busy = false }: { port: OfflineLegalDataPort; busy?: boolean }) {
  const [state, setState] = useState<OfflineLegalDataState | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState(false);
  const [installing, setInstalling] = useState<OfflineLegalDataProgress | null>(null);
  const [updatingPref, setUpdatingPref] = useState(false);
  const [error, setError] = useState("");
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let active = true;
    void port.status(true).then((next) => {
      if (!active) return;
      setState(next);
      setSelected(defaultSelection(next));
      setExpanded(!next.installed);
    }).catch(() => {
      if (!active) return;
      setState({ installed: false, localOnly: false, remoteError: "Could not read offline legal database status.", courts: [] });
    });
    return () => { active = false; abortRef.current?.abort(); };
  }, [port]);

  const toInstall = (state?.courts ?? []).filter((entry) => {
    const key = courtKey(entry);
    return selected.has(key) && !!entry.remoteSha256 && (!isInstalled(entry) || entry.updateAvailable);
  });
  const toRemove = (state?.courts ?? []).filter((entry) => isInstalled(entry) && !selected.has(courtKey(entry)));
  const downloadBytes = toInstall.reduce((sum, entry) => sum + (entry.remoteSize ?? 0), 0);
  const hasChanges = toInstall.length > 0 || toRemove.length > 0;

  async function applySelection() {
    if (!state || !hasChanges) return;
    setError("");
    const controller = new AbortController();
    abortRef.current = controller;
    setInstalling({ kind: "cases", court: "", phase: "download", downloaded: 0, toDownload: downloadBytes, documents: 0 });
    try {
      const next = await port.install(
        [...selected],
        toRemove.map(courtKey),
        (progress) => setInstalling(progress),
        controller.signal,
      );
      setState(next);
      setSelected(defaultSelection(next));
    } catch (err) {
      if (controller.signal.aborted) {
        const synced = await port.status(true).catch(() => null);
        if (synced) { setState(synced); setSelected(defaultSelection(synced)); }
      } else {
        setError(err instanceof Error ? err.message : "Could not install offline legal database.");
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setInstalling(null);
    }
  }

  async function removeAll() {
    setError("");
    try {
      const next = await port.removeAll();
      setState(next);
      setSelected(defaultSelection(next));
      setExpanded(true);
    } catch {
      setError("Could not remove offline legal database.");
    }
  }

  async function toggleLocalOnly(checked: boolean) {
    if (!port.setLocalOnly || !state) return;
    const previous = state.localOnly;
    setState((prev) => prev ? { ...prev, localOnly: checked } : prev);
    setUpdatingPref(true);
    setError("");
    try {
      const saved = await port.setLocalOnly(checked);
      setState((prev) => prev ? { ...prev, localOnly: saved } : prev);
    } catch {
      setState((prev) => prev ? { ...prev, localOnly: previous } : prev);
      setError("Could not update offline setting.");
    } finally {
      setUpdatingPref(false);
    }
  }

  const toggleCourt = (key: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const installedCourts = (state?.courts ?? []).filter(isInstalled);
  const totalDocs = installedCourts.reduce((sum, entry) => sum + entry.documents, 0);
  const staleCount = installedCourts.filter((entry) => entry.updateAvailable).length;
  const ratio = installing && installing.toDownload > 0 ? Math.min(1, installing.downloaded / installing.toDownload) : null;

  let summary = "Checking...";
  if (state) {
    if (installing) {
      const detail = installing.phase === "import" && installing.documents > 0
        ? `indexing ${installing.documents.toLocaleString()} documents`
        : installing.phase === "download" && installing.toDownload > 0
          ? `${formatBytes(installing.downloaded)} / ${formatBytes(installing.toDownload)}`
          : installing.phase;
      summary = `${installing.court ? `${installing.court} · ` : ""}${detail}`;
    } else if (state.installed) {
      summary = `${totalDocs.toLocaleString()} documents across ${installedCourts.length} courts${staleCount ? ` · ${staleCount} updates` : ""}`;
    } else {
      summary = "Not installed";
    }
  }

  const actionLabel = !state?.installed
    ? (downloadBytes > 0 ? `Install (${formatBytes(downloadBytes)})` : "Install")
    : toRemove.length === 0 && toInstall.every((entry) => entry.updateAvailable) && toInstall.length > 0
      ? `Update (${formatBytes(downloadBytes)})`
      : downloadBytes > 0 ? `Apply (${formatBytes(downloadBytes)})`
        : toRemove.length > 0 ? "Remove selected" : "Up to date";

  return <div className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-semibold text-gray-950">Offline legal database</h3>
        <p className="truncate text-sm text-gray-600">{summary}</p>
        {installing && ratio !== null && <div className="mt-1.5 h-1.5 w-full max-w-72 overflow-hidden rounded-full bg-gray-200">
          <div className="h-full bg-gray-900 transition-[width]" style={{ width: `${Math.round(ratio * 100)}%` }} />
        </div>}
      </div>
      <div className="ms-auto flex items-center gap-2">
        {installing
          ? <Button type="button" variant="outline" className="h-9 border-gray-400"
            onClick={() => abortRef.current?.abort()}><Loader2 className="motion-safe:animate-spin" /> Cancel</Button>
          : <>
            {state?.installed && <Button type="button" variant="ghost" className="h-9" disabled={busy}
              onClick={() => void removeAll()}><Trash2 /> Remove</Button>}
            <Button type="button" variant="outline" className="h-9 border-gray-400"
              disabled={busy || !state || !hasChanges} onClick={() => void applySelection()}>
              <Download /> {actionLabel}
            </Button>
          </>}
      </div>
    </div>

    {state && state.courts.length > 0 && <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-600">
        <button type="button" className="inline-flex items-center gap-1 font-medium text-gray-800 hover:text-gray-950"
          onClick={() => setExpanded((open) => !open)}>
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          Courts and jurisdictions ({selected.size} selected)
        </button>
        {expanded && !installing && <div className="flex items-center gap-3">
          <button type="button" className="hover:text-gray-950"
            onClick={() => setSelected(new Set(state.courts.map(courtKey).filter((k) => RECOMMENDED.has(k))))}>Federal</button>
          <button type="button" className="hover:text-gray-950"
            onClick={() => setSelected(new Set(state.courts.map(courtKey)))}>All</button>
          <button type="button" className="hover:text-gray-950"
            onClick={() => setSelected(new Set())}>None</button>
        </div>}
      </div>
      {expanded && <div className="max-h-56 divide-y divide-gray-200 overflow-y-auto rounded-lg border border-gray-300 bg-white">
        {state.courts.map((entry) => {
          const key = courtKey(entry);
          const checked = selected.has(key);
          const installedHere = isInstalled(entry);
          const sizeLabel = formatBytes(entry.remoteSize ?? entry.installedSize);
          return <label key={key}
            className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-sm hover:bg-gray-50">
            <span className="flex min-w-0 items-center gap-2.5">
              <input type="checkbox" className="size-4 accent-gray-900" checked={checked} disabled={busy || !!installing}
                onChange={() => toggleCourt(key)} />
              <span className="font-medium text-gray-900">{entry.court}</span>
              <span className="text-xs text-gray-500">{entry.kind === "laws" ? "Laws" : "Cases"}</span>
              {installedHere && <span className="text-xs text-gray-600">
                {entry.documents.toLocaleString()} docs{entry.updateAvailable ? " · update" : ""}
              </span>}
            </span>
            {sizeLabel && <span className="shrink-0 text-xs text-gray-500">{sizeLabel}</span>}
          </label>;
        })}
      </div>}
    </div>}

    {state?.installed && port.setLocalOnly && <label className="flex cursor-pointer items-center gap-2 text-sm text-gray-700">
      <input type="checkbox" className="size-4 accent-gray-900" checked={state.localOnly}
        disabled={busy || !!installing || updatingPref}
        onChange={(event) => void toggleLocalOnly(event.target.checked)} />
      <span>Offline only (do not query online sources)</span>
    </label>}

    {(error || state?.remoteError) && <p className="text-sm text-red-700" role="alert">
      {error || state?.remoteError}
    </p>}
  </div>;
}
