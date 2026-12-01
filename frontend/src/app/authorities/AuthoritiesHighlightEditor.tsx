import { memo, startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Highlighter, MousePointer2, Pencil, Redo2,
  Trash2, Undo2, X } from 'lucide-react';
import { Modal } from '@/app/components/modals/Modal';
import { Button } from '@/app/components/ui/button';
import { PdfView } from '@/app/components/shared/views/PdfView';
import { takePdfSelection, type AnnotationTool } from '../../../../shared/pdf/pdfAnnotationLayer';
import { cn, errorMessage } from '@/app/lib/utils';
import { emptyAnnotationSet,
  type PdfAnnotation, type PdfAnnotationSet } from '../../../../shared/pdf-annotations.mjs';
import type { AuthoritiesHost } from './host';
import { OptionCards } from './OptionCards';
import { passageOptions } from './BookFront';
import { SourceOcrProgress, type SourceOcrPanel, type SourceOcrStatus } from './sourceOcr';
import { toValue, useMachine } from '@/app/lib/useMachine';
import type { AuthoritiesAction, AuthoritiesBuildSettings, AuthoritiesProduct } from './types';
import { sourcePageLabels } from './workspaceHelpers';

type Marking = AuthoritiesBuildSettings['passageMarking'];

type Fragments = PdfAnnotation['fragments'];
const rectsTouch = ([a0, b0, a1, b1]: Fragments[number]['rects'][number], [c0, d0, c1, d1]: Fragments[number]['rects'][number]) => {
  const gap = Math.min(b1 - b0, d1 - d0) / 2;
  return a0 <= c1 + gap && c0 <= a1 + gap && b0 <= d1 && d0 <= b1;
};
const insideFragments = (outer: Fragments, inner: Fragments) => inner.every(({ pageNumber, rects }) => rects.every(([x0, y0, x1, y1]) =>
  outer.some(f => f.pageNumber === pageNumber && f.rects.some(([a0, b0, a1, b1]) =>
    x0 >= a0 - 1e-4 && x1 <= a1 + 1e-4 && y0 >= b0 - 1e-4 && y1 <= b1 + 1e-4))));

/** Merges a new text highlight into overlapping existing highlights on the same PDF. */
function mergeHighlight(marks: PdfAnnotation[], fragments: Fragments, text: string): { select: string; next?: PdfAnnotation[] } {
  const joined = marks.filter(mark => mark.kind === 'highlight' &&
    mark.fragments.some(l => fragments.some(r => l.pageNumber === r.pageNumber && l.rects.some(a => r.rects.some(b => rectsTouch(a, b))))));
  const holder = joined.find(mark => insideFragments(mark.fragments, fragments));
  if (holder) return { select: holder.id };
  const pages = new Map<number, Fragments[number]['rects']>();
  for (const part of [...joined.flatMap(mark => mark.fragments), ...fragments])
    for (const rect of part.rects) {
      const lines = pages.get(part.pageNumber) ?? [];
      pages.set(part.pageNumber, lines);
      const line = lines.find(([, y0, , y1]) => (rect[1] + rect[3]) / 2 >= y0 && (rect[1] + rect[3]) / 2 <= y1);
      if (line) { line[0] = Math.min(line[0], rect[0]); line[2] = Math.max(line[2], rect[2]); } else lines.push([...rect]);
    }
  const merged = [...pages].sort(([a], [b]) => a - b).map(([pageNumber, rects]) =>
    ({ pageNumber, rects: rects.sort((a, b) => a[1] - b[1] || a[0] - b[0]) }));
  const excerpt = [...joined.map(mark => ({ at: mark.fragments, text: mark.excerpt ?? '' })), { at: fragments, text }]
    .sort((a, b) => a.at[0].pageNumber - b.at[0].pageNumber || a.at[0].rects[0][1] - b.at[0].rects[0][1] || a.at[0].rects[0][0] - b.at[0].rects[0][0])
    .reduce((all, { text: next }) => {
      if (all.includes(next)) return all;
      for (let n = Math.min(all.length, next.length); n > 0; n--) if (all.endsWith(next.slice(0, n))) return all + next.slice(n);
      return all ? `${all} ${next}` : next;
    }, '');
  const gone = new Set(joined.map(mark => mark.id)), id = joined[0]?.id ?? crypto.randomUUID();
  return { select: id, next: [...marks.filter(mark => !gone.has(mark.id)), { ...joined[0], id, kind: 'highlight', origin: 'manual',
    label: joined[0]?.label ?? 'Custom highlight', excerpt: excerpt.slice(0, 2_000),
    rgb: joined[0]?.rgb ?? [1, .92, .6], opacity: joined[0]?.opacity ?? .45, fragments: merged }] };
}

