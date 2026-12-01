import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { getPdfJs, openPdfDocument, PDF_DOCUMENT_OPTIONS } from "@/app/lib/pdfJs";
import { cn, errorMessage } from "@/app/lib/utils";
import { same } from "../../../../shared/authorities-draft.mjs";
import type { AuthoritiesHost } from "./host";
import type { AuthoritiesAction, AuthoritiesCover, AuthoritiesDraft, AuthoritiesProduct, AuthoritiesProfileId } from "./types";
import previewState from "./previewBook.json";
import { savedCover, type Settings } from "./BookFront";

export type FrontSlot = "cover" | "index";

/** The settings the cover and the index are drawn from. */
export const FRONT_KEYS = ["filingMedium", "bookRole", "indexShows", "indexLinks", "bookmarks", "tabPages", "rightHandStarts", "grouping",
  "tableOrder", "subsequentHistory", "tabStyle", "tabStart", "tabPrefix"] as const;
/** The settings the cover and the index are drawn from: the bookmarks change neither. */
export const PREVIEW_KEYS = FRONT_KEYS.filter((key) => key !== "bookmarks");

/** The book the cover and index previews are drawn from: seven made-up authorities in three groups,
 *  so the index shows every kind of entry whatever the brief cites, and nothing waits for the brief.
 *  It is never saved (revision 0). */
const PREVIEW_BOOK: AuthoritiesProduct = { id: "preview", kind: "authorities", title: "Book of Authorities",
  projectId: null, revision: 0, state: previewState as unknown as AuthoritiesDraft, outputs: {}, createdAt: "", updatedAt: "" };
export const previewBook = () => PREVIEW_BOOK;

/** The changes that make the preview book's front the one chosen: the court, the settings named, the cover. */
export function previewActions(state: AuthoritiesProduct["state"], profileId: AuthoritiesProfileId, settings: Settings,
  cover: AuthoritiesCover, keys: readonly (keyof Settings)[]): AuthoritiesAction[] {
  const chosen = Object.fromEntries(keys.flatMap((key) => settings[key] === undefined ? [] : [[key, settings[key]]]));
  const saved = savedCover(cover);
  return [...profileId === state.settings.profileId ? [] : [{ type: "set-profile", profileId } as const],
    { type: "set-settings", settings: chosen },
    ...same(saved, state.cover) ? [] : [{ type: "set-cover", cover: saved } as const]];
}

/** The front drawings the runtime made, by what they were drawn from, so a step opened again has its
 *  drawing at once. */
const fronts = new Map<string, Uint8Array>();
/** Drawings asked for and not back yet, by what they are drawn from: a second ask waits for the first. */
const drawing = new Map<string, Promise<Uint8Array>>();
const frontKey = (draft: AuthoritiesProduct, actions: AuthoritiesAction[]) => JSON.stringify([draft.id, draft.revision, actions]);

function drawFront(host: AuthoritiesHost, draft: AuthoritiesProduct, actions: AuthoritiesAction[]) {
  const key = frontKey(draft, actions), kept = fronts.get(key);
  if (kept) return Promise.resolve(kept);
  let asked = drawing.get(key);
  if (!asked) {
    asked = host.bookFront!(draft, actions).then((blob) => blob.arrayBuffer()).then((buffer) => {
      const bytes = new Uint8Array(buffer);
      fronts.delete(key); fronts.set(key, bytes);
      for (const old of [...fronts.keys()].slice(0, -8)) fronts.delete(old);
      return bytes;
    }).finally(() => drawing.delete(key));
    drawing.set(key, asked);
  }
  return asked;
}

/** Draws a draft's cover and index as its Book dialog first shows them, while the page is idle, so that
 *  dialog opens with them drawn. */
export function prefetchFront(host: AuthoritiesHost, draft: AuthoritiesProduct) {
  if (!host.bookFront || draft.state.import.kind === "manual" && !draft.state.authorityOrder.length) return () => {};
  const actions = previewActions(draft.state, draft.state.settings.profileId, draft.state.settings, draft.state.cover, PREVIEW_KEYS);
  if (fronts.has(frontKey(draft, actions))) return () => {};
  const idle = window.requestIdleCallback(() => void drawFront(host, draft, actions).catch(() => undefined), { timeout: 2000 });
  return () => window.cancelIdleCallback(idle);
}

