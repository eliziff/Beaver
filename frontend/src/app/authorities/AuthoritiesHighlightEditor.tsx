import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { ChevronDown, ChevronLeft, ChevronRight, Highlighter, MousePointer2, Pause, Pencil, Play, Redo2,
  Trash2, Undo2, X } from 'lucide-react';
import { Modal } from '@/app/components/modals/Modal';
import { Button, buttonClassName } from '@/app/components/ui/button';
import { StepSection } from './StepSection';
import { PdfView } from '@/app/components/shared/views/PdfView';
import type { AnnotationTool } from '../../../../shared/pdf/pdfAnnotationLayer';
import { cn, errorMessage } from '@/app/lib/utils';
import { emptyAnnotationSet,
  type PdfAnnotation, type PdfAnnotationSet } from '../../../../shared/pdf-annotations.mjs';
import type { AuthoritiesHost } from './host';
import { OptionCards, type CardOption } from './OptionCards';
import { authoritiesProfile } from './profiles';
import { recognizing, type SourceOcrPanel, type SourceOcrStatus } from './sourceOcr';
import { toValue, useMachine } from '@/app/lib/useMachine';
import type { AuthoritiesAction, AuthoritiesBuildSettings, AuthoritiesProduct, AuthoritiesProfileId } from './types';

const ocrMessage = (status: SourceOcrStatus, total = status.textlessPages.length) =>
  status.state === 'done' ? 'Text recognition complete'
    : status.state === 'failed' ? status.error || 'Text recognition failed'
    : status.state === 'paused' ? `Recognition paused · ${status.recognized}/${total} pages`
    : status.state === 'cancelled' ? 'Text recognition cancelled'
    : `${status.state === 'waiting' ? 'Waiting to recognize' : 'Recognizing text'} · ${status.recognized}/${total} pages`;
const ocrTone = (status: SourceOcrStatus) => status.state === 'failed' ? 'text-red-800' : 'text-gray-600';

/** Pause (or Resume) and Cancel for one recognition, in slots that stay put whatever its state. */
function OcrControls({ status, ocr, className, label }: { status: SourceOcrStatus; ocr: Omit<SourceOcrPanel, 'tracked'>; className: string; label: string }) {
  const pending = recognizing(status);
  const resumable = ['paused', 'failed', 'cancelled'].includes(status.state);
  return <>
    <button type="button" className={cn(className, status.state === 'done' && 'invisible')}
      disabled={status.state === 'done'} title={resumable ? 'Resume' : 'Pause'}
      aria-label={`${resumable ? 'Resume' : 'Pause'} text recognition for ${status.name}`}
      onClick={() => resumable ? void ocr.begin([status], status.pages?.length ? status.pages : undefined)
        : void ocr.stop([status.role], true)}>
      {resumable ? <Play /> : <Pause />}<span className={label}>{resumable ? 'Resume' : 'Pause'}</span></button>
    <button type="button" className={cn(className, !pending && 'invisible')} disabled={!pending} title="Cancel"
      aria-label={`Cancel text recognition for ${status.name}`} onClick={() => void ocr.stop([status.role], false)}>
      <X /><span className={label}>Cancel</span></button>
  </>;
}
const ocrButton = cn(buttonClassName({ variant: 'outline', size: 'compact' }), 'border-gray-400');
const ocrBar = 'appearance-none overflow-hidden rounded-full bg-gray-100 [&::-moz-progress-bar]:bg-gray-500 [&::-webkit-progress-bar]:bg-gray-100 [&::-webkit-progress-value]:bg-gray-500';

/**
 * Text recognition for one scanned source, watched where the source is being used. Its two
 * controls keep fixed slots, so toggling Pause and Resume or finishing never moves anything.
 */
function SourceOcrProgress({ status, ocr }: { status: SourceOcrStatus; ocr: SourceOcrPanel }) {
  const total = status.textlessPages.length;
  const pending = recognizing(status);
  return <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 text-xs">
    <span role="status" className={cn('min-w-0 truncate', ocrTone(status))}
      title={status.state === 'failed' ? status.error : undefined}>{ocrMessage(status, total)}</span>
    <span className="flex h-8 items-center justify-end gap-1">
      <OcrControls status={status} ocr={ocr} className={cn(ocrButton, 'w-8 px-0')} label="sr-only" /></span>
    <progress value={status.recognized} max={total} aria-label={`Pages recognized in ${status.name}`}
      className={cn('col-span-full h-0.5 w-full', ocrBar, !pending && 'invisible')} />
  </div>;
}

/**
 * The same recognition inside one line of a list row: a short count in a fixed slot, a hairline
 * of progress under it and two icon buttons, so the row keeps its height from start to finish.
 * The full sentence is what assistive technology announces.
 */
export function SourceOcrInline({ status, ocr, className }: { status: SourceOcrStatus; ocr: Omit<SourceOcrPanel, 'tracked'>; className?: string }) {
  const total = status.textlessPages.length;
  const pending = recognizing(status);
  const word = status.state === 'done' ? 'Recognized' : status.state === 'failed' ? 'Failed'
    : status.state === 'cancelled' ? 'Cancelled' : status.state === 'paused' ? 'Paused'
    : status.state === 'waiting' ? 'Waiting' : 'Recognizing';
  const count = pending ? `${status.recognized}/${total}` : '';
  return <div className={cn('@container/ocr flex min-w-0 items-center gap-1 text-xs', className)}>
    <span role="status" className={cn('relative min-w-0 flex-1 truncate tabular-nums', ocrTone(status))}
      title={status.state === 'failed' ? status.error : ocrMessage(status, total)}>
      <span className="sr-only">{ocrMessage(status, total)}</span>
      <span aria-hidden><span className={cn(count && 'hidden @min-[6.5rem]/ocr:inline')}>{word} </span>{count}</span>
      <progress value={status.recognized} max={total} aria-hidden tabIndex={-1}
        className={cn('absolute inset-x-0 -bottom-0.5 h-0.5 w-full', ocrBar, !pending && 'invisible')} />
    </span>
    <OcrControls status={status} ocr={ocr} className={cn(ocrButton, 'size-8 shrink-0 px-0 [&_svg]:size-3.5')} label="sr-only" />
  </div>;
}

