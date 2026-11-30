import { useCallback, useEffect, useRef, useState } from "react";
import { Pause, Play, X } from "lucide-react";
import { buttonClassName } from "@/app/components/ui/button";
import { cn } from "@/app/lib/utils";
import { authorityName } from "./workspaceHelpers";
import type { AuthoritiesHost } from "./host";
import type { AuthoritiesProduct } from "./types";
import { canonicalJson } from "../../../../shared/canonical-json.mjs";

type ScannedPdf = { role: string; name: string; sourceSha256: string; textlessPages: number[]; demand?: string };
/** `pages` is the pass being read now (empty for the whole PDF); `recognized` is what it has finished. Asked for, a
 *  source is starting; once the host has it, it waits behind other sources or runs. */
export type SourceOcrStatus = ScannedPdf & { documentId?: string; pages?: number[]; recognized: number; error?: string;
  state: "starting" | "waiting" | "running" | "paused" | "cancelled" | "done" | "failed" };
const polled = ({ state }: SourceOcrStatus) => state === "waiting" || state === "running";
export const recognizing = (status?: SourceOcrStatus) => !!status && (status.state === "starting" || polled(status) || status.state === "paused");

/** What a step needs to watch and steer recognition, without owning it. */
export type SourceOcrPanel = Pick<ReturnType<typeof useSourceOcr>, "tracked" | "begin" | "stop">;

export function useSourceOcr(host: AuthoritiesHost, draftId?: string) {
  const [tracked, setTracked] = useState<Record<string, SourceOcrStatus>>({});
  const pending = useRef(Promise.resolve());
  const operations = useRef(new Map<string, object>());
  const port = host.sourceOcr;
  const merge = useCallback((updates: Record<string, Partial<SourceOcrStatus>>) =>
    setTracked((current) => Object.fromEntries(Object.entries(current).map(([role, item]) =>
      [role, updates[role] ? { ...item, ...updates[role] } : item]))), []);

  const begin = useCallback(async (files: ScannedPdf[], pages?: number[]) => {
    if (!port || !draftId || !files.length) return;
    const operation = {};
    files.forEach(file => operations.current.set(file.role, operation));
    const update = (updates: Record<string, Partial<SourceOcrStatus>>) =>
      merge(Object.fromEntries(Object.entries(updates).filter(([role]) => operations.current.get(role) === operation)));
    setTracked((current) => ({ ...current, ...Object.fromEntries(files.map((file) =>
      [file.role, { ...current[file.role], ...file, recognized: current[file.role]?.sourceSha256 === file.sourceSha256
        ? current[file.role].recognized : 0,
        state: "starting" as const, pages: pages ?? [], error: undefined }])) }));
    await (pending.current = pending.current.then(async () => (await Promise.all(files.filter(file => operations.current.get(file.role) === operation).map(file => {
      // Without pages asked for, the host recognizes the cited pages first, then the rest.
      return port.start(draftId, [file.role], pages?.length ? pages : undefined, {[file.role]:file.textlessPages});
    }))).flat())
      .then((started) => update(Object.fromEntries(started.map((item) => [item.role,
        { documentId: item.documentId, state: item.done ? "done" as const : "running" as const }]))))
      .catch((error: Error) => update(Object.fromEntries(files.map(({ role }) =>
        [role, { state: "failed" as const, error: error.message }])))));
  }, [draftId, merge, port]);

  const stop = useCallback(async (roles: string[], paused: boolean) => {
    if (!port || !draftId || !roles.length) return;
    const operation = {};
    roles.forEach(role => operations.current.set(role, operation));
    const stopped = Object.fromEntries(roles.map((role) => [role,
      { state: paused ? "paused" as const : "cancelled" as const }]));
    merge(stopped);
    await (pending.current = pending.current.then(async () => { await port.cancel(draftId, roles); })
      .catch((error: Error) => merge(Object.fromEntries(
        roles.filter(role => operations.current.get(role) === operation)
          .map((role) => [role, { state: "failed" as const, error: error.message }])))));
  }, [draftId, merge, port]);

  const watching = Object.values(tracked)
    .flatMap((item) => polled(item) && item.documentId ? [item.documentId] : [])
    .sort().join(",");
  useEffect(() => {
    if (!port || !watching) return;
    let polling = false, disposed = false;
    const poll = async () => {
      if (polling) return;
      polling = true;
      const requested = new Map(operations.current);
      const states = new Map((await port.progress(watching.split(",")).catch(() => []))
        .map((state) => [state.id, state]));
      polling = false;
      if (disposed) return;
      setTracked((current) => {
        let changed = false;
        const next = Object.fromEntries(Object.entries(current).map(([role, item]) => {
          const state = requested.get(role) === operations.current.get(role) && polled(item) && item.documentId
            ? states.get(item.documentId) : undefined;
          if (!state) return [role, item];
          // A pass is opaque while it runs, so pages count as recognized only once it ends:
          // the cited pages when the whole-PDF pass takes over, the whole PDF when it finishes.
          const updated: SourceOcrStatus = { ...item, pages: state.pages ?? [], error: state.error,
            recognized: state.recognized ?? (state.done ? state.pages?.length
              ? Math.max(item.recognized, item.textlessPages.filter(page => state.pages!.includes(page)).length)
              : item.textlessPages.length
              : state.pages?.length ? item.recognized
                : Math.max(item.recognized, item.pages?.length ?? 0)),
            state: state.done ? "done" : state.error ? "failed" : state.waiting ? "waiting" : "running" };
          const same = updated.state === item.state && updated.error === item.error &&
            updated.recognized === item.recognized && updated.pages!.join() === (item.pages ?? []).join();
          if (!same) changed = true;
          return [role, same ? item : updated];
        }));
        // An unchanged poll keeps the same state object, so the workspace does not re-render.
        return changed ? next : current;
      });
    };
    const timer = setInterval(() => void poll(), 1_200);
    return () => { disposed = true; clearInterval(timer); };
  }, [port, watching]);

  return { tracked: port ? tracked : {}, begin, stop,
    reset: useCallback(() => { operations.current.clear(); setTracked({}); }, []) };
}