type Entry = Extract<AuthoritiesAction, { type: 'set-annotations' }>['entries'][number];
type Choice = { authorityId: string; bindingRole: string; sourceSha256: string; title: string };
type OpenPdf = {
  set: PdfAnnotationSet; history: PdfAnnotation[][]; position: number; warning: string;
  saved: PdfAnnotation[]; review: 'preparing' | 'ready' | 'edited';
};
const choicesFor = (product: AuthoritiesProduct, tabs: ReadonlyMap<string,string>): Choice[] =>
  (tabs.size ? Array.from(tabs.keys()) : product.state.authorityOrder).flatMap(id => {
    const authority = product.state.authorities[id];
    if (!authority || authority.excluded || authority.source.kind !== 'attached') return [];
    const sources = authority.source.sources;
    return sources.map(source => ({ authorityId: id, bindingRole: source.bindingRole,
      sourceSha256: source.sourceSha256,
      title: [tabs.get(id), authority.displayName || authority.name || authority.citation,
        ...(sources.length > 1 ? [source.language === 'fr' ? 'French' : 'English'] : [])].filter(Boolean).join(' — ') }));
  });

const savedSet = (product: AuthoritiesProduct, choice: Choice) => {
  const saved = product.state.authorities[choice.authorityId].annotations?.[choice.bindingRole];
  return saved?.sourceSha256 === choice.sourceSha256 ? saved : undefined;
};

type Prepared = { set: PdfAnnotationSet; warning: string };
const pageMarkedWarning = (labels: string[]) => labels.length
  ? `The cited page carries the mark for ${labels.join(', ')} because that paragraph's text was not found.` : '';
/**
 * Highlights saved for review keep the marks they were prepared with, so a new choice prepares
 * their automatic marks again; marks the reviewer added stay. A source that cannot be read keeps
 * what it had.
 */
async function prepareAgain(product: AuthoritiesProduct, sources: Choice[], host: AuthoritiesHost,
  report: (done: number) => void) {
  const entries: Entry[] = [], failed: string[] = [];
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index];
    try {
      if (!host.readSource || !host.prepareAnnotations) throw new Error('Automatic marking is unavailable.');
      const file = await host.readSource(product, source.bindingRole);
      const { annotations } = await host.prepareAnnotations(product, source.authorityId, source.bindingRole, file);
      const kept = savedSet(product, source)!.marks.filter(mark => mark.origin === 'manual');
      entries.push({ authorityId: source.authorityId, bindingRole: source.bindingRole,
        annotations: { ...annotations, marks: [...annotations.marks, ...kept] } });
    } catch { failed.push(source.title); }
    report(index + 1);
  }
  return { entries, failed };
}

/** A new marking's saved highlights being prepared again: its save awaited, then each source's marks. */
type Remarking = { stage: 'idle' } | { stage: 'saving'; marking: Marking } | { stage: 'preparing'; done: number; total: number } |
  { stage: 'failed'; message: string };
const NOT_REMARKING: Remarking = { stage: 'idle' };

export function AuthoritiesHighlights({ product, tabs, host, busy, ocr, onAction, onSaved }: {
  product: AuthoritiesProduct; tabs: ReadonlyMap<string,string>; host: AuthoritiesHost; busy: boolean;
  ocr: SourceOcrPanel;
  onAction(action: AuthoritiesAction): void;
  onSaved(product: AuthoritiesProduct): void;
}) {
  const [open, setOpen] = useState(false);
  const choices = choicesFor(product, tabs);
  // A new marking prepares again only once the draft is saved with it: the host prepares from
  // the saved draft. Before paint, so the cards never show it chosen and idle in between.
  const [remarking, setRemarking] = useState<Remarking>(NOT_REMARKING);
  const pending = remarking.stage === 'saving' ? remarking.marking : undefined;
  useLayoutEffect(() => {
    if (!pending || product.state.settings.passageMarking !== pending) return;
    const saved = choicesFor(product, tabs).filter(choice => savedSet(product, choice));
    const total = saved.length;
    if (!total) return setRemarking(NOT_REMARKING);
    setRemarking({ stage: 'preparing', done: 0, total });
    void prepareAgain(product, saved, host, done => setRemarking({ stage: 'preparing', done, total }))
      .then(({ entries, failed }) => {
        setRemarking(failed.length ? { stage: 'failed', message: `Highlights could not be prepared again for ${failed.join(', ')}.` } : NOT_REMARKING);
        // The save holds the workspace until it lands, as every other draft change does.
        if (entries.length) onAction({ type: 'set-annotations', entries });
      });
  }, [pending, product]); // eslint-disable-line react-hooks/exhaustive-deps
  if (product.state.outputMode === 'table') return null;
  const preparing = remarking.stage === 'preparing';
  const choose = (passageMarking: Marking) => {
    setRemarking({ stage: 'saving', marking: passageMarking });
    onAction({ type: 'set-settings', settings: { passageMarking } });
  };
  // The marking chosen at import is shown here too, closed under its name, and can be changed at any time.
  const subtitle = preparing ? `Preparing highlights: ${remarking.done} of ${remarking.total} PDFs.`
    : remarking.stage === 'failed' ? remarking.message
      : choices.length ? 'Review and adjust passage marks in your source PDFs.' : 'No source PDFs to mark yet.';
  return <><section aria-label="Highlights" className="mt-3 rounded-xl border border-gray-300 bg-white shadow-sm">
    <div className="flex min-h-16 flex-wrap items-center justify-between gap-3 border-b border-gray-200 px-4 py-3">
      <div className="min-w-0"><h2 className="font-semibold text-gray-950">Highlights</h2>
        <p className="truncate text-sm text-gray-600">{subtitle}</p></div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="outline" className="h-9 border-gray-400"
          disabled={busy || preparing || !host.readSource || !choices.length} onClick={() => setOpen(true)}><Highlighter /> Edit in PDF</Button>
      </div>
    </div>
    <div className="p-4">
      <OptionCards legend="Passage marking" value={product.state.settings.passageMarking}
        options={passageOptions(product.state.settings.profileId)} columns collapsed disabled={busy || preparing}
        onChange={choose} />
    </div>
  </section>
    {open && <AuthoritiesHighlightEditor product={product} choices={choices} host={host} ocr={ocr}
      onClose={() => setOpen(false)} onSaved={onSaved} />}
  </>;
}