type Entry = Extract<AuthoritiesAction, { type: 'set-annotations' }>['entries'][number];
type Choice = { authorityId: string; bindingRole: string; sourceSha256: string; title: string };
type OpenPdf = {
  set: PdfAnnotationSet; history: PdfAnnotation[][]; position: number; warning: string;
  saved: PdfAnnotation[]; review: 'preparing' | 'ready' | 'edited';
};
const choicesFor = (product: AuthoritiesProduct, tabs: ReadonlyMap<string,string>): Choice[] =>
  product.state.authorityOrder.flatMap(id => {
    const authority = product.state.authorities[id];
    if (authority.excluded || authority.source.kind !== 'attached') return [];
    const sources = authority.source.sources;
    return sources.map(source => ({ authorityId: id, bindingRole: source.bindingRole,
      sourceSha256: source.sourceSha256,
      title: [tabs.get(id), authority.displayName || authority.name || authority.citation,
        ...(sources.length > 1 ? [source.language === 'fr' ? 'French' : 'English'] : [])].filter(Boolean).join(' — ') }));
  });

type Marking = AuthoritiesBuildSettings['passageMarking'];
// The colours the book's marks are written in (authoritiesAnnotations.ts), at their opacity.
const RED_LINE = 'rgb(191 20 20 / .9)', BLACK_LINE = 'rgb(20 20 20 / .9)';
export const YELLOW = 'rgb(255 235 153 / .45)';
/** A page in miniature whose middle paragraph is cited, marked as the built book marks it. */
function MarkPreview({ type }: { type: Marking }) {
  const line = type === 'margin' ? RED_LINE : type === 'sidelined' ? BLACK_LINE : undefined;
  return <span aria-hidden="true" className="relative block h-10 w-14 shrink-0 overflow-hidden rounded border border-gray-400 bg-white">
    {[[5, 36], [14, 38], [20, 30], [29, 34]].map(([top, width]) =>
      <span key={top} className="absolute left-2.5 h-0.5 bg-gray-500" style={{ top, width }} />)}
    {line && <span className="absolute left-1 w-0.5" style={{ top: 12, height: 12, background: line }} />}
    {type === 'paragraph' && [12, 18].map(top => <span key={top} className="absolute left-2 h-1.5 mix-blend-multiply"
      style={{ top, width: 42, background: YELLOW }} />)}
    {(type === 'margin' || type === 'text') && <span className="absolute h-1.5 mix-blend-multiply"
      style={{ top: 12, left: 22, width: 20, background: YELLOW }} />}
  </span>;
}
/** A sample decision page, the same every time, its cited paragraph marked as `type` marks it: what a
 *  marking does, shown whatever the brief's own sources are. */
export function MarkingSample({ type }: { type: Marking }) {
  const quote = 'the conduct must be assessed as a whole, and not piece by piece';
  const highlight = { background: YELLOW, boxDecorationBreak: 'clone' as const, WebkitBoxDecorationBreak: 'clone' as const };
  const paragraph = (number: number, text: ReactNode, cited = false) => <p key={number} className="relative m-0 pl-7"
    style={cited && type === 'paragraph' ? highlight : undefined}>
    {cited && type === 'margin' && <span aria-hidden="true" className="absolute -left-3 inset-y-0 w-[3px]" style={{ background: RED_LINE }} />}
    <span className="absolute left-0">[{number}]</span>{text}</p>;
  // The page is a container, so its text is sized to it and always fits, however small it is drawn.
  return <div role="img" aria-label="A sample page marked as chosen" style={{ containerType: 'size' }}
    className="mx-auto aspect-[8.5/11] h-full max-w-full bg-white shadow-[0_1px_3px_rgb(0_0_0/.15)]">
    <div style={{ fontFamily: '"Times New Roman", Times, serif', fontSize: '2.6cqh' }}
      className="flex h-full flex-col gap-[1.6cqh] px-[9%] py-[8%] leading-[1.45] text-gray-900">
    <p className="m-0 text-center font-semibold">R v Sample, 2024 ABKB 1</p>
    {paragraph(11, 'The Crown relies on the accused’s statements to the officers and on the evidence of the two witnesses who saw the vehicle leave the lot shortly after midnight.')}
    {paragraph(12, <>Where the question is whether the accused acted with the required intent, <span style={type === 'margin' || type === 'text' ? highlight : undefined}>{quote}</span>. A single remark, taken alone, will rarely decide it.</>, true)}
    {paragraph(13, 'Counsel for the accused says the statements were made in a state of shock and should be given little weight. I do not accept that submission for the reasons that follow.')}
    {paragraph(14, 'The witnesses were consistent with one another and with the video, and neither was shaken in cross-examination on the points that matter.')}
    </div>
  </div>;
}
export const PASSAGE_OPTIONS: ReadonlyArray<CardOption<Marking>> = [
  { value: 'paragraph', label: 'Paragraph highlight', preview: <MarkPreview type="paragraph" />,
    detail: 'Highlights each cited paragraph or section in yellow.' },
  { value: 'margin', label: 'Red line and quote highlight', preview: <MarkPreview type="margin" />,
    detail: 'Draws a red line beside each cited passage and highlights the quoted words in yellow.' },
  { value: 'text', label: 'Quote highlight', preview: <MarkPreview type="text" />,
    detail: 'Highlights only the quoted words in yellow.' },
  { value: 'none', label: 'No passage marks', preview: <MarkPreview type="none" />,
    detail: 'Leaves the source pages unmarked.' },
];
const MARKED_PASSAGE_OPTIONS = PASSAGE_OPTIONS.filter(({ value }) => value !== 'none');
export const passageOptions = (profileId: AuthoritiesProfileId) =>
  authoritiesProfile(profileId).requirements?.markedPassages ? MARKED_PASSAGE_OPTIONS : PASSAGE_OPTIONS;

