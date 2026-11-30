import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import {
    parseAsync,
    renderDocument,
    type Options as DocxPreviewOptions,
    type PreviewDocument,
} from "docx-preview";
import {
    highlightDocxQuotes,
} from "./highlightDocxQuote";
import {
    finalizeDocxDom,
    tagDocxMarkers,
    type DocxNoteModel,
} from "./docxNotes";
import type { CitationQuote } from "@/app/lib/citations";
type DocxEdit = {
    inserted_text?: string;
    deleted_text?: string;
    ins_w_id?: string | null;
    del_w_id?: string | null;
};
export interface DocxCanvasProps {
    documentId?: string;
    bytes?: ArrayBuffer | null;
    error?: string | null;
    versionId?: string | null;
    onReady?: () => void;
    onUnavailable?: () => void;
    highlightEdit?: (DocxEdit & { key: string }) | null;
    quotes?: CitationQuote[];
    quoteFocusKey?: string | number;
    warning?: string | null;
    onWarningDismiss?: () => void;
    initialScrollTop?: number | null;
    onScrollChange?: (scrollTop: number) => void;
    /** Pages narrower than the view may be enlarged up to this factor to fill its width. */
    maxZoom?: number;
}
export const DOCX_RENDER_OPTIONS = {
    breakPages: true,
    ignoreLastRenderedPageBreak: false,
    renderHeaders: true,
    renderFooters: true,
    renderFootnotes: true,
    renderEndnotes: true,
    renderChanges: true,
    // An altChunk is arbitrary HTML from the document; it is not shown.
    renderAltChunks: false,
    experimental: false,
    trimXmlDeclaration: false,
} satisfies Partial<DocxPreviewOptions>;
export function fitDocxPages(
    pages: readonly HTMLElement[],
    viewport: HTMLElement,
    maxZoom = 1,
): void {
    if (pages.length === 0) return;
    const styles = window.getComputedStyle(viewport);
    const available =
        viewport.clientWidth -
        (parseFloat(styles.paddingLeft) || 0) -
        (parseFloat(styles.paddingRight) || 0);
    if (available <= 0) return;
    for (const page of pages) {
        const declared = page.style.width;
        const value = parseFloat(declared);
        const width = Number.isFinite(value)
            ? declared.endsWith("pt")
                ? value * (4 / 3)
                : declared.endsWith("px")
                  ? value
                  : 0
            : 0;
        if (width > 0) page.style.zoom = String(Math.min(maxZoom, available / width));
    }
}
export function quietBrokenDocxImages(
    images: readonly HTMLImageElement[],
    onUnsupported?: () => void,
): void {
    for (const image of images) {
        const quiet = () => {
            image.classList.add("docx-media-unavailable");
            image.closest<HTMLElement>("span")?.setAttribute(
                "aria-label",
                "Embedded image unavailable in this browser",
            );
            onUnsupported?.();
        };
        if (image.complete && image.naturalWidth === 0) quiet();
        else image.addEventListener("error", quiet, { once: true });
    }
}
function findEditElement(
    root: HTMLElement,
    tag: "ins" | "del",
    opts: { w_id?: string | null; text?: string },
): HTMLElement | null {
    if (opts.w_id) {
        const byId = root.querySelector(
            `${tag}[data-w-id="${CSS.escape(opts.w_id)}"]`,
        ) as HTMLElement | null;
        if (byId) return byId;
    }
    const text = opts.text ?? "";
    const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
    const target = normalize(text);
    if (!target) return null;
    const candidates = Array.from(root.querySelectorAll(tag)) as HTMLElement[];
    return (
        candidates.find((el) => normalize(el.textContent ?? "") === target) ??
        candidates.find((el) =>
            normalize(el.textContent ?? "").includes(target),
        ) ??
        null
    );
}
function scrollToHighlight(
    container: HTMLElement,
    scrollEl: HTMLElement,
    edit: DocxEdit,
) {
    const insEl = findEditElement(container, "ins", {
        w_id: edit.ins_w_id,
        text: edit.inserted_text,
    });
    const delEl = findEditElement(container, "del", {
        w_id: edit.del_w_id,
        text: edit.deleted_text,
    });
    const anchor = insEl ?? delEl;
    if (!anchor) return;
    const scrollRect = scrollEl.getBoundingClientRect();
    const targetRect = anchor.getBoundingClientRect();
    const offset = targetRect.top - scrollRect.top + scrollEl.scrollTop - 80;
    scrollEl.scrollTop = Math.max(0, offset);
    const flashed = [insEl, delEl].filter((el): el is HTMLElement => !!el);
    flashed.forEach((el) => el.classList.add("docx-edit-flash"));
    window.setTimeout(() => {
        flashed.forEach((el) => el.classList.remove("docx-edit-flash"));
    }, 2000);
}
export function DocxCanvas({
    documentId,
    bytes,
    error,
    versionId,
    onReady,
    onUnavailable,
    highlightEdit,
    quotes,
    quoteFocusKey,
    warning,
    onWarningDismiss,
    initialScrollTop,
    onScrollChange,
    maxZoom = 1,
}: DocxCanvasProps) {
    const scrollRef = useRef<HTMLDivElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const pageElementsRef = useRef<HTMLElement[]>([]);
    const lastScrollTopRef = useRef(0);
    const renderKeyRef = useRef(0);
    const [renderedBytes, setRenderedBytes] = useState<ArrayBuffer | null>(null);
    const [renderFailure, setRenderFailure] = useState<ArrayBuffer | null>(null);
    const current = useEffectEvent(() => ({
        highlightEdit,
        initialScrollTop,
        onReady,
        onUnavailable,
        onScrollChange,
        quotes,
    }));
    const quoteKey = JSON.stringify(quotes ?? []);
    const viewError = error || (bytes && renderFailure === bytes ? "Failed to render document." : null);
    const preparing = !viewError && (!bytes || renderedBytes !== bytes);
    const applyQuoteHighlights = (
        containerEl: HTMLElement,
        scrollEl: HTMLElement,
        list: CitationQuote[] | undefined,
    ): boolean => {
        const firstMatch = highlightDocxQuotes(containerEl, list ?? []).find(Boolean);
        if (!firstMatch) return false;
        const scrollRect = scrollEl.getBoundingClientRect();
        const targetRect = firstMatch.getBoundingClientRect();
        const offset =
            targetRect.top -
            scrollRect.top +
            scrollEl.scrollTop -
            scrollEl.clientHeight / 2 +
            targetRect.height / 2;
        scrollEl.scrollTop = Math.max(0, offset);
        return true;
    };
    const applyDocxScale = () => {
        const scrollEl = scrollRef.current;
        if (!scrollEl) return;
        fitDocxPages(pageElementsRef.current, scrollEl, maxZoom);
    };
    useEffect(() => {
        const scrollEl = scrollRef.current;
        if (!scrollEl) return;
        let raf = 0;
        const schedule = () => {
            if (raf) cancelAnimationFrame(raf);
            raf = requestAnimationFrame(() => applyDocxScale());
        };
        const ro = new ResizeObserver(schedule);
        ro.observe(scrollEl);
        return () => {
            if (raf) cancelAnimationFrame(raf);
            ro.disconnect();
        };
    }, []);
    useEffect(() => {
        let cancelled = false;
        let dispose = () => {};
        if (!bytes || !containerRef.current || !scrollRef.current) return;
        const scrollEl = scrollRef.current;
        const containerEl = containerRef.current;
        lastScrollTopRef.current = scrollEl.scrollTop;
        const thisRender = ++renderKeyRef.current;
        const fontsReady = document.fonts ? document.fonts.ready : undefined;
        (async () => {
            try {
                const doc = await parseAsync(bytes, DOCX_RENDER_OPTIONS) as PreviewDocument & DocxNoteModel;
                dispose = doc.dispose;
                tagDocxMarkers(doc);
                if (cancelled) return;
                await renderDocument(
                    doc,
                    containerEl,
                    undefined,
                    DOCX_RENDER_OPTIONS,
                );
                if (cancelled) return;
                const rendered = finalizeDocxDom(containerEl);
                pageElementsRef.current = rendered.pages;
                quietBrokenDocxImages(rendered.images);
                await Promise.all([
                    fontsReady,
                    ...rendered.images.map((image) => image.decode?.().catch(() => undefined)),
                ]);
                if (cancelled) return;
                applyDocxScale();
                if (cancelled) return;
                requestAnimationFrame(() => {
                    if (
                        cancelled || !scrollRef.current ||
                        thisRender !== renderKeyRef.current
                    )
                        return;
                    const {
                        highlightEdit: pendingHighlight,
                        initialScrollTop: pendingInitialScroll,
                        onReady: ready,
                        quotes: pendingQuotes,
                    } = current();
                    if (typeof pendingInitialScroll === "number") {
                        highlightDocxQuotes(containerEl, pendingQuotes ?? []);
                        scrollRef.current.scrollTop = pendingInitialScroll;
                    } else if (pendingHighlight) {
                        scrollToHighlight(
                            containerEl,
                            scrollRef.current,
                            pendingHighlight,
                        );
                        if (pendingQuotes?.length) {
                            highlightDocxQuotes(containerEl, pendingQuotes);
                        }
                    } else if (
                        pendingQuotes &&
                        applyQuoteHighlights(
                            containerEl,
                            scrollRef.current,
                            pendingQuotes,
                        )
                    ) {
                        // The quote helper applied the requested scroll position.
                    } else {
                        scrollRef.current.scrollTop = lastScrollTopRef.current;
                    }
                    setRenderedBytes(bytes);
                    ready?.();
                });
                if (cancelled) dispose();
            } catch (e) {
                console.error("docx-preview render failed", e);
                dispose();
                if (!cancelled) { setRenderFailure(bytes); current().onUnavailable?.(); }
            }
        })();
        return () => {
            cancelled = true;
            dispose();
        };
    }, [bytes]);
    useEffect(() => {
        if (!highlightEdit || !containerRef.current || !scrollRef.current)
            return;
        scrollToHighlight(
            containerRef.current,
            scrollRef.current,
            highlightEdit,
        );
    }, [highlightEdit?.key]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => {
        if (!containerRef.current || !scrollRef.current) return;
        applyQuoteHighlights(
            containerRef.current,
            scrollRef.current,
            current().quotes,
        );
    }, [quoteKey, quoteFocusKey]);
    useEffect(() => {
        const el = scrollRef.current;
        if (!el) return;
        let frame = 0;
        const onScroll = () => {
            lastScrollTopRef.current = el.scrollTop;
            if (frame) return;
            frame = requestAnimationFrame(() => {
                frame = 0;
                current().onScrollChange?.(el.scrollTop);
            });
        };
        el.addEventListener("scroll", onScroll, { passive: true });
        return () => {
            el.removeEventListener("scroll", onScroll);
            if (frame) {
                cancelAnimationFrame(frame);
                current().onScrollChange?.(lastScrollTopRef.current);
            }
        };
    }, []);
    return (
        <div
            className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-gray-100 rounded-lg"
        >
            {warning && (
                <div className="absolute top-2 left-2 z-10 flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-800 shadow-sm">
                    <span>{warning}</span>
                    <button
                        type="button"
                        onClick={() => onWarningDismiss?.()}
                        className="text-amber-600 hover:text-amber-900"
                        aria-label="Dismiss warning"
                    >
                        {"\u00d7"}
                    </button>
                </div>
            )}
            <div
                ref={scrollRef}
                className="docx-view-scroll min-h-0 min-w-0 flex-1 overflow-auto px-5 pt-5 pb-3"
                style={{ scrollbarGutter: "stable" }}
                aria-busy={preparing}
                data-document-id={documentId}
                data-version-id={versionId ?? ""}
            >
                {preparing && (
                    <div className="beaver-loading-indicator absolute inset-0 flex items-center justify-center" role="status" aria-label="Loading document">
                        <Loader2 className="h-7 w-7 animate-spin text-gray-400" />
                    </div>
                )}
                {viewError && (
                    <div className="flex h-full items-center justify-center">
                        <p className="text-sm text-red-700">{viewError}</p>
                    </div>
                )}
                <div ref={containerRef} className="docx-view-container"
                    data-legal-text="1"
                    data-legal-block={preparing || viewError ? undefined : ""}
                    data-locator-kind="document" data-locator-value="document"
                    style={{ visibility: preparing || viewError ? "hidden" : undefined }} />
            </div>
        </div>
    );
}