/** The book's cover, or the whole of its index, drawn by the book's own renderer from the draft with the
 *  changes not yet made to it. */
export function FrontPreview({ host, draft, actions, part, label, className }: {
  host: AuthoritiesHost; draft?: AuthoritiesProduct; actions: AuthoritiesAction[]; part: FrontSlot; label: string; className?: string;
}) {
  const key = draft ? frontKey(draft, actions) : "";
  const [shown, setShown] = useState<{ bytes?: Uint8Array; error?: string }>(() => ({ bytes: fronts.get(key) }));
  const latest = useRef({ draft, actions });
  latest.current = { draft, actions };
  useEffect(() => {
    const { draft: current, actions: currentActions } = latest.current;
    if (!current || !host.bookFront) return;
    const kept = fronts.get(key);
    if (kept) { setShown({ bytes: kept }); return; }
    let active = true;
    void drawFront(host, current, currentActions)
      .then((bytes) => { if (active) setShown({ bytes }); })
      .catch((error) => {
        if (active) setShown((prior) => ({
          ...prior, error: errorMessage(error, "The preview could not be drawn."),
        }));
      });
    return () => { active = false; };
  }, [key, host]);
  return <Preview className={className} label={`Preview: ${label}`}>
    {shown?.error && !shown.bytes ? <p role="alert" className="m-auto p-6 text-center text-sm text-red-800">{shown.error}</p>
      : <PagesPreview bytes={shown?.bytes} pages={part === "cover" ? "first" : "after-first"} label={label} keep={`front:${draft?.id}`} />}
  </Preview>;
}

// Each page kept as the bitmap it was drawn into: shown as it is, never encoded as an image file.
type DrawnPage = { bitmap: ImageBitmap; width: number; height: number };
/** A PDF's pages by number, those not drawn yet missing, and how many it has. */
type Drawn = { pages: (DrawnPage | undefined)[]; total: number };
const sameBytes = (a: Uint8Array, b: Uint8Array) => a === b || a.length === b.length && a.every((byte, index) => byte === b[index]);
/** Every page of the PDF each pane drew last, with what it was drawn from, so a pane opened again, or one
 *  showing other pages of the same PDF (the cover's and the index's), shows them at once and draws again
 *  only what changed. */
const drawings = new Map<string, { bytes: Uint8Array; width: number } & Drawn>();
/** The pages a pane shows of a drawing. */
const chosen = <T,>(drawn: { pages: T[]; total: number } | undefined, pages: "first" | "after-first" | "all") => !drawn ? undefined
  : pages === "all" ? drawn.pages : pages === "first" ? drawn.pages.slice(0, 1)
    : drawn.total === 1 ? drawn.pages : drawn.pages.slice(1, drawn.total);
let fontFrame: HTMLIFrameElement | undefined;
/** The document the previews' PDFs are drawn in: a hidden frame's, so each font PDF.js adds for a drawing
 *  (and removes after it) lays out that frame alone, not every element of the page beneath. */
function drawingDocument() {
  if (!fontFrame?.isConnected) {
    fontFrame = document.createElement("iframe");
    fontFrame.hidden = true; fontFrame.tabIndex = -1; fontFrame.setAttribute("aria-hidden", "true");
    document.body.append(fontFrame);
  }
  return fontFrame.contentDocument!;
}

/** A PDF's pages as wide as the pane, crisp at the screen's own resolution, one under another in a box
 *  that scrolls inside itself. The last drawing stays until each new page is ready, page by page, so
 *  nothing blinks and nothing outside the box moves. */