const savedSet = (product: AuthoritiesProduct, choice: Choice) => {
  const saved = product.state.authorities[choice.authorityId].annotations?.[choice.bindingRole];
  return saved?.sourceSha256 === choice.sourceSha256 ? saved : undefined;
};

type Prepared = { set: PdfAnnotationSet; warning: string };
type Ahead = { choice: Choice; marks: { status: 'queued' } | { status: 'preparing'; result: Promise<Prepared> } | { status: 'ready'; prepared: Prepared } };
/** Automatic marks prepared before their source is opened, for one draft: all it asks of them but
 *  the step it is on, the marks saved and how much of each authority goes in, which preparing them
 *  reads none of. */
type Store = { draft: string; product: AuthoritiesProduct; abort: AbortController; sources: Map<string, Ahead>;
  queue: Ahead[]; running: boolean };
const stores = new WeakMap<AuthoritiesHost, Store>(), draftKeys = new WeakMap<AuthoritiesProduct['state'], string>();
// What gathering changes as each source arrives, which no source's marks read: the sources attached (each source's own
// PDF is its key, sourceKey), where their files are, and why a lookup or download failed. A source arriving no longer
// discards the marks prepared for the others.
const GATHERED = ['source', 'sourceLookupFailure', 'sourceVerificationUrl', 'sourceDownloadFailure'];
const draftKey = (product: AuthoritiesProduct) => {
  let key = draftKeys.get(product.state);
  const authorities = key === undefined ? new Set<unknown>(Object.values(product.state.authorities)) : undefined;
  if (key === undefined) draftKeys.set(product.state, key = `${product.id}\0${JSON.stringify(product.state,
    function (name, value) { return name === 'annotations' || name === 'excerpt' && typeof value === 'boolean' ||
      this === product.state.settings && ['caseCopy', 'legislationCopy', 'otherCopy', 'contextParagraphs', 'contextPages', 'excerptFirstPage', 'caseLinks'].includes(name) ||
      authorities!.has(this) && GATHERED.includes(name) ||
      (name === 'stage' || name === 'bindings') && this === product.state ? undefined : value; })}`);
  return key;
};
const sourceKey = (choice: Choice) => `${choice.bindingRole}\0${choice.sourceSha256}`;
const pageMarkedWarning = (labels: string[]) => labels.length
  ? `The cited page carries the mark for ${labels.join(', ')} because that paragraph's text was not found.` : '';
function storeFor(host: AuthoritiesHost, product: AuthoritiesProduct) {
  const draft = draftKey(product), held = stores.get(host);
  if (held?.draft === draft) return held;
  held?.abort.abort();
  const store: Store = { draft, product, abort: new AbortController(), sources: new Map(), queue: [], running: false };
  stores.set(host, store);
  return store;
}
/** A source's marks, prepared now if they are not already being prepared. A failure is not kept. */
function prepare(host: AuthoritiesHost, store: Store, ahead: Ahead) {
  if (ahead.marks.status !== 'queued') return ahead.marks.status === 'ready' ? Promise.resolve(ahead.marks.prepared) : ahead.marks.result;
  const { product, abort: { signal } } = store, { authorityId, bindingRole, sourceSha256 } = ahead.choice;
  const result = (async () => {
    const { annotations, pageMarked } = await host.prepareAnnotations!(product, authorityId, bindingRole,
      () => host.readSource!(product, bindingRole, signal), signal);
    if (annotations.sourceSha256 !== sourceSha256) throw new Error('The marking source does not match this PDF.');
    ahead.marks = { status: 'ready', prepared: { set: annotations, warning: pageMarkedWarning(pageMarked) } };
    return ahead.marks.prepared;
  })().catch((error: unknown) => {
    if (store.sources.get(sourceKey(ahead.choice)) === ahead) store.sources.delete(sourceKey(ahead.choice));
    throw error;
  });
  ahead.marks = { status: 'preparing', result };
  return result;
}
/** Queues sources' marks to be prepared one at a time, ahead of the rest when `first`; otherwise
 *  the smallest PDFs first, so that the most sources are ready soonest. */
function prepareAhead(host: AuthoritiesHost, product: AuthoritiesProduct, choices: Choice[], first = false) {
  if (!host.readSource || !host.prepareAnnotations) return;
  const store = storeFor(host, product);
  const size = ({ choice: { bindingRole } }: Ahead) => {
    const binding = product.state.bindings[bindingRole];
    return binding?.kind === 'local-file' ? binding.lastSeen.size : 0;
  };
  const items = choices.map(choice => store.sources.get(sourceKey(choice)) ??
    store.sources.set(sourceKey(choice), { choice, marks: { status: 'queued' } }).get(sourceKey(choice))!)
    .filter(item => item.marks.status === 'queued');
  if (!first) items.sort((left, right) => size(left) - size(right));
  store.queue = first ? [...new Set([...items, ...store.queue])] : [...new Set([...store.queue, ...items])];
  if (store.running) return;
  store.running = true;
  void (async () => {
    for (let next: Ahead | undefined; stores.get(host) === store && (next = store.queue.shift());)
      await prepare(host, store, next).catch(() => { /* The editor prepares it again when it opens. */ });
    store.running = false;
  })();
}
/** Stops preparing ahead, keeping the marks already prepared. */
function stopAhead(host: AuthoritiesHost) {
  const store = stores.get(host);
  if (!store) return;
  store.queue = []; store.abort.abort(); store.abort = new AbortController();
  for (const [id, ahead] of store.sources) if (ahead.marks.status !== 'ready') store.sources.delete(id);
}
/** The marks of the source on screen: at once if prepared, else prepared now, not behind the queue. */
function preparedMarks(host: AuthoritiesHost, product: AuthoritiesProduct, choice: Choice): Prepared | Promise<Prepared> {
  const store = storeFor(host, product), ahead = store.sources.get(sourceKey(choice));
  if (ahead?.marks.status === 'ready') return ahead.marks.prepared;
  const item = ahead ?? store.sources.set(sourceKey(choice), { choice, marks: { status: 'queued' } }).get(sourceKey(choice))!;
  store.queue = store.queue.filter(queued => queued !== item);
  return prepare(host, store, item);
}