/** The marks from the start of the PDF to its end: by page, then from the top of the page down. */
const inReadingOrder = (marks: readonly PdfAnnotation[]) => [...marks].sort((a, b) => {
  // Rects run from the page's top-left, so the smallest top is highest on the page.
  const at = (mark: PdfAnnotation) => { const first = mark.fragments[0]; const top = first ? Math.min(...first.rects.map(r => r[1])) : 0;
    return [first?.pageNumber ?? 0, top]; };
  const [pa, ta] = at(a), [pb, tb] = at(b);
  return pa - pb || ta - tb;
});


type HighlightKeyContext = {
  saving: boolean; disabled: boolean; choiceCount: number; selectedId: string | null;
  go: (step: number) => void; undo: () => void; redo: () => void; remove: (id: string) => void;
  clearSelection: () => void;
};

function runHighlightEditShortcut(event: React.KeyboardEvent, ctx: HighlightKeyContext): boolean {
  const key = event.key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && key === 'z') {
    event.preventDefault(); event.stopPropagation(); if (event.shiftKey) ctx.redo(); else ctx.undo(); return true;
  }
  if ((event.ctrlKey || event.metaKey) && key === 'y') { event.preventDefault(); ctx.redo(); return true; }
  if ((event.key === 'Delete' || event.key === 'Backspace') && ctx.selectedId) { event.preventDefault(); ctx.remove(ctx.selectedId); return true; }
  if (event.key === 'Escape' && ctx.selectedId) { event.preventDefault(); event.stopPropagation(); ctx.clearSelection(); return true; }
  return false;
}

function handleHighlightKeyDown(event: React.KeyboardEvent, ctx: HighlightKeyContext) {
  const input = event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable=true]');
  const arrow = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
  if (input || (arrow && (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey))) return;
  if (arrow) { if (!ctx.saving && ctx.choiceCount >= 2) { event.preventDefault(); ctx.go(arrow); } return; }
  if (!ctx.disabled) runHighlightEditShortcut(event, ctx);
}

type RoleTextLoader = (role: string, page: number, signal: AbortSignal) =>
  ReturnType<NonNullable<ComponentProps<typeof PdfView>['loadRecognizedText']>>;