export function PagesPreview({ bytes, pages, label, keep }: {
  bytes?: Uint8Array; pages: "first" | "after-first" | "all"; label: string;
  /** What the pane shows, so its last drawing is found again. */
  keep: string;
}) {
  const sheet = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [drawn, setDrawn] = useState<Drawn | undefined>(() => drawings.get(keep));
  const [renderError, setRenderError] = useState<{ bytes?: Uint8Array; message: string }>();
  useEffect(() => {
    const element = sheet.current;
    if (!element) return;
    // Drawn again only for a change of a tenth of the width or more.
    const measure = () => setWidth((current) => Math.abs(element.clientWidth - current) > element.clientWidth / 10
      ? element.clientWidth : current);
    measure();
    const observer = new ResizeObserver(measure); observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const kept = drawings.get(keep);
    // The same PDF drawn again (a pane opened anew, a front unchanged) keeps its pages as drawn.
    if (!bytes || !width || kept && kept.width === width && sameBytes(kept.bytes, bytes)) {
      if (kept && bytes && kept.bytes !== bytes) kept.bytes = bytes;
      // A pane opened anew shows the pages kept for it, never the last pane's.
      if (kept) setDrawn(kept);
      return;
    }
    let active = true;
    void (async () => {
      const ownerDocument = drawingDocument();
      const task = openPdfDocument(await getPdfJs(), { data: bytes.slice(), ownerDocument }, PDF_DOCUMENT_OPTIONS);
      const made: DrawnPage[] = [];
      try {
        const document = await task.promise, total = document.numPages;
        // Every page, by its number, the pane's own first: the rest are the pages the pane beside it shows of
        // the same PDF (the cover's and the index's), so that pane opens with them drawn.
        const numbers = [...Array(total).keys()], own = new Set(chosen({ pages: numbers, total }, pages));
        for (const index of [...numbers.filter((index) => own.has(index)), ...numbers.filter((index) => !own.has(index))]) {
          const page = await document.getPage(index + 1), base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: width * window.devicePixelRatio / base.width });
          const canvas = ownerDocument.createElement("canvas");
          canvas.width = Math.round(viewport.width); canvas.height = Math.round(viewport.height);
          await page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport }).promise;
          const bitmap = await createImageBitmap(canvas);
          if (!active) return;
          made[index] = { bitmap, width: base.width, height: base.height };
          // Each page takes its place as it is ready; the rest of the last drawing stays until then.
          setDrawn((current) => ({ total, pages: numbers.map((at) => made[at] ?? current?.pages[at]) }));
        }
        const old = drawings.get(keep);
        drawings.set(keep, { bytes, width, pages: made, total });
        setDrawn({ pages: made, total });
        if (old) setTimeout(() => old.pages.forEach((page) => { if (page && !made.includes(page)) page.bitmap.close(); }), 1000);
      } finally { await task.destroy(); }
    })().catch((error) => {
      if (active) setRenderError({ bytes, message: errorMessage(error, "The preview could not be drawn.") });
    });
    return () => { active = false; };
  // Not redrawn for another pane's pages: every page is drawn, the pane's own first when it starts.
  }, [bytes, width, keep]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = chosen(drawn, pages)?.filter((page) => !!page) ?? [];
  const shownError = renderError && renderError.bytes === bytes ? renderError.message : "";
  return <div className="min-h-0 flex-1 overflow-y-auto p-3">
    <div ref={sheet} className="grid gap-3">
      {shown.length ? shown.map((page, index) => <DrawnPageView key={index} page={page}
        label={shown.length > 1 ? `${label}, page ${index + 1}` : label} />)
        : shownError ? <p role="alert" className="m-auto p-6 text-center text-sm text-red-800">{shownError}</p>
        : <div aria-hidden="true" className="aspect-[8.5/11] w-full animate-pulse bg-white/70" />}
    </div>
  </div>;
}

/** A drawn page, its bitmap copied onto a canvas of its own (a bitmap is drawn by the GPU, not decoded). */
function DrawnPageView({ page, label }: { page: DrawnPage; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element) return;
    element.width = page.bitmap.width; element.height = page.bitmap.height;
    element.getContext("2d")?.drawImage(page.bitmap, 0, 0);
  }, [page.bitmap]);
  return <canvas ref={canvas} role="img" aria-label={label} style={{ aspectRatio: `${page.width} / ${page.height}` }}
    className="block h-auto w-full bg-white shadow-[0_1px_3px_rgb(0_0_0/.15)]" />;
}

/** The preview pane beside the options: a framed, full-height area. */
export function Preview({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return <section aria-label={label} className={cn("flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-gray-300 bg-gray-100", className)}>
    {children}
  </section>;
}