/** Whether a source's automatic marks can be prepared now: none are saved, and its text is not
 *  still being recognized. */
const preparable = (product: AuthoritiesProduct, choice: Choice, tracked?: SourceOcrPanel['tracked']) =>
  !product.state.authorities[choice.authorityId].annotations?.[choice.bindingRole] &&
  !recognizing(tracked?.[choice.bindingRole]);
/**
 * Prepares each attached source's automatic marks in the background once its PDF is attached, so
 * the editor shows a source's marks the moment it opens. A scan still being recognized waits for
 * its text; a source with highlights saved is not prepared again. Without a draft, as while a
 * build runs, it stops, so nothing it reads competes with the build.
 */
export function useHighlightsAhead(host: AuthoritiesHost, product: AuthoritiesProduct | undefined,
  tracked?: SourceOcrPanel['tracked']) {
  const choices = product && product.state.outputMode !== 'table' && product.state.settings.passageMarking !== 'none'
    ? choicesFor(product, new Map()).filter(choice => preparable(product, choice, tracked)) : [];
  const key = product && choices.length ? `${draftKey(product)}\0${choices.map(sourceKey).join('\0')}` : '';
  useEffect(() => { if (key) prepareAhead(host, product!, choices); else stopAhead(host); }, [host, key]); // eslint-disable-line react-hooks/exhaustive-deps
}
/**
 * Highlights saved for review keep the marks they were prepared with, so a new choice prepares
 * their automatic marks again; marks the reviewer added stay. A source that cannot be read keeps
 * what it had.
 */
async function prepareAgain(product: AuthoritiesProduct, sources: Choice[], host: AuthoritiesHost,
  report: (done: number) => void) {
  const entries: Array<Entry | undefined> = [], failed: string[] = [];
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(3, sources.length) }, async () => {
    for (let index = next++; index < sources.length; index = next++) {
      const source = sources[index];
      try {
        if (!host.readSource || !host.prepareAnnotations) throw new Error('Automatic marking is unavailable.');
        const file = await host.readSource(product, source.bindingRole);
        const { annotations } = await host.prepareAnnotations(product, source.authorityId, source.bindingRole, file);
        const kept = savedSet(product, source)!.marks.filter(mark => mark.origin === 'manual');
        entries[index] = { authorityId: source.authorityId, bindingRole: source.bindingRole,
          annotations: { ...annotations, marks: [...annotations.marks, ...kept] } };
      } catch { failed.push(source.title); }
      report(++done);
    }
  }));
  return { entries: entries.filter((entry): entry is Entry => !!entry), failed };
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
  useHighlightsAhead(host, product, ocr.tracked);
  if (product.state.outputMode === 'table') return null;
  const preparing = remarking.stage === 'preparing';
  const choose = (passageMarking: Marking) => {
    setRemarking({ stage: 'saving', marking: passageMarking });
    onAction({ type: 'set-settings', settings: { passageMarking } });
  };
  // The marking chosen at import is shown here too, closed under its name, and can be changed at any time.
  return <><StepSection title="Highlights" className="mt-3"
    // Preparing or failing reports in the subtitle's own line, so nothing moves and no room is held for it.
    subtitle={preparing ? `Preparing highlights: ${remarking.done} of ${remarking.total} PDFs.` : remarking.stage === 'failed' ? remarking.message
      : (choices.length ? 'Review and adjust passage marks in your source PDFs.' : 'No source PDFs to mark yet.')}
    actions={<Button type="button" variant="outline" className="h-9 border-gray-400"
      disabled={busy || preparing || !host.readSource || !choices.length} onClick={() => setOpen(true)}><Highlighter /> Edit in PDF</Button>}>
    <div className="p-4">
      <OptionCards legend="Passage marking" value={product.state.settings.passageMarking}
        options={passageOptions(product.state.settings.profileId)} columns collapsed disabled={busy || preparing}
        onChange={choose} />
    </div>
  </StepSection>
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

/** Mark content independent of object key order, to tell whether stored highlights match. */
const marksKey = (marks: readonly PdfAnnotation[]) => JSON.stringify(marks.map(mark => [mark.id, mark.kind,
  mark.origin, mark.label, mark.excerpt, mark.rgb, mark.opacity,
  mark.fragments.map(fragment => [fragment.pageNumber, fragment.rects])]));

