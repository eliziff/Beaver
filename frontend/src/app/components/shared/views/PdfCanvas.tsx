import { createPdfSession, type PdfSession, type PdfInitialView, type PdfViewPosition, PDF_ZOOM_MIN as ZOOM_MIN, PDF_ZOOM_MAX as ZOOM_MAX, PDF_ZOOM_STEP as ZOOM_STEP } from '../../../../../../shared/pdf/viewer';
import "pdfjs-dist/web/pdf_viewer.css";
import "../../../../../../shared/pdf/pdfTextLayer.css";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState,
    type MouseEvent as ReactMouseEvent } from "react";
import { Loader2, ZoomIn, ZoomOut } from "lucide-react";
import type { PDFViewer } from "pdfjs-dist/legacy/web/pdf_viewer.mjs";
import type { CitationQuote } from "@/app/lib/citations";
import type { PdfRecognizedText } from "@/app/lib/api/documents";
import { clearHighlights, getPdfJs, highlightQuote, STANDARD_FONT_DATA_URL } from "./highlightQuote";
import { PDF_DOCUMENT_OPTIONS, openPdfDocument } from "@/app/lib/pdfJs";
import { quoteSegments } from "./quoteText";
import { type PdfAnnotationEditorPort } from "../../../../../../shared/pdf/pdfAnnotationLayer";
import { type PdfPageTextLoader } from "../../../../../../shared/pdf/pdfPageTextLayer";
import { PdfPageNavigation } from "./PdfPageNavigation";
export type PdfByteSource = (signal: AbortSignal, onError: (error: Error) => void) => Promise<
    { data: Uint8Array } | { range: import("pdfjs-dist").PDFDataRangeTransport;
        rangeChunkSize: number; disableStream: true; disableAutoFetch: true }>;

/** The options a viewer's document is opened with: the supplied font bytes (CSS font substitutions bypass the embedded
 *  font loader). */
const getPdfViewer = () => import("pdfjs-dist/legacy/web/pdf_viewer.mjs");
const viewerOptions = () => ({...PDF_DOCUMENT_OPTIONS, standardFontDataUrl:STANDARD_FONT_DATA_URL, useSystemFonts:false});
// A PDF opened before a viewer shows it (a brief as it is chosen, while it is read: the open took the review about
// 0.4 s after the reading was done), by its bytes' hash. The viewer shown the same bytes takes it; one never taken is
// closed.
const ahead = new Map<string, { task: import("pdfjs-dist").PDFDocumentLoadingTask; unclaimed: number }>();
const hashOf = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
export async function openPdfAhead(file: Blob) {
    const bytes = new Uint8Array(await file.arrayBuffer()), [lib, hash] = await Promise.all([getPdfJs(), hashOf(bytes)]);
    if (ahead.has(hash)) return;
    const task = openPdfDocument(lib, {data:bytes}, viewerOptions());
    void task.promise.catch(() => undefined);
    ahead.set(hash, { task, unclaimed: window.setTimeout(() => { ahead.delete(hash); void task.destroy(); }, 120_000) });
}

export interface PdfCanvasProps {
    pageLabels?: readonly (string | null)[];
    /** Only PDFs whose labels this product authored may use their embedded /PageLabels directly. */
    authoredPageLabels?: boolean;
    source?: PdfByteSource;
    annotationEditor?: PdfAnnotationEditorPort;
    bytes?: Uint8Array;
    loading?: boolean;
    error?: string | null;
    quotes?: CitationQuote[];
    /** The page (from 1) the engine finds each quotation on, null where it finds none: where it is highlighted. */
    locateQuotes?: (quotes: string[], signal: AbortSignal) => Promise<Array<number | null>>;
    quoteFocusKey?: string | number;
    initialView?: PdfInitialView;
    onViewChange?: (view: PdfViewPosition) => void;
    rounded?: boolean;
    ariaLabel?: string;
    onUnavailable?: () => void;
    recognizedText?: PdfRecognizedText;
    loadRecognizedText?: PdfPageTextLoader;
    onTextReady?: (page: number, element: HTMLElement, focus: boolean) => void;
    /** Told when a page of the document it was given is drawn. */
    onRendered?: () => void;
    /** Given the means to draw a page (and its text) before a view is moved to it. */
    drawPage?: { current: ((page: number) => Promise<boolean>) | null };
    /** Drawn out of sight, under the view on screen: its controls are left out and it is neither
     *  focused nor announced. Nothing that styles its pages changes as it is shown, so showing it
     *  restyles none of them. */
    hidden?: boolean;
}