/** The sources whose pages need recognizing, as their attaching read them. A source whose pages are not read yet is
 *  found once they are. */
export function scannedPdfs(draft: AuthoritiesProduct) {
  const files: ScannedPdf[] = [];
  for (const id of draft.state.authorityOrder) {
    const authority = draft.state.authorities[id];
    if (authority.excluded || authority.source.kind !== "attached") continue;
    for (const source of authority.source.sources) {
      const textlessPages = source.origin === "reconstructed" ? [] : source.pagesNeedingOcr ?? [];
      if (textlessPages.length) files.push({ role: source.bindingRole, sourceSha256: source.sourceSha256,
        name: authorityName(authority), textlessPages,
        demand: canonicalJson([authority.locators, Object.values(draft.state.occurrences)
          .filter(item => item.authorityId === id).map(item => [item.citation, item.pinpoints]),
        draft.state.settings.scannedPdfPolicy]) });
    }
  }
  return files;
}

const ocrMessage = (status: SourceOcrStatus, total = status.textlessPages.length) =>
  status.state === "done" ? "Text recognition complete"
    : status.state === "failed" ? status.error || "Text recognition failed"
    : status.state === "paused" ? `Recognition paused · ${status.recognized}/${total} pages`
    : status.state === "cancelled" ? "Text recognition cancelled"
    : `${status.state === "waiting" ? "Waiting to recognize" : "Recognizing text"} · ${status.recognized}/${total} pages`;
const ocrTone = (status: SourceOcrStatus) => status.state === "failed" ? "text-red-800" : "text-gray-600";

function OcrControls({ status, ocr, className, label }: { status: SourceOcrStatus; ocr: Omit<SourceOcrPanel, "tracked">; className: string; label: string }) {
  const pending = recognizing(status);
  const resumable = ["paused", "failed", "cancelled"].includes(status.state);
  return <>
    <button type="button" className={cn(className, status.state === "done" && "invisible")}
      disabled={status.state === "done"} title={resumable ? "Resume" : "Pause"}
      aria-label={`${resumable ? "Resume" : "Pause"} text recognition for ${status.name}`}
      onClick={() => resumable ? void ocr.begin([status], status.pages?.length ? status.pages : undefined)
        : void ocr.stop([status.role], true)}>
      {resumable ? <Play /> : <Pause />}<span className={label}>{resumable ? "Resume" : "Pause"}</span></button>
    <button type="button" className={cn(className, !pending && "invisible")} disabled={!pending} title="Cancel"
      aria-label={`Cancel text recognition for ${status.name}`} onClick={() => void ocr.stop([status.role], false)}>
      <X /><span className={label}>Cancel</span></button>
  </>;
}
const ocrButton = cn(buttonClassName({ variant: "outline", size: "compact" }), "border-gray-400");
const ocrBar = "appearance-none overflow-hidden rounded-full bg-gray-100 [&::-moz-progress-bar]:bg-gray-500 [&::-webkit-progress-bar]:bg-gray-100 [&::-webkit-progress-value]:bg-gray-500";

export function SourceOcrProgress({ status, ocr }: { status: SourceOcrStatus; ocr: SourceOcrPanel }) {
  const total = status.textlessPages.length;
  const pending = recognizing(status);
  return <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 text-xs">
    <span role="status" className={cn("min-w-0 truncate", ocrTone(status))}
      title={status.state === "failed" ? status.error : undefined}>{ocrMessage(status, total)}</span>
    <span className="flex h-8 items-center justify-end gap-1">
      <OcrControls status={status} ocr={ocr} className={cn(ocrButton, "w-8 px-0")} label="sr-only" /></span>
    <progress value={status.recognized} max={total} aria-label={`Pages recognized in ${status.name}`}
      className={cn("col-span-full h-0.5 w-full", ocrBar, !pending && "invisible")} />
  </div>;
}

const OCR_WORDS = { done: "Recognized", failed: "Failed", cancelled: "Cancelled", paused: "Paused", waiting: "Waiting",
  starting: "Recognizing", running: "Recognizing" } as const;

export function SourceOcrInline({ status, ocr, className }: { status: SourceOcrStatus; ocr: Omit<SourceOcrPanel, "tracked">; className?: string }) {
  const total = status.textlessPages.length, pending = recognizing(status);
  const word = OCR_WORDS[status.state], count = pending ? `${status.recognized}/${total}` : "";
  return <div className={cn("@container/ocr flex min-w-0 items-center gap-1 text-xs", className)}>
    <span role="status" className={cn("relative min-w-0 flex-1 truncate tabular-nums", ocrTone(status))}
      title={status.state === "failed" ? status.error : ocrMessage(status, total)}>
      <span className="sr-only">{ocrMessage(status, total)}</span>
      <span aria-hidden><span className={cn(count && "hidden @min-[6.5rem]/ocr:inline")}>{word} </span>{count}</span>
      <progress value={status.recognized} max={total} aria-hidden tabIndex={-1}
        className={cn("absolute inset-x-0 -bottom-0.5 h-0.5 w-full", ocrBar, !pending && "invisible")} />
    </span>
    <OcrControls status={status} ocr={ocr} className={cn(ocrButton, "size-8 shrink-0 px-0 [&_svg]:size-3.5")} label="sr-only" />
  </div>;
}