function AuthoritiesHighlightEditor({ product, choices: initialChoices, host, ocr, onClose, onSaved }: {
  product: AuthoritiesProduct; choices: Choice[]; host: AuthoritiesHost; ocr: SourceOcrPanel;
  onClose(): void; onSaved(product: AuthoritiesProduct): void;
}) {
  // A review edits one known revision; a concurrent write must not be silently overwritten.
  const [base] = useState(product);
  const savedDraft = useRef(product);
  const [choices] = useState(initialChoices);
  const [role, setRole] = useState(choices[0].bindingRole);
  const [documents, setDocuments] = useState<Record<string,OpenPdf>>({});
  const [pdfs, setPdfs] = useState<Record<string, { bytes: Uint8Array }>>({});
  const [tool, setTool] = useState<AnnotationTool>('select');
  const [highlightSelection, setHighlightSelection] = useState(0);
  const [selectedId, setSelectedId] = useState<string|null>(null);
  const [focus, setFocus] = useState<{ id: string; request: number }>();
  // Numbered across sources: a viewer skips a request number it has already scrolled to, so one
  // that started again at 1 for each source dropped the first card click after a single click before.
  const focusRequests = useRef(0);
  const [saving, setSaving, latestSaving] = useMachine(toValue<boolean>, false);
  const [error, setError] = useState(''), [textError, setTextError] = useState('');
  const cardRefs = useRef(new Map<string,HTMLLIElement>());
  const source = choices.find(choice => choice.bindingRole === role)!;
  const recognition = ocr.tracked[role];
  const neighbour = (step: number) => choices[(choices.indexOf(source)+step+choices.length)%choices.length];
  const go = (step: number) => setRole(neighbour(step).bindingRole);
  // The sources either side are opened and drawn out of sight, so moving to one shows it at once.
  // Otherwise the panel shows the source on screen until the next one's PDF is drawn, so a switch
  // replaces the PDF and its marks, status and recognition in the same frame, in the task that
  // draws the page.
  const [drawn, setDrawn] = useState<ReadonlySet<string>>(new Set());
  const [last, setLast] = useState(role);
  const shown = drawn.has(role) || error || !pdfs[last] ? role : last, shownRecognition = ocr.tracked[shown];
  if (shown === role && last !== role) setLast(role);
  const near = [...new Set([role, neighbour(1).bindingRole, neighbour(-1).bindingRole])];
  const kept = [...new Set([shown, ...near])], wanted = shown === role ? near : [role];
  const loading = !pdfs[role] && !error;
  const current = documents[shown], marks = current?.history[current.position] ?? [];
  const marksOf = (key: string) => { const document = documents[key]; return document?.history[document.position] ?? []; };
  // A source's printed page numbers were read when it was attached: they show with its first page.
  const pageLabelsOf = (key: string) => Object.values(base.state.authorities).flatMap(authority =>
    authority.source.kind === 'attached' ? authority.source.sources : []).find(source => source.bindingRole === key)?.pageLabels;
  // The count is the shown source's own, and only once its marks are known.
  const count = current && current.review !== 'preparing' ? marks.length : undefined;
  const visibleError = error || current?.warning || textError;
  const dirty = Object.values(documents).some(document => document.saved !== document.history[document.position]);
  // Edits wait while the next source opens; the controls keep their look meanwhile.
  const disabled = loading || !current;
  const changeDocument = (update: (document: OpenPdf) => OpenPdf) => setDocuments(values => {
    const document = values[role]; return document ? { ...values, [role]: update(document) } : values;
  });
  const edit = (update: (marks: PdfAnnotation[]) => PdfAnnotation[]) => {
    if (disabled) return;
    changeDocument(document => {
      const next = update(document.history[document.position]);
      const history = [...document.history.slice(0,document.position+1),next];
      // Shared immutable annotations keep undo inexpensive; do not clone entire PDFs or mark sets.
      return { ...document, history, position: history.length-1, review: 'edited' };
    });
  };
  const undo = () => { if (!disabled) changeDocument(document => ({...document,position:Math.max(0,document.position-1)})); };
  const redo = () => { if (!disabled) changeDocument(document => ({...document,position:Math.min(document.history.length-1,document.position+1)})); };
  const remove = (id: string) => { edit(marks => marks.filter(mark => mark.id !== id)); if (selectedId===id) setSelectedId(null); };
  const close = () => { if (!saving && !dirty) onClose(); };

  // Opening another source starts clean; mark histories survive source switches independently.
  const [openFor, setOpenFor] = useState({ role, source, base, host });
  if (openFor.role !== role || openFor.source !== source || openFor.base !== base || openFor.host !== host) {
    setOpenFor({ role, source, base, host });
    setSelectedId(null); setFocus(undefined); setError(''); setTextError('');
  }
  const readDocument = useEffectEvent((key: string) => documents[key]);
  const preparableNow = useEffectEvent((choice: Choice) => preparable(base, choice, ocr.tracked));
  const currentRole = useEffectEvent(() => role);
  useEffect(() => {
    const saved = base.state.authorities[source.authorityId].annotations?.[role];
    // The sources after this one are prepared next, in the order the editor moves through them.
    const at = choices.indexOf(source);
    if (!saved && base.state.settings.passageMarking !== 'none')
      prepareAhead(host, base, [...choices.slice(at + 1), ...choices.slice(0, at)].filter(preparableNow), true);
  }, [role, source, base, host, choices]);
  /** Reads, checks and opens one source's PDF and its marks. */
  const open = useEffectEvent(async (choice: Choice, signal: AbortSignal) => {
    const key = choice.bindingRole, saved = base.state.authorities[choice.authorityId].annotations?.[key];
    const automatic = !saved && base.state.settings.passageMarking !== 'none';
    // Its marks are prepared now, while its bytes are read.
    const marks = automatic && host.prepareAnnotations && host.readSource ? preparedMarks(host, base, choice) : undefined;
    if (marks instanceof Promise) marks.catch(() => { /* Reported once its PDF is open. */ });
    if (!host.readSource) throw new Error('This source cannot be opened.');
    const blob = await host.readSource(base, key, signal);
    // The host reads the PDF the draft names (its version or its file, checked against the draft's hash).
    const bytes = new Uint8Array(await blob.arrayBuffer()), hash = choice.sourceSha256; signal.throwIfAborted();
    setPdfs(values => ({ ...values, [key]: { bytes } }));
    const loaded = readDocument(key);
    if (loaded && loaded.review !== 'preparing') return;
    if (saved && saved.sourceSha256 !== hash)
      throw new Error('Saved highlights belong to a different PDF. Relink the original PDF before editing them.');
    const set = saved ?? emptyAnnotationSet(hash);
    // Decide against the current state, not a ref checked before React applies this update.
    const place = ({ set, warning }: Prepared, review: OpenPdf['review']) => setDocuments(values =>
      values[key] && values[key].review !== 'preparing' ? values : {...values,
        [key]:{set,history:[set.marks],position:0,warning,saved:set.marks,review}});
    // Marks prepared ahead open with their PDF, in the same step.
    const ready = !automatic ? { set, warning: '' } : marks instanceof Promise ? undefined : marks;
    if (ready) return place(ready, 'ready');
    place({ set, warning: '' }, 'preparing');
    let prepared: Prepared;
    try {
      if (!marks) throw new Error('Automatic marking is unavailable.');
      prepared = await marks;
    } catch (cause) {
      signal.throwIfAborted(); prepared = { set: emptyAnnotationSet(hash), warning: errorMessage(cause) };
    }
    signal.throwIfAborted();
    place(prepared, 'ready');
  });
  // The source on screen opens first and its neighbours once it is drawn; a source moved away from
  // is closed after the switch, not in it.
  const opening = useRef(new Map<string, AbortController>());
  const wantedKey = JSON.stringify(wanted), keptKey = JSON.stringify(kept);
  useEffect(() => {
    for (const choice of choices) {
      const key = choice.bindingRole;
      if (!wanted.includes(key) || opening.current.has(key)) continue;
      const abort = new AbortController(); opening.current.set(key, abort);
      void open(choice, abort.signal).catch(cause => {
        if (abort.signal.aborted) return;
        opening.current.delete(key);
        if (key === currentRole()) setError(errorMessage(cause));
      });
    }
    const timer = setTimeout(() => {
      const closed = [...opening.current.keys()].filter(key => !kept.includes(key));
      if (!closed.length) return;
      for (const key of closed) { opening.current.get(key)!.abort(); opening.current.delete(key); }
      const drop = <T,>(values: Record<string, T>) => Object.fromEntries(Object.entries(values).filter(([key]) => !closed.includes(key)));
      setPdfs(drop); setDrawn(values => new Set([...values].filter(key => !closed.includes(key))));
    });
    return () => clearTimeout(timer);
  }, [wantedKey, keptKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { for (const abort of opening.current.values()) abort.abort(); }, []);
  const loadRecognizedText = useCallback(async (page: number, signal: AbortSignal) => {
    try {
      const text = await host.readSourceText?.(base, role, signal, [page]);
      return text?.pages.find(item => item.number === page);
    } catch (cause) {
      if (!signal.aborted) setTextError(errorMessage(cause));
      return undefined;
    }
  }, [role, recognition?.state, recognition?.recognized, base, host]); // eslint-disable-line react-hooks/exhaustive-deps
  // New recognized text replaces a failed attempt to read it.
  const textKey = `${role}\n${recognition?.state}\n${recognition?.recognized}`;
  const [textFor, setTextFor] = useState(textKey);
  if (textFor !== textKey) { setTextFor(textKey); setTextError(''); }
  useEffect(() => { if(selectedId) cardRefs.current.get(selectedId)?.scrollIntoView({block:'nearest'}); },[selectedId]);
  useEffect(() => {
    if(!dirty) return;
    const guard=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue='';};
    window.addEventListener('beforeunload',guard); return ()=>window.removeEventListener('beforeunload',guard);
  },[dirty]);
  useEffect(() => { if (dirty && !saving && !loading && !error) void save(); }, [documents, saving, loading, error]);

  async function save() {
    if(latestSaving.current || loading) return;
    const entries:Entry[]=choices.flatMap(choice=>{
      const document=documents[choice.bindingRole];
      const unchanged = document && document.saved === document.history[document.position];
      return document && !unchanged ? [{authorityId:choice.authorityId,bindingRole:choice.bindingRole,
        annotations:{...document.set,marks:document.history[document.position]}}] : [];
    });
    if(!entries.length) return;
    setSaving(true);setError('');
    const before = Object.fromEntries(entries.map(entry => [entry.bindingRole,
      savedDraft.current.state.authorities[entry.authorityId]?.annotations?.[entry.bindingRole]?.marks ?? []]));
    // The saved draft now holds these entries' marks.
    const saved = (next: AuthoritiesProduct) => {
      savedDraft.current = next;
      setDocuments(values => {
        const updated = {...values};
        for (const entry of entries) updated[entry.bindingRole] = { ...values[entry.bindingRole], saved:entry.annotations.marks };
        return updated;
      });
      onSaved(next);
    };
    // One write owns one immutable snapshot; acknowledging it cannot acknowledge later edits.
    try {
      try {
        const next=await host.act(base.id,savedDraft.current.revision,{type:'set-annotations',entries});
        saved(next);
      } catch(cause) {
        // The write may have committed with its response lost, or an unrelated edit may have
        // moved the draft on; either way every retry would repeat the same revision conflict.
        // Continue from the stored revision only while these sources hold what this editor
        // last saved or just submitted: another reviewer's highlights are never overwritten.
        try {
          const stored = await host.drafts.get<AuthoritiesProduct['state']>(base.id);
          const held = (entry: Entry) => marksKey(stored.state.authorities[entry.authorityId]
            ?.annotations?.[entry.bindingRole]?.marks ?? []);
          if (entries.every(entry => held(entry) === marksKey(entry.annotations.marks))) {
            setError(''); saved(stored as AuthoritiesProduct);
          } else if (entries.every(entry => held(entry) === marksKey(before[entry.bindingRole]))) {
            savedDraft.current = stored as AuthoritiesProduct;
            saved(await host.act(base.id, stored.revision, {type:'set-annotations',entries}));
          } else setError(errorMessage(cause));
        } catch(retryCause) { setError(errorMessage(retryCause)); }
      }
    } finally { setSaving(false); }
  }
  return <>
    <Modal open onClose={close} ariaLabel="Highlights" size="2xl"
      className="h-[calc(100dvh-2rem)] max-w-[96rem]" bodyClassName="p-2">
      <div className="flex min-h-0 flex-1 flex-col" onKeyDown={event=>{
        const input=event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable=true]');
        const arrow=event.key==='ArrowLeft'?-1:event.key==='ArrowRight'?1:0;
        if(input || arrow && (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) || (arrow ? saving||choices.length<2 : disabled)) return;
        if(arrow) {event.preventDefault();go(arrow);}
        else if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='z') {
          event.preventDefault();event.stopPropagation();if(event.shiftKey)redo();else undo();
        } else if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='y') {event.preventDefault();redo();}
        else if((event.key==='Delete'||event.key==='Backspace')&&selectedId) {event.preventDefault();remove(selectedId);}
        else if(event.key==='Escape'&&selectedId) {event.preventDefault();event.stopPropagation();setSelectedId(null);}
      }}>
        <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(16rem,1fr)_minmax(8rem,.45fr)] md:grid-cols-[minmax(0,1fr)_19rem] md:grid-rows-1">
          <div className="relative flex min-h-0 min-w-0 overflow-hidden rounded-lg border border-gray-300 bg-gray-100 md:mr-3">
            {/* In the sources' order whichever is shown: moving a PDF's node restyles its every text run. */}
            {choices.map(choice => choice.bindingRole).filter(key => kept.includes(key) && pdfs[key]).map(key => { const pdf = pdfs[key], on = key === role;
              const draw = () => setDrawn(values => values.has(key) ? values : new Set(values).add(key));
              // Stacked rather than hidden: hiding a PDF, or making it inert, restyles every text run on its pages.
              return <div key={key} className={cn('absolute inset-0 flex', key === shown && 'z-10')}>
                <PdfView doc={null} bytes={pdf.bytes} rounded={false} ariaLabel="Authority PDF editor" hidden={key !== shown}
                  pageLabels={pageLabelsOf(key)} loadRecognizedText={on && host.readSourceText ? loadRecognizedText : undefined}
                  onRendered={() => { if (on) flushSync(draw); else draw(); }} onUnavailable={draw}
                  annotationEditor={{marks:marksOf(key),tool,selectedId:on ? selectedId : null,focus:on ? focus : undefined,
                    // The source left on screen while the next one draws takes no edits; one out of sight
                    // keeps its state, so showing it changes nothing on its pages.
                    highlightSelection,disabled: disabled || key === shown && !on,
                    onSelect:setSelectedId,onCreate:(fragments,text)=>{
                      // Highlights merge as a reader's highlighter does: a selection overlapping or touching highlights
                      // joins them into one, which widens a highlight from either end; words all highlighted already
                      // add nothing and select their highlight.
                      type Fragments=typeof fragments;
                      const touch=([a0,b0,a1,b1]:Fragments[number]['rects'][number],[c0,d0,c1,d1]:Fragments[number]['rects'][number])=>{
                        const gap=Math.min(b1-b0,d1-d0)/2;return a0<=c1+gap&&c0<=a1+gap&&b0<=d1&&d0<=b1;};
                      const meets=(left:Fragments,right:Fragments)=>left.some(l=>right.some(r=>l.pageNumber===r.pageNumber&&
                        l.rects.some(a=>r.rects.some(b=>touch(a,b)))));
                      const inside=(outer:Fragments,inner:Fragments)=>inner.every(({pageNumber,rects})=>rects.every(([x0,y0,x1,y1])=>
                        outer.some(f=>f.pageNumber===pageNumber&&f.rects.some(([a0,b0,a1,b1])=>
                          x0>=a0-1e-4&&x1<=a1+1e-4&&y0>=b0-1e-4&&y1<=b1+1e-4))));
                      const joined=marksOf(key).filter(mark=>mark.kind==='highlight'&&meets(mark.fragments,fragments));
                      const holder=joined.find(mark=>inside(mark.fragments,fragments));
                      if(holder){setSelectedId(holder.id);return;}
                      // Each line keeps one rect: the widest reach of the highlights joined on it.
                      const pages=new Map<number,Fragments[number]['rects']>();
                      for(const part of [...joined.flatMap(mark=>mark.fragments),...fragments])
                        for(const rect of part.rects){const lines=pages.get(part.pageNumber)??[];pages.set(part.pageNumber,lines);
                          const line=lines.find(([,y0,,y1])=>(rect[1]+rect[3])/2>=y0&&(rect[1]+rect[3])/2<=y1);
                          if(line){line[0]=Math.min(line[0],rect[0]);line[2]=Math.max(line[2],rect[2]);}else lines.push([...rect]);}
                      const merged=[...pages].sort(([a],[b])=>a-b).map(([pageNumber,rects])=>({pageNumber,
                        rects:rects.sort((a,b)=>a[1]-b[1]||a[0]-b[0])}));
                      // The words joined, in reading order, each overlap written once.
                      const excerpt=[...joined.map(mark=>({at:mark.fragments,text:mark.excerpt??''})),{at:fragments,text}]
                        .sort((a,b)=>a.at[0].pageNumber-b.at[0].pageNumber||a.at[0].rects[0][1]-b.at[0].rects[0][1]||a.at[0].rects[0][0]-b.at[0].rects[0][0])
                        .reduce((all,{text:next})=>{if(all.includes(next))return all;
                          for(let n=Math.min(all.length,next.length);n>0;n--)if(all.endsWith(next.slice(0,n)))return all+next.slice(n);
                          return all?`${all} ${next}`:next;},'');
                      const gone=new Set(joined.map(mark=>mark.id)),id=joined[0]?.id??crypto.randomUUID();
                      edit(marks => [...marks.filter(mark=>!gone.has(mark.id)),{...joined[0],id,kind:'highlight',origin:'manual',
                        label:joined[0]?.label??'Custom highlight',excerpt:excerpt.slice(0,2_000),rgb:joined[0]?.rgb??[1,.92,.6],opacity:joined[0]?.opacity??.45,
                        fragments:merged}]);setSelectedId(id);
                    }}} /></div>; })}
            {!pdfs[shown] && <div className="grid min-h-48 flex-1 place-items-center bg-gray-100 text-sm text-gray-600" role="status">{!loading && 'PDF unavailable'}</div>}
          </div>
          <aside aria-label="Highlights" aria-busy={shown !== role} className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-gray-300">
            <div className="flex items-center justify-between gap-2 px-3 pt-2">
              <h2 className="text-sm font-semibold">Highlights <span className="font-normal text-gray-500">{count ?? ''}</span></h2>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Close highlights" disabled={saving||dirty} onClick={close}><X /></Button>
            </div>
        <div className="flex shrink-0 flex-col gap-3 p-3">
          <div className="flex min-w-0 items-center gap-1">
            <Button type="button" variant="outline" size="icon-sm" className="shrink-0 border-gray-400" disabled={saving||choices.length<2} onClick={()=>go(-1)} title={`Previous: ${neighbour(-1).title}`} aria-label={`Previous authority: ${neighbour(-1).title}`}><ChevronLeft /></Button>
            {/* The height of the arrows beside it, its chevron in room of its own so no title runs under it. */}
            <span className="relative min-w-0 flex-1">
              <select aria-label="Authority PDF" value={role} disabled={saving} onChange={event=>setRole(event.target.value)}
                className="h-8 w-full min-w-0 appearance-none truncate rounded-md border border-gray-400 bg-white pl-2 pr-7 text-sm">
                {choices.map(choice=><option key={choice.bindingRole} value={choice.bindingRole}>{choice.title}</option>)}</select>
              <ChevronDown aria-hidden className="pointer-events-none absolute right-2 top-2 size-4 text-gray-700" /></span>
            <Button type="button" variant="outline" size="icon-sm" className="shrink-0 border-gray-400" disabled={saving||choices.length<2} onClick={()=>go(1)} title={`Next: ${neighbour(1).title}`} aria-label={`Next authority: ${neighbour(1).title}`}><ChevronRight /></Button>
          </div>
          {/* Three equal cells, so the tools never wrap onto a second row. */}
          <div role="group" aria-label="Highlight tool" className="grid grid-cols-3 gap-1">
            {([{value:'select',label:'Select',short:'Select',Icon:MousePointer2},{value:'highlight',label:'Highlight text',short:'Highlight',Icon:Highlighter},
              {value:'draw',label:'Draw highlight',short:'Draw',Icon:Pencil}] as const).map(({value,label,short,Icon})=><Button key={value} type="button"
                variant={tool===value?'default':'ghost'} aria-pressed={tool===value} aria-label={label} title={label} disabled={!current} onPointerDown={event=>{if(value==='highlight')event.preventDefault();}}
                onClick={()=>{setTool(value);if(value==='highlight')setHighlightSelection(n=>n+1);}} className="h-8 min-w-0 gap-1 px-1.5 text-xs"><Icon /><span className="truncate">{short}</span></Button>)}
          </div>
          <div className="flex items-center gap-1">
            <Button type="button" variant="outline" size="icon-sm" className="border-gray-400" aria-label="Delete selected highlight" disabled={disabled||!selectedId} onClick={()=>selectedId&&remove(selectedId)}><Trash2 /></Button>
            <Button type="button" variant="outline" size="icon-sm" className="border-gray-400" aria-label="Undo" disabled={!current?.position} onClick={undo}><Undo2 /></Button>
            <Button type="button" variant="outline" size="icon-sm" className="border-gray-400" aria-label="Redo" disabled={!current||current.position>=current.history.length-1} onClick={redo}><Redo2 /></Button>
          </div>
        </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
            <ul className="space-y-1">{inReadingOrder(marks).map(mark=><li key={mark.id}
              ref={node=>{if(node)cardRefs.current.set(mark.id,node);else cardRefs.current.delete(mark.id);}}
              className={cn('flex rounded-md border',mark.id===selectedId?'border-accent-700 bg-accent-50':'border-gray-200 bg-white hover:border-gray-400')}>
              <button type="button" aria-pressed={mark.id===selectedId} className="min-w-0 flex-1 px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent-600" onClick={()=>{setSelectedId(mark.id);setFocus({id:mark.id,request:++focusRequests.current});}}>
                <span className="flex items-baseline justify-between gap-2 text-sm font-medium text-gray-950">{mark.label}<span className="shrink-0 text-xs font-normal text-gray-500">p {mark.fragments.map(f=>f.pageNumber).join(", ")}</span></span>
                {mark.excerpt && <span className="mt-0.5 line-clamp-2 text-xs leading-5 text-gray-600">{mark.excerpt}</span>}
              </button>
              <Button type="button" variant="ghost" size="icon-sm" className="m-1 shrink-0" aria-label={`Delete ${mark.label}`} onClick={()=>remove(mark.id)}><Trash2 /></Button>
            </li>)}</ul>
            {current?.review === 'preparing' ? <p role="status" className="px-1 py-4 text-sm text-gray-500">Preparing highlights</p>
              : !visibleError && !marks.length && current && <p className="px-1 py-4 text-sm text-gray-500">No highlights. Select text or draw on the PDF to add one.</p>}
            </div>
            {/* What belongs to one source sits under its marks, so it comes and goes without moving them. */}
            {shownRecognition && <div className="shrink-0 border-t border-gray-200 px-3 py-2">
              <SourceOcrProgress status={shownRecognition} ocr={ocr} /></div>}
            {(visibleError || saving) && <p role={visibleError?'alert':'status'} className="shrink-0 border-t border-gray-200 px-3 py-2 text-sm text-gray-600">
              {visibleError || 'Saving…'}
              {error && dirty && <Button disabled={saving} onClick={()=>void save()}>Retry</Button>}
            </p>}
          </aside>
        </div>
      </div>
    </Modal>
  </>;
}