const EditorPdfSlot = memo(function EditorPdfSlot({ roleKey, bytes, pageLabels, isShown, tool, selectedId, focus,
  disabled, marks, recognitionKey, readRecognizedText, onDrawn, onSelect, onCreate }: {
  roleKey: string; bytes: Uint8Array; pageLabels: ComponentProps<typeof PdfView>['pageLabels']; isShown: boolean;
  tool: AnnotationTool; selectedId: string | null; focus?: { id: string; request: number };
  disabled: boolean; marks: PdfAnnotation[];
  recognitionKey: string;
  readRecognizedText?: RoleTextLoader;
  onDrawn: (key: string) => void;
  onSelect: (id: string | null) => void;
  onCreate: (key: string, fragments: Fragments, text: string) => void;
}) {
  const onRendered = useCallback(() => onDrawn(roleKey), [onDrawn, roleKey]);
  const onUnavailable = useCallback(() => onDrawn(roleKey), [onDrawn, roleKey]);
  const loadRecognizedText = useMemo(() => readRecognizedText
    ? (page: number, signal: AbortSignal) => readRecognizedText(roleKey, page, signal)
    : undefined, [readRecognizedText, roleKey, recognitionKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const annotationEditor = useMemo(() => ({
    marks, tool, selectedId, focus, disabled, onSelect,
    onCreate: (fragments: Fragments, text: string) => onCreate(roleKey, fragments, text),
  }), [marks, tool, selectedId, focus, disabled, onSelect, onCreate, roleKey]);
  return <div className={cn('absolute inset-0 flex', isShown && 'z-10')}>
    <PdfView doc={null} bytes={bytes} rounded={false} ariaLabel="Authority PDF editor" hidden={!isShown}
      pageLabels={pageLabels} loadRecognizedText={loadRecognizedText}
      onRendered={onRendered} onUnavailable={onUnavailable} annotationEditor={annotationEditor} />
  </div>;
});

const HighlightEditorPdfs = memo(function HighlightEditorPdfs({ pdfsRef, base, ocrTracked, choices, kept, pdfs, role, shown, tool, selectedId, focus, disabled,
  loading, documents, readRecognizedText, onDrawn, setSelectedId, onCreate }: {
  pdfsRef: React.RefObject<HTMLDivElement | null>;
  base: AuthoritiesProduct; ocrTracked: SourceOcrPanel['tracked']; choices: Choice[]; kept: string[];
  pdfs: Record<string, { bytes: Uint8Array }>; role: string; shown: string; tool: AnnotationTool;
  selectedId: string | null; focus?: { id: string; request: number };
  disabled: boolean; loading: boolean; documents: Record<string, OpenPdf>;
  readRecognizedText?: RoleTextLoader;
  onDrawn: (key: string) => void;
  setSelectedId: (id: string | null) => void;
  onCreate: (key: string, fragments: Fragments, text: string) => void;
}) {
  const labelsByRole = useMemo(() => Object.fromEntries(choices.map((c) =>
    [c.bindingRole, sourcePageLabels(base, c.bindingRole)])), [base, choices]);
  const empty = useMemo<PdfAnnotation[]>(() => [], []);
  return <div ref={pdfsRef} className="relative flex min-h-0 min-w-0 overflow-hidden rounded-lg border border-gray-300 bg-gray-100 md:mr-3">
    {choices.map(choice => choice.bindingRole).filter(key => kept.includes(key) && pdfs[key]).map(key => {
      const on = key === role, doc = documents[key], recognition = ocrTracked[key];
      const marks = doc ? doc.history[doc.position] : empty;
      const recognitionKey = `${recognition?.state ?? ''}\n${recognition?.recognized ?? ''}`;
      return <EditorPdfSlot key={key} roleKey={key} bytes={pdfs[key].bytes} pageLabels={labelsByRole[key]}
        isShown={key === shown} tool={on ? tool : 'select'} selectedId={on ? selectedId : null} focus={on ? focus : undefined}
        disabled={disabled || (key === shown && !on)} marks={marks}
        recognitionKey={recognitionKey} readRecognizedText={readRecognizedText}
        onDrawn={onDrawn} onSelect={setSelectedId} onCreate={onCreate} />;
    })}
    {!pdfs[shown] && <div className="grid min-h-48 flex-1 place-items-center bg-gray-100 text-sm text-gray-600" role="status">{!loading && 'PDF unavailable'}</div>}
  </div>;
});

function HighlightsSidebarControls({ role, choices, saving, disabled, tool, current, selectedId, neighbour,
  onSelectRole, onGo, onTool, onUndo, onRedo, onDeleteSelected }: {
  role: string; choices: Choice[]; saving: boolean; disabled: boolean; tool: AnnotationTool;
  current?: OpenPdf; selectedId: string | null; neighbour: (step: number) => Choice;
  onSelectRole: (role: string) => void; onGo: (step: number) => void; onTool: (tool: AnnotationTool) => void;
  onUndo: () => void; onRedo: () => void; onDeleteSelected: () => void;
}) {
  return <div className="flex shrink-0 flex-col gap-3 p-3">
    <div className="flex min-w-0 items-center gap-1">
      <Button type="button" variant="outline" size="icon-sm" className="shrink-0 border-gray-400" disabled={saving || choices.length < 2} onClick={() => onGo(-1)} title={`Previous: ${neighbour(-1).title}`} aria-label={`Previous authority: ${neighbour(-1).title}`}><ChevronLeft /></Button>
      {/* The height of the arrows beside it, its chevron in room of its own so no title runs under it. */}
      <span className="relative min-w-0 flex-1">
        <select aria-label="Authority PDF" value={role} disabled={saving} onChange={event => startTransition(() => onSelectRole(event.target.value))}
          className="h-8 w-full min-w-0 appearance-none truncate rounded-md border border-gray-400 bg-white pl-2 pr-7 text-sm">
          {choices.map(choice => <option key={choice.bindingRole} value={choice.bindingRole}>{choice.title}</option>)}</select>
        <ChevronDown aria-hidden className="pointer-events-none absolute right-2 top-2 size-4 text-gray-700" /></span>
      <Button type="button" variant="outline" size="icon-sm" className="shrink-0 border-gray-400" disabled={saving || choices.length < 2} onClick={() => onGo(1)} title={`Next: ${neighbour(1).title}`} aria-label={`Next authority: ${neighbour(1).title}`}><ChevronRight /></Button>
    </div>
    {/* Three equal cells, so the tools never wrap onto a second row. */}
    <div role="group" aria-label="Highlight tool" className="grid grid-cols-3 gap-1">
      {([{ value: 'select', label: 'Select', short: 'Select', Icon: MousePointer2 }, { value: 'highlight', label: 'Highlight text', short: 'Highlight', Icon: Highlighter },
        { value: 'draw', label: 'Draw highlight', short: 'Draw', Icon: Pencil }] as const).map(({ value, label, short, Icon }) => <Button key={value} type="button"
          variant={tool === value ? 'default' : 'ghost'} aria-pressed={tool === value} aria-label={label} title={label} disabled={!current} onPointerDown={event => { if (value === 'highlight') event.preventDefault(); }}
          onClick={() => onTool(value)} className="h-8 min-w-0 gap-1 px-1.5 text-xs"><Icon /><span className="truncate">{short}</span></Button>)}
    </div>
    <div className="flex items-center gap-1">
      <Button type="button" variant="outline" size="icon-sm" className="border-gray-400" aria-label="Delete selected highlight" disabled={disabled || !selectedId} onClick={onDeleteSelected}><Trash2 /></Button>
      <Button type="button" variant="outline" size="icon-sm" className="border-gray-400" aria-label="Undo" disabled={!current?.position} onClick={onUndo}><Undo2 /></Button>
      <Button type="button" variant="outline" size="icon-sm" className="border-gray-400" aria-label="Redo" disabled={!current || current.position >= current.history.length - 1} onClick={onRedo}><Redo2 /></Button>
    </div>
  </div>;
}

const MarkRow = memo(function MarkRow({ mark, selected, cardRefs, onSelect, onDelete }: {
  mark: PdfAnnotation; selected: boolean; cardRefs: React.MutableRefObject<Map<string, HTMLLIElement>>;
  onSelect: (id: string) => void; onDelete: (id: string) => void;
}) {
  return <li ref={node => { if (node) cardRefs.current.set(mark.id, node); else cardRefs.current.delete(mark.id); }}
    className={cn('flex rounded-md border', selected ? 'border-accent-700 bg-accent-50' : 'border-gray-200 bg-white hover:border-gray-400')}>
    <button type="button" aria-pressed={selected} className="min-w-0 flex-1 px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent-600" onClick={() => onSelect(mark.id)}>
      <span className="flex items-baseline justify-between gap-2 text-sm font-medium text-gray-950">{mark.label}<span className="shrink-0 text-xs font-normal text-gray-500">p {mark.fragments.map(f => f.pageNumber).join(', ')}</span></span>
      {mark.excerpt && <span className="mt-0.5 line-clamp-2 text-xs leading-5 text-gray-600">{mark.excerpt}</span>}
    </button>
    <Button type="button" variant="ghost" size="icon-sm" className="m-1 shrink-0" aria-label={`Delete ${mark.label}`} onClick={() => onDelete(mark.id)}><Trash2 /></Button>
  </li>;
});

function HighlightsMarkList({ marks, current, selectedId, visibleError, cardRefs, onSelect, onDelete }: {
  marks: PdfAnnotation[]; current?: OpenPdf; selectedId: string | null; visibleError: string;
  cardRefs: React.MutableRefObject<Map<string, HTMLLIElement>>;
  onSelect: (id: string) => void; onDelete: (id: string) => void;
}) {
  const ordered = useMemo(() => inReadingOrder(marks), [marks]);
  return <div className="min-h-0 flex-1 overflow-y-auto p-2">
    <ul className="space-y-1">{ordered.map(mark => <MarkRow key={mark.id} mark={mark}
      selected={mark.id === selectedId} cardRefs={cardRefs} onSelect={onSelect} onDelete={onDelete} />)}</ul>
    {current?.review === 'preparing' ? <p role="status" className="px-1 py-4 text-sm text-gray-500">Preparing highlights</p>
      : !visibleError && !marks.length && current && <p className="px-1 py-4 text-sm text-gray-500">No highlights. Select text or draw on the PDF to add one.</p>}
  </div>;
}

function HighlightsSidebar({ role, choices, saving, disabled, tool, current, selectedId, marks, count, shown, shownRecognition,
  visibleError, error, dirty, ocr, cardRefs, neighbour, setRole, go, onTool,
  undo, redo, remove, onSelectMark, close, save }: {
  role: string; choices: Choice[]; saving: boolean; disabled: boolean; tool: AnnotationTool;
  current?: OpenPdf; selectedId: string | null; marks: PdfAnnotation[]; count?: number; shown: string;
  shownRecognition?: SourceOcrStatus; visibleError: string; error: string; dirty: boolean; ocr: SourceOcrPanel;
  cardRefs: React.MutableRefObject<Map<string, HTMLLIElement>>;
  neighbour: (step: number) => Choice; setRole: (role: string) => void; go: (step: number) => void;
  onTool: (tool: AnnotationTool) => void;
  undo: () => void; redo: () => void; remove: (id: string) => void;
  onSelectMark: (id: string) => void;
  close: () => void; save: () => Promise<void>;
}) {
  return <aside aria-label="Highlights" aria-busy={shown !== role} className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-gray-300">
    <div className="flex items-center justify-between gap-2 px-3 pt-2">
      <h2 className="text-sm font-semibold">Highlights <span className="font-normal text-gray-500">{count ?? ''}</span></h2>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="Close highlights" disabled={saving || dirty} onClick={close}><X /></Button>
    </div>
    <HighlightsSidebarControls role={role} choices={choices} saving={saving} disabled={disabled} tool={tool}
      current={current} selectedId={selectedId} neighbour={neighbour} onSelectRole={setRole} onGo={go}
      onTool={onTool}
      onUndo={undo} onRedo={redo} onDeleteSelected={() => selectedId && remove(selectedId)} />
    <HighlightsMarkList marks={marks} current={current} selectedId={selectedId} visibleError={visibleError}
      cardRefs={cardRefs} onSelect={onSelectMark}
      onDelete={remove} />
    {shownRecognition && <div className="shrink-0 border-t border-gray-200 px-3 py-2">
      <SourceOcrProgress status={shownRecognition} ocr={ocr} /></div>}
    {(visibleError || saving) && <p role={visibleError ? 'alert' : 'status'} className="shrink-0 border-t border-gray-200 px-3 py-2 text-sm text-gray-600">
      {visibleError || 'Saving…'}
      {error && dirty && <Button disabled={saving} onClick={() => void save()}>Retry</Button>}
    </p>}
  </aside>;
}

function AuthoritiesHighlightEditor({ product, choices: initialChoices, host, ocr, onClose, onSaved }: {
  product: AuthoritiesProduct; choices: Choice[]; host: AuthoritiesHost; ocr: SourceOcrPanel;
  onClose(): void; onSaved(product: AuthoritiesProduct): void;
}) {
  // A review edits one known revision; a concurrent write must not be silently overwritten.
  const [base] = useState(product);
  const [choices] = useState(initialChoices);
  const [role, setRole] = useState(choices[0].bindingRole);
  const pdfsRef = useRef<HTMLDivElement>(null);
  const [documents, setDocuments] = useState<Record<string,OpenPdf>>({});
  const [pdfs, setPdfs] = useState<Record<string, { bytes: Uint8Array }>>({});
  const [tool, setTool] = useState<AnnotationTool>('select');
  const [selectedId, setSelectedId] = useState<string|null>(null);
  const [focus, setFocus] = useState<{ id: string; request: number }>();
  // Numbered across sources: a viewer skips a request number it has already scrolled to, so one
  // that started again at 1 for each source dropped the first card click after a single click before.
  const focusRequests = useRef(0);
  const [saving, setSaving, latestSaving] = useMachine(toValue<boolean>, false);
  const [showSaving, setShowSaving] = useState(false);
  const [error, setError] = useState(''), [textError, setTextError] = useState('');
  const cardRefs = useRef(new Map<string,HTMLLIElement>());
  const source = choices.find(choice => choice.bindingRole === role)!;
  const recognition = ocr.tracked[role];
  const neighbour = (step: number) => choices[(choices.indexOf(source)+step+choices.length)%choices.length];
  const go = (step: number) => startTransition(() => setRole(neighbour(step).bindingRole));
  // The sources either side are opened and drawn out of sight, so moving to one shows it at once.
  // Otherwise the panel shows the source on screen until the next one's PDF is drawn, so a switch
  // replaces the PDF and its marks, status and recognition in the same frame, in the task that
  // draws the page.
  const [drawn, setDrawn] = useState<ReadonlySet<string>>(new Set());
  const [last, setLast] = useState(role);
  const shown = drawn.has(role) || error || !pdfs[last] ? role : last, shownRecognition = ocr.tracked[shown];
  if (shown === role && last !== role) setLast(role);
  const nearKey = `${role}\0${neighbour(1).bindingRole}\0${neighbour(-1).bindingRole}`;
  const keptRaw = `${shown}\0${nearKey}`;
  const kept = useMemo(() => [...new Set(keptRaw.split('\0'))], [keptRaw]);
  const wanted = useMemo(() => drawn.has(role) ? [...new Set(nearKey.split('\0'))] : [role], [drawn, nearKey, role]);
  const loading = !pdfs[role] && !error;
  const current = documents[shown], marks = current?.history[current.position] ?? [];
  // The count is the shown source's own, and only once its marks are known.
  const count = current && current.review !== 'preparing' ? marks.length : undefined;
  const visibleError = error || current?.warning || textError;
  const dirty = Object.values(documents).some(document => document.saved !== document.history[document.position]);
  // Edits wait while the next source opens; the controls keep their look meanwhile.
  const disabled = loading || !current;
  const changeDocument = useCallback((update: (document: OpenPdf) => OpenPdf) => setDocuments(values => {
    const document = values[role]; return document ? { ...values, [role]: update(document) } : values;
  }), [role]);
  const edit = useCallback((update: (marks: PdfAnnotation[]) => PdfAnnotation[]) => {
    if (disabled) return;
    changeDocument(document => {
      const next = update(document.history[document.position]);
      const history = [...document.history.slice(0, document.position + 1), next];
      // Shared immutable annotations keep undo inexpensive; do not clone entire PDFs or mark sets.
      return { ...document, history, position: history.length - 1, review: 'edited' };
    });
  }, [disabled, changeDocument]);
  const undo = useCallback(() => { if (!disabled) changeDocument(document => ({...document, position: Math.max(0, document.position - 1)})); }, [disabled, changeDocument]);
  const redo = useCallback(() => { if (!disabled) changeDocument(document => ({...document, position: Math.min(document.history.length - 1, document.position + 1)})); }, [disabled, changeDocument]);
  const remove = useCallback((id: string) => { edit(marks => marks.filter(mark => mark.id !== id)); setSelectedId(prev => prev === id ? null : prev); }, [edit]);
  const selectMark = useCallback((id: string) => { setSelectedId(id); setFocus({ id, request: ++focusRequests.current }); }, []);
  const close = () => { if (!saving && !dirty) startTransition(() => onClose()); };

  useEffect(() => {
    setSelectedId(null); setFocus(undefined); setError(''); setTextError('');
  }, [role, source]);
  type OpeningEntry = { abort: AbortController; prepared: boolean; blob: Promise<Blob> };
  const readDocument = useEffectEvent((key: string) => documents[key]);
  const currentRole = useEffectEvent(() => role);
  const placeDocument = useEffectEvent((key: string, prepared: Prepared, review: OpenPdf['review']) => setDocuments(values =>
    values[key] && values[key].review !== 'preparing' ? values : { ...values,
      [key]: { set: prepared.set, history: [prepared.set.marks], position: 0, warning: prepared.warning, saved: prepared.set.marks, review } }));
  const prepareMarks = useEffectEvent(async (choice: Choice, blobPromise: Promise<Blob>, signal: AbortSignal) => {
    const key = choice.bindingRole, hash = choice.sourceSha256;
    const saved = base.state.authorities[choice.authorityId].annotations?.[key];
    if (saved || base.state.settings.passageMarking === 'none') return;
    const loaded = readDocument(key);
    if (loaded && loaded.review !== 'preparing') return;
    let prepared: Prepared;
    if (!host.prepareAnnotations) {
      prepared = { set: emptyAnnotationSet(hash), warning: 'Automatic marking is unavailable.' };
    } else {
      try {
        const blob = await blobPromise;
        signal.throwIfAborted();
        const { annotations, pageMarked } = await host.prepareAnnotations(base, choice.authorityId, key, blob, signal);
        if (annotations.sourceSha256 !== hash) throw new Error('The marking source does not match this PDF.');
        prepared = { set: annotations, warning: pageMarkedWarning(pageMarked) };
      } catch (cause) {
        signal.throwIfAborted();
        prepared = { set: emptyAnnotationSet(hash), warning: errorMessage(cause) };
      }
    }
    signal.throwIfAborted();
    placeDocument(key, prepared, 'ready');
  });
  /** Reads, checks and opens one source's PDF and its marks. */
  const open = useEffectEvent(async (choice: Choice, entry: OpeningEntry) => {
    const key = choice.bindingRole, signal = entry.abort.signal;
    const saved = base.state.authorities[choice.authorityId].annotations?.[key];
    const automatic = !saved && base.state.settings.passageMarking !== 'none';
    const marks = entry.prepared && automatic ? prepareMarks(choice, entry.blob, signal) : undefined;
    const blob = await entry.blob;
    // The host reads the PDF the draft names (its version or its file, checked against the draft's hash).
    const bytes = new Uint8Array(await blob.arrayBuffer()), hash = choice.sourceSha256; signal.throwIfAborted();
    setPdfs(values => ({ ...values, [key]: { bytes } }));
    const loaded = readDocument(key);
    if (loaded && loaded.review !== 'preparing') return;
    if (saved && saved.sourceSha256 !== hash)
      throw new Error('Saved highlights belong to a different PDF. Relink the original PDF before editing them.');
    const set = saved ?? emptyAnnotationSet(hash);
    if (!automatic) return placeDocument(key, { set, warning: '' }, 'ready');
    placeDocument(key, { set, warning: '' }, 'preparing');
    if (marks) await marks;
  });
  // The source on screen opens first and its neighbours once it is drawn; a source moved away from
  // is closed after the switch, not in it. Background neighbours warm only the PDF bytes so they
  // never queue heavy annotation parsing on the single-threaded runtime worker.
  const opening = useRef(new Map<string, OpeningEntry>());
  const wantedKey = drawn.has(role) ? nearKey : role, keptKey = keptRaw;
  useEffect(() => {
    const startChoice = (choice: Choice, prepare: boolean) => {
      const key = choice.bindingRole, existing = opening.current.get(key);
      if (existing) {
        if (prepare && !existing.prepared) {
          existing.prepared = true;
          void prepareMarks(choice, existing.blob, existing.abort.signal).catch(() => {});
        }
        return;
      }
      if (!host.readSource) {
        if (key === currentRole()) setError('This source cannot be opened.');
        return;
      }
      const abort = new AbortController();
      const entry: OpeningEntry = { abort, prepared: prepare, blob: host.readSource(base, key, abort.signal) };
      opening.current.set(key, entry);
      void open(choice, entry).catch(cause => {
        if (abort.signal.aborted) return;
        opening.current.delete(key);
        if (key === currentRole()) setError(errorMessage(cause));
      });
    };
    const pending = choices.filter(choice => wanted.includes(choice.bindingRole));
    for (const choice of pending) if (choice.bindingRole === role) startChoice(choice, true);
    const background = pending.filter(choice => choice.bindingRole !== role && !opening.current.has(choice.bindingRole));
    const warmHandle = background.length ? (typeof requestIdleCallback === 'function'
      ? { idle: true, id: requestIdleCallback(() => { for (const choice of background) startChoice(choice, false); }, { timeout: 600 }) }
      : { idle: false, id: window.setTimeout(() => { for (const choice of background) startChoice(choice, false); }, 150) }) : undefined;
    const timer = setTimeout(() => {
      const closed = [...opening.current.keys()].filter(key => !kept.includes(key));
      if (!closed.length) return;
      for (const key of closed) { opening.current.get(key)!.abort.abort(); opening.current.delete(key); }
      const drop = <T,>(values: Record<string, T>) => Object.fromEntries(Object.entries(values).filter(([key]) => !closed.includes(key)));
      setPdfs(drop); setDrawn(values => new Set([...values].filter(key => !closed.includes(key))));
    });
    return () => {
      if (warmHandle) if (warmHandle.idle) cancelIdleCallback(warmHandle.id); else clearTimeout(warmHandle.id);
      clearTimeout(timer);
    };
  }, [wantedKey, keptKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { for (const entry of opening.current.values()) entry.abort.abort(); }, []);
  const readRecognizedText = useMemo(() => {
    const read = host.readSourceText;
    if (!read) return undefined;
    return async (targetRole: string, page: number, signal: AbortSignal) => read(base, targetRole, signal, [page]).then(
      text => text.pages.find(item => item.number === page),
      cause => { if (!signal.aborted) setTextError(errorMessage(cause)); return undefined; },
    );
  }, [base, host]);
  const textKey = `${role}\n${recognition?.state}\n${recognition?.recognized}`;
  useEffect(() => { setTextError(''); }, [textKey]);
  useEffect(() => {
    if (!selectedId) return;
    const frame = requestAnimationFrame(() => cardRefs.current.get(selectedId)?.scrollIntoView({ block: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [selectedId]);
  useEffect(() => {
    if(!dirty) return;
    const guard=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue='';};
    window.addEventListener('beforeunload',guard); return ()=>window.removeEventListener('beforeunload',guard);
  },[dirty]);
  async function save() {
    if(latestSaving.current || loading) return;
    const entries:Entry[]=choices.flatMap(choice=>{
      const document=documents[choice.bindingRole];
      const unchanged = document && document.saved === document.history[document.position];
      return document && !unchanged ? [{authorityId:choice.authorityId,bindingRole:choice.bindingRole,
        annotations:{...document.set,marks:document.history[document.position]}}] : [];
    });
    if(!entries.length) return;
    setSaving(true); setError('');
    const showTimer = window.setTimeout(() => setShowSaving(true), 150);
    const finish = () => { clearTimeout(showTimer); setShowSaving(false); setSaving(false); };
    await host.act(base.id, { type: 'set-annotations', entries }).then((next) => {
      setDocuments(values => {
        const updated = { ...values };
        for (const entry of entries) updated[entry.bindingRole] = { ...values[entry.bindingRole], saved: entry.annotations.marks };
        return updated;
      });
      onSaved(next);
    }, (cause) => setError(errorMessage(cause)));
    finish();
  }
  // Each edit paints first, then persists without blocking the highlight frame.
  const autosave = useEffectEvent(() => { if (dirty && !saving && !loading && !error) void save(); });
  useEffect(() => {
    if (!dirty || saving || loading || error) return;
    let timer = 0;
    const frame = requestAnimationFrame(() => { timer = window.setTimeout(() => autosave(), 80); });
    return () => { cancelAnimationFrame(frame); clearTimeout(timer); };
  }, [dirty, documents, saving, loading, error]);
  const onDrawn = useCallback((key: string) => setDrawn(values => values.has(key) ? values : new Set(values).add(key)), []);
  const handleCreate = useCallback((key: string, fragments: Fragments, text: string) => {
    const currentDoc = documents[key];
    const merged = mergeHighlight(currentDoc ? currentDoc.history[currentDoc.position] : [], fragments, text);
    if (merged.next && currentDoc) {
      setDocuments(values => {
        const latest = values[key];
        if (!latest) return values;
        const history = [...latest.history.slice(0, latest.position + 1), merged.next!];
        return { ...values, [key]: { ...latest, review: 'edited', history, position: history.length - 1 } };
      });
    }
    setSelectedId(merged.select);
  }, [documents]);
  const handleTool = useCallback((value: AnnotationTool) => {
    if (value === 'highlight' && !disabled) {
      const taken = takePdfSelection(pdfsRef.current?.querySelector(':scope > .z-10') ?? pdfsRef.current);
      if (taken) handleCreate(role, taken.fragments, taken.text);
    }
    setTool(value);
  }, [disabled, handleCreate, role]);
  return <>
    <Modal open onClose={close} ariaLabel="Highlights" size="2xl"
      className="h-[calc(100dvh-2rem)] max-w-[96rem]" bodyClassName="p-2">
      <div className="flex min-h-0 flex-1 flex-col" onKeyDown={event => handleHighlightKeyDown(event, {
        saving, disabled, choiceCount: choices.length, selectedId, go, undo, redo, remove, clearSelection: () => setSelectedId(null),
      })}>
        <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(16rem,1fr)_minmax(8rem,.45fr)] md:grid-cols-[minmax(0,1fr)_19rem] md:grid-rows-1">
          <HighlightEditorPdfs pdfsRef={pdfsRef} base={base} ocrTracked={ocr.tracked} choices={choices} kept={kept} pdfs={pdfs}
            role={role} shown={shown} tool={tool} selectedId={selectedId} focus={focus} disabled={disabled}
            loading={loading} documents={documents} readRecognizedText={readRecognizedText}
            onDrawn={onDrawn} setSelectedId={setSelectedId} onCreate={handleCreate} />
          <HighlightsSidebar role={role} choices={choices} saving={showSaving} disabled={disabled} tool={tool} current={current}
            selectedId={selectedId} marks={marks} count={count} shown={shown} shownRecognition={shownRecognition}
            visibleError={visibleError} error={error} dirty={dirty} ocr={ocr} cardRefs={cardRefs}
            neighbour={neighbour} setRole={setRole} go={go} onTool={handleTool}
            undo={undo} redo={redo} remove={remove} onSelectMark={selectMark} close={close} save={save} />
        </div>
      </div>
    </Modal>
  </>;
}