const PDF_VIEWER_ERROR = "Unable to open this PDF. The file may be invalid or unsupported.";
type Layout = PdfSession & { search(quotes: CitationQuote[]): Promise<void> };

export function PdfCanvas({source, bytes, loading = false, error, quotes = [], locateQuotes, quoteFocusKey,
    rounded = true, ariaLabel = "PDF document", onUnavailable, annotationEditor,
    recognizedText, loadRecognizedText, pageLabels, authoredPageLabels = false, onTextReady, onRendered, drawPage: drawPageRef, hidden,
    initialView, onViewChange}: PdfCanvasProps) {
    const containerRef = useRef<HTMLDivElement>(null), scrollRef = useRef<HTMLDivElement>(null);
    const layoutRef = useRef<Layout | null>(null);
    const previewRef = useRef<HTMLDivElement | null>(null);
    const clearPreview = useCallback(() => {
        previewRef.current?.querySelectorAll('canvas').forEach(canvas => { canvas.width = canvas.height = 0; });
        previewRef.current?.remove(); previewRef.current = null;
        containerRef.current?.style.removeProperty('min-height');
    }, []);
    const editorRef = useRef(annotationEditor), quotesRef = useRef(quotes), locateRef = useRef(locateQuotes);
    const recognizedPages = useMemo(() => new Map(recognizedText?.pages.map(page => [page.number, page])), [recognizedText]);
    const recognizedRef = useRef(recognizedPages), textLoaderRef = useRef(loadRecognizedText);
    const navigationRef = useRef(0), quoteGenerationRef = useRef(0);
    const focusedRequestRef = useRef<number | undefined>(undefined);
    const [layoutRevision, setLayoutRevision] = useState(0);
    const [drawing, setDrawing] = useState<"preparing" | "drawn" | "failed">("preparing");
    const preparing = drawing === "preparing", viewerError = drawing === "failed" ? PDF_VIEWER_ERROR : null;
    const [zoom, setZoom] = useState(1), [currentPage, setCurrentPage] = useState(1), [numPages, setNumPages] = useState(0);
    const [embeddedPageLabels, setEmbeddedPageLabels] = useState<readonly (string | null)[]>();
    // A viewer that is going away leaves nothing on screen, so it copies nothing to paint over.
    const mountedRef = useRef(true);
    useLayoutEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
    const notifyUnavailable = useEffectEvent(() => onUnavailable?.());
    const notifyTextReady = useEffectEvent((page: number, element: HTMLElement, focus = false) => onTextReady?.(page, element, focus));
    const notifyRendered = useEffectEvent(() => onRendered?.());
    const readView = useEffectEvent(() => initialView);
    const notifyView = useEffectEvent((view: PdfViewPosition) => onViewChange?.(view));
    useLayoutEffect(() => { setEmbeddedPageLabels(undefined); }, [bytes, source, authoredPageLabels]);
    useLayoutEffect(() => {
        editorRef.current = annotationEditor; quotesRef.current = quotes; locateRef.current = locateQuotes;
        recognizedRef.current = recognizedPages; textLoaderRef.current = loadRecognizedText;
    });

    useEffect(() => {
        if (error) { notifyUnavailable(); return; }
        if (!bytes && !source) return;
        const controller = new AbortController(), {signal} = controller;
        let viewer: PDFViewer | undefined;
        let session: PdfSession | undefined;
        let task: import("pdfjs-dist").PDFDocumentLoadingTask | undefined;
        const dispose = (retain = false) => {
            const scroll = scrollRef.current;
            if (retain && scroll && viewer?.pagesCount) {
                // The next PDF paints over a copy of what is on screen, clipped to the page area so it
                // never covers the controls, and the pages keep their height until then, so the
                // scrollbar does not vanish and return between two documents.
                const bounds = scroll.getBoundingClientRect(), preview = document.createElement('div');
                const {paddingTop, paddingBottom} = getComputedStyle(scroll);
                const height = scroll.scrollHeight - parseFloat(paddingTop) - parseFloat(paddingBottom);
                Object.assign(preview.style, {position:'absolute',overflow:'hidden',pointerEvents:'none',
                    left:`${scroll.offsetLeft}px`,top:`${scroll.offsetTop}px`,width:`${scroll.clientWidth}px`,height:`${scroll.clientHeight}px`});
                preview.dataset.pdfPreview = ''; preview.inert = true;
                for (const canvas of scroll.querySelectorAll('canvas')) {
                    const rect = canvas.getBoundingClientRect();
                    if (!canvas.width || rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue;
                    const copy = document.createElement('canvas'); copy.width = canvas.width; copy.height = canvas.height;
                    copy.getContext('2d')?.drawImage(canvas, 0, 0);
                    Object.assign(copy.style, {position:'absolute',left:`${rect.left-bounds.left}px`,top:`${rect.top-bounds.top}px`,
                        width:`${rect.width}px`,height:`${rect.height}px`}); preview.append(copy);
                }
                if (preview.childElementCount) { clearPreview(); scroll.parentElement!.append(preview); previewRef.current = preview; }
                containerRef.current!.style.minHeight = `${height}px`;
            }
            controller.abort(); quoteGenerationRef.current++; navigationRef.current++;
            if (layoutRef.current?.viewer === viewer) layoutRef.current = null;
            if (drawPageRef && drawPageRef.current === session?.drawPage) drawPageRef.current = null;
            // The document closes once the viewer has stopped reading it.
            session?.destroy();
            const closing = task;
            void (session?.closed ?? Promise.resolve()).then(() => closing?.destroy()).catch(() => undefined);
        };
        const fail = (cause: unknown) => {
            if (signal.aborted) return;
            console.error("PDF render error", cause); clearPreview(); dispose();
            setDrawing("failed"); setNumPages(0); notifyUnavailable();
        };
        queueMicrotask(() => {
            if (signal.aborted) return;
            setDrawing("preparing"); setZoom(1); setCurrentPage(1);
        });
        void (async () => {
            const [lib, {PDFViewer, EventBus}, input] = await Promise.all([
                getPdfJs(), getPdfViewer(), source ? source(signal, fail) : {data:bytes!}]);
            if (signal.aborted) return;
            const hash = ahead.size && "data" in input ? await hashOf(input.data) : "", opened = ahead.get(hash);
            if (signal.aborted) return;
            if (opened) { ahead.delete(hash); clearTimeout(opened.unclaimed); }
            task = opened?.task ?? openPdfDocument(lib, input, viewerOptions());
            const pdf = await task.promise;
            if (signal.aborted) return;
            if (!Number.isSafeInteger(pdf.numPages) || pdf.numPages < 1 || pdf.numPages > 2000)
                throw new Error("PDF page count exceeds the viewer limit");
            if (authoredPageLabels) void pdf.getPageLabels().then(labels => {
                if (!signal.aborted && labels?.length === pdf.numPages) setEmbeddedPageLabels(labels);
            }).catch(() => { /* Printed labels are optional; physical navigation remains available. */ });
            const found = new Map<number, CitationQuote[]>();
            const restoredView = readView();
            session = createPdfSession({lib:{PDFViewer,EventBus},TextLayer:lib.TextLayer,pdf,
                container:scrollRef.current!,element:containerRef.current!,signal,
                initialView:restoredView,onViewChange:notifyView,
                readEditor:() => editorRef.current,readText:number => recognizedRef.current.get(number),
                readTextLoader:() => textLoaderRef.current,
                onTextReady:(number,element) => {
                    highlightQuote(element,found.get(number) ?? []); notifyTextReady(number, element);
                },
                onZoom:setZoom,onPage:number => { setCurrentPage(number);  },
                onRendered:() => { clearPreview(); setDrawing("drawn"); notifyRendered(); },onError:fail});
            viewer = session.viewer;
            const {viewer:current,pages,preparePage,ensureText} = session;
            const search = async (entries: CitationQuote[], focus = true) => {
                const request = ++quoteGenerationRef.current;
                const live = () => !signal.aborted && request === quoteGenerationRef.current;
                pages.forEach(clearHighlights); found.clear(); let focused = !focus;
                // The engine finds each quotation's page; the text layer only marks the words there.
                const locate = locateRef.current, located = locate && entries.length
                    ? await locate(entries.map(({ quote }) => quote), signal).catch(() => [] as Array<number | null>) : [];
                if (!live()) return;
                const page = (value: number | null | undefined) =>
                    Number.isSafeInteger(value) && value! > 0 && value! <= pages.length ? value! : undefined;
                for (const [index, entry] of entries.entries()) {
                    if (!quoteSegments(entry.quote).length) continue;
                    for (const number of new Set([page(located[index]), page(entry.page)].filter((value) => value !== undefined))) {
                        if (!live()) return;
                        if (!await preparePage(number)) continue;
                        const matches = [...found.get(number) ?? [], entry]; found.set(number, matches);
                        await ensureText(number);
                        if (!live()) return;
                        if (!highlightQuote(pages[number - 1], matches)) continue;
                        if (!focused && !entry.color) {
                            current.scrollPageIntoView({pageNumber:number}); focused = true;
                            const mark = pages[number - 1].querySelector<HTMLElement>('.pdf-text-highlight');
                            if (mark) mark.scrollIntoView({block:'center'});
                        }
                        notifyTextReady(number, pages[number - 1], true);
                        break;
                    }
                }
                const hint = entries.find(entry => !entry.color && Number.isSafeInteger(entry.page) && entry.page! > 0 && entry.page! <= pages.length)?.page;
                if (!focused && hint && live() && await preparePage(hint) && live()) current.scrollPageIntoView({pageNumber:hint});
            };
            const layout: Layout = Object.assign(session, {search});
            layoutRef.current = layout;
            await session.ready;
            if (signal.aborted) return;
            if (drawPageRef) drawPageRef.current = session.drawPage;
            setNumPages(pdf.numPages); setLayoutRevision(value => value + 1);
            void search(quotesRef.current, !restoredView).catch(fail);
        })().catch(fail);
        return () => dispose(mountedRef.current);
    }, [bytes, source, error, clearPreview, authoredPageLabels, drawPageRef]);
    useEffect(() => clearPreview, [clearPreview]);

    const quoteKey = JSON.stringify(quotes);
    useEffect(() => { void layoutRef.current?.search(quotesRef.current); }, [quoteKey, quoteFocusKey]);
    useEffect(() => { layoutRef.current?.refreshText(); }, [recognizedPages, loadRecognizedText]);
    useEffect(() => { layoutRef.current?.updateAnnotations(); }, [annotationEditor, layoutRevision]);
    useEffect(() => {
        const layout = layoutRef.current, scroll = scrollRef.current, focus = annotationEditor?.focus;
        const mark = annotationEditor?.marks.find(mark => mark.id === focus?.id);
        if (!layout || !scroll || !mark || !focus || focus.request === focusedRequestRef.current) return;
        const request = ++navigationRef.current; quoteGenerationRef.current++;
        void layout.focusAnnotation(mark).then(ready => {
            if (!ready || layoutRef.current !== layout || request !== navigationRef.current) return;
            focusedRequestRef.current = focus.request;
        });
    }, [annotationEditor?.focus?.request, layoutRevision]);
    function jumpToPage(number: number) {
        const layout = layoutRef.current;
        if (loading || preparing || error || viewerError || !layout) return;
        if (!Number.isSafeInteger(number) || number < 1 || number > numPages) return;
        quoteGenerationRef.current++;
        void layout.navigate(number);
    }
    function changeZoom(event: ReactMouseEvent<HTMLButtonElement>) {
        if (loading || error || viewerError) return;
        const layout = layoutRef.current;
        if (layout) layout.setZoom(layout.zoom + Number(event.currentTarget.value));
    }
    return (
        <section
            className={`relative flex min-h-0 flex-1 flex-col overflow-hidden bg-gray-100 ${rounded ? "rounded-lg" : ""}`}
            aria-label={ariaLabel} aria-hidden={hidden || undefined}
        >
            {numPages === 0 && ((loading) || (preparing && !error && !viewerError)) && (
                <div role="status" className="beaver-loading-indicator pointer-events-none absolute inset-0 z-20 flex items-center justify-center">
                    <Loader2 className="h-7 w-7 animate-spin text-gray-400" />
                    <span className="sr-only">Loading PDF…</span>
                </div>
            )}
            <div ref={scrollRef} tabIndex={annotationEditor && !hidden ? 0 : undefined} style={{ position: "absolute", scrollbarGutter: "stable", isolation: "isolate" }} className="absolute inset-0 overflow-auto p-3 beaver-pdf-scroll">
                {(error || viewerError) && (
                    <div role="alert" className="flex h-full items-center justify-center">
                        <p className="max-w-sm px-6 text-center text-sm text-red-600">
                            {error || viewerError}</p>
                    </div>
                )}
                <div ref={containerRef} className="pdfViewer" />
            </div>
            {/* Page and zoom controls float over the pages. They keep their look while the next PDF opens;
                a page or zoom asked for meanwhile is ignored. */}
            {numPages > 0 && !hidden && (
                <>
                    <div className="absolute bottom-4 left-4 z-10 max-w-[calc(100%-9rem)]">
                        <PdfPageNavigation page={currentPage} count={numPages} labels={pageLabels ?? embeddedPageLabels}
                            disabled={!!error || !!viewerError} onNavigate={jumpToPage} />
                    </div>
                    <div className="absolute bottom-4 right-4 z-10 flex items-center gap-px rounded-full border border-gray-200 bg-white p-1 shadow-sm">
                        <button type="button" onClick={changeZoom} value={-ZOOM_STEP}
                            aria-disabled={!!error || !!viewerError || zoom <= ZOOM_MIN} aria-label="Zoom out"
                            className="flex h-7 w-7 items-center justify-center rounded-full text-gray-600 hover:bg-gray-100 aria-disabled:opacity-30">
                            <ZoomOut className="h-3.5 w-3.5" />
                        </button>
                        <span className="w-10 select-none text-center text-[0.8125rem] font-medium tabular-nums text-gray-600">
                            {Math.round(zoom * 100)}%
                        </span>
                        <button type="button" onClick={changeZoom} value={ZOOM_STEP}
                            aria-disabled={!!error || !!viewerError || zoom >= ZOOM_MAX} aria-label="Zoom in"
                            className="flex h-7 w-7 items-center justify-center rounded-full text-gray-600 hover:bg-gray-100 aria-disabled:opacity-30">
                            <ZoomIn className="h-3.5 w-3.5" />
                        </button>
                    </div>
                </>
            )}
        </section>
    );
}
