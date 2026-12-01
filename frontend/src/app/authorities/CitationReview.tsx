import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronLeft, ChevronRight, ChevronUp, Plus, TextQuote, X } from 'lucide-react';
import { Button } from '@/app/components/ui/button';
import { DocxCanvas } from '@/app/components/shared/views/DocxCanvas';
import { PdfCanvas } from '@/app/components/shared/views/PdfCanvas';
import type { WorkProductFocus } from '@/app/lib/workProducts';
import { errorMessage } from '@/app/lib/utils';
import { authorityCitationLine, authorityCitationText, authorityItalic, authorityName } from './workspaceHelpers';
import type { AuthoritiesHost } from './host';
import type { AuthoritiesAction, AuthoritiesProduct, AuthorityOccurrence, AuthorityIdentity } from './types';
import type { Finding } from './QuotationFinding';
import { caretAt, citationMarksChanged, citationSelection, clearCitationMarks, locateCitationUnits, markCitations, marksOf, paintCitations,
  selectedUnit, unitText, wholeUnit, type CitationPaint, type CitationSelection, type LocatedUnit, type PaintMode,
  type UnitText } from './citationDocument';
import './citationReview.css';

const CitationText = ({ text, italic }: { text: string; italic?: number | readonly [number, number] }) => {
  const [start, end] = typeof italic === 'number' ? [0, italic] : italic ?? [0, 0];
  return end <= start ? <>{text}</> : <>{text.slice(0, start)}<i>{text.slice(start, end)}</i>{text.slice(end)}</>;
};

type Pin = AuthorityOccurrence['pinpoints'][number] & { start: number; end: number };
export function placedPins(item: AuthorityOccurrence): Pin[] {
  return item.pinpoints.flatMap(pin => {
    if (pin.start !== undefined && pin.end !== undefined) return [pin as Pin];
    const span = item.pinpointSpan, at = span ? item.pinpoints.length === 1 ? 0 : span.text.indexOf(pin.text) : -1;
    return span && at >= 0 ? [{ ...pin, start: span.start + at, end: item.pinpoints.length === 1 ? span.end
      : span.start + at + pin.text.length }] : [];
  });
}
export const pinpointEdit = (pins: Pin[]): PinpointEdit =>
  pins.map(({ start, end, kind }) => ({ start, end, ...(kind && { kind: kind as PinpointEdit[number]['kind'] }) }));
const edit = pinpointEdit;

type Unit = AuthoritiesProduct['state']['units'][number];
const BRIEF_SCROLLER = '.docx-view-scroll,.beaver-pdf-scroll';
const SCROLLERS = `${BRIEF_SCROLLER},.citation-fallback>div`;
const scrollerOf = (root: ParentNode | null) => root?.querySelector<HTMLElement>(BRIEF_SCROLLER) ?? null;
/** Each footnote's number as the document prints it. A note with the author's own mark (a "*") shows
 * that mark and takes no number. */
export function noteLabels(units: Unit[]) {
  const labels = new Map<string, string>();
  for (const unit of units) if (unit.kind === 'footnote') labels.set(unit.id, unit.noteNumber === undefined
    ? unit.noteMark ?? /^\s*([*†‡§¶]+)\s/u.exec(unit.text)?.[1] ?? '*' : String(unit.noteNumber));
  return labels;
}
/** The citations read before `until`, in the order the brief is read: each paragraph's citations
 * and footnotes as they come in its text, then any note no paragraph calls. */
function readingOrder(units: Unit[], occurrences: AuthoritiesProduct['state']['occurrences'], until: string) {
  const notes = new Map(units.filter(unit => unit.kind === 'footnote').map(unit => [unit.footnoteId, unit]));
  const read: AuthorityOccurrence[] = [], called = new Set<Unit>();
  const rows = (unit: Unit) => unit.occurrenceIds.map(id => occurrences[id]).filter(Boolean);
  for (const unit of units) if (unit.kind !== 'footnote') {
    const events = [...rows(unit).map(row => [row.start, row] as const), ...unit.footnoteRefs.flatMap(([id, at]) => {
      const note = notes.get(id); return note ? [[at, note] as const] : [];
    })].sort((a, b) => a[0] - b[0]);
    for (const [, item] of events) {
      if ('occurrenceIds' in item) { called.add(item); read.push(...rows(item)); } else read.push(item);
    }
  }
  for (const note of notes.values()) if (!called.has(note)) read.push(...rows(note));
  const at = read.findIndex(row => row.id === until);
  return at < 0 ? [] : read.slice(0, at);
}
/** A unit's citations as marked in the document: an edit marks again only the citations it changed. */
const marking = (unit: Unit, occurrences: AuthoritiesProduct['state']['occurrences']) => unit.occurrenceIds.map(id => {
  const item = occurrences[id];
  return item ? `${id}:${item.start}:${item.end}` : '';
}).join('|');
/** The citations whose marks differ between two markings of a unit, by id. */
function remarked(before: string, after: string) {
  const was = new Set(before.split('|')), now = new Set(after.split('|'));
  return [...was.symmetricDifference(now)].filter(Boolean).map(entry => entry.split(':').slice(0, -2).join(':'));
}

/** An outline row: the citation as it reads in the article, with a quotation finding marked in its
 * padding. The review marks the selected row itself, so choosing another re-renders no row, and a
 * saved draft re-renders only the rows whose text it changed. */
const Row = memo(function Row({ row, finding, italic }: { row: AuthorityOccurrence; finding: boolean;
  /** The style of cause or title in the citation as the brief writes it, set in italics. */
  italic?: readonly [number, number] }) {
  return <button type="button" role="option" data-id={row.id} aria-selected="false" tabIndex={-1} title={row.text}>
    <span><CitationText text={row.text} italic={italic} /></span>{finding && <i className="citation-finding" role="img" aria-label="Quotation to review" />}</button>;
}, (a, b) => a.finding === b.finding && a.row.id === b.row.id && a.row.text === b.row.text &&
  a.italic?.[0] === b.italic?.[0] && a.italic?.[1] === b.italic?.[1]);
/** Where a citation's style of cause or title runs in the text the brief gives it: from where its span
 *  begins to where its core citation starts, as the shared formatter reads its lead. Cases and statutes only. */
function italicSpan(row: AuthorityOccurrence, kind?: string): readonly [number, number] | undefined {
  if (kind !== 'case' && kind !== 'legislation' || row.authoritySpan.start >= row.coreSpan.start) return undefined;
  const start = Math.max(0, row.authoritySpan.start - row.start);
  const lead = row.text.slice(start, row.coreSpan.start - row.start).replace(/[\s,]+$/u, '');
  return lead ? [start, start + lead.length] : undefined;
}

/** The citations in reading order, and the text marked "Not a citation", which stays listed so a
 * wrong call can be taken back. It renders again only when the draft or its review changes. */
const Outline = memo(function Outline({ units, byId, authorities, dismissedOccurrences, occurrences, findings, labels, busy, onRestore }: {
  units: AuthoritiesProduct['state']['units'];
  byId: AuthoritiesProduct['state']['occurrences'];
  authorities: AuthoritiesProduct['state']['authorities'];
  dismissedOccurrences: AuthoritiesProduct['state']['dismissedOccurrences'];
  occurrences: AuthorityOccurrence[]; findings: Set<string>; labels: ReadonlyMap<string, string>; busy: boolean; onRestore(id: string): void;
}) {
  const kinds = new Map(units.map(unit => [unit.id, unit.kind]));
  const body = occurrences.filter(row => kinds.get(row.unitId) === 'body');
  const notes = units.filter(unit => unit.kind === 'footnote' && unit.occurrenceIds.some(id => byId[id]));
  const dismissed = Object.values(dismissedOccurrences ?? {});
  const row = (item: AuthorityOccurrence) => <Row key={item.id} row={item}
    finding={findings.has(item.id)} italic={italicSpan(item, authorities[item.authorityId ?? '']?.kind)} />;
  // Each paragraph's citations, in reading order, as one group.
  const paragraphs: AuthorityOccurrence[][] = [];
  for (const item of body) {
    const last = paragraphs.at(-1);
    if (last?.[0].unitId === item.unitId) last.push(item); else paragraphs.push([item]);
  }
  return <>
    {!!body.length && <div role="group" aria-labelledby="citation-body-heading">
      <h3 id="citation-body-heading">In-text</h3>{paragraphs.map((rows) =>
        <div key={rows[0].unitId} className="citation-group" role="group" aria-label="Paragraph"><div>{rows.map(row)}</div></div>)}</div>}
    {!!notes.length && <div role="group" aria-labelledby="citation-notes-heading">
      <h3 id="citation-notes-heading">Footnotes</h3>{notes.map(note => {
        const label = labels.get(note.id);
        return <div key={note.id} className="citation-note citation-group" role="group" aria-label={`Footnote ${label}`}>
          <span className="citation-note-number" aria-hidden="true">{label}</span>
          <div>{note.occurrenceIds.map(id => byId[id]).filter(Boolean).map(row)}</div>
        </div>;
      })}</div>}
    {dismissed.length > 0 && <details className="citation-dismissed">
      <summary>Not citations ({dismissed.length})</summary>
      {dismissed.map(({ occurrence }) => <div key={occurrence.id}>
        <s title={occurrence.text}>{occurrence.citation || occurrence.text}</s>
        <Button type="button" variant="ghost" className="h-8 shrink-0 px-2" disabled={busy}
          onClick={() => onRestore(occurrence.id)}>Restore</Button>
      </div>)}
    </details>}
  </>;
});

type PinpointEdit = Extract<AuthoritiesAction, { type: 'set-pinpoints' }>['pinpoints'];
/** Each locator kind by its symbol and name. Clicking a pinpoint's symbol steps through the first three. */
const KINDS: Record<string, [symbol: string, name: string]> = { paragraph: ['¶', 'Paragraph'], page: ['p.', 'Page'],
  section: ['s', 'Section'], subsection: ['ss', 'Subsection'], rule: ['r', 'Rule'], article: ['art', 'Article'],
  schedule: ['sch', 'Schedule'], footnote: ['n', 'Footnote'], clause: ['cl', 'Clause'] };
const CYCLE = ['paragraph', 'page', 'section'];
const PINPOINTS = 3;

/** "+ Pinpoint", which adds the selected text, then one chip per yellow pinpoint, in the order the
 * text writes them: its kind's symbol, which steps to the next kind, its value as written, and a
 * remove. The button comes first, so chips coming and going never move it; a fourth pinpoint and
 * more show as one count. The chips are drawn anew whenever any pinpoint changes, so none ever
 * slides along the row. */
function PinpointChips({ occurrence, unitText, adding, hint, onSet, onAdd }: {
  occurrence?: AuthorityOccurrence; unitText: string; adding: boolean; hint: string; onSet(pinpoints: PinpointEdit): void; onAdd(): void;
}) {
  const pins = occurrence ? placedPins(occurrence) : [], shown = pins.length > PINPOINTS ? pins.slice(0, PINPOINTS - 1) : pins;
  const label = (pin: Pin) => `${KINDS[pin.kind]?.[0] ?? pin.kind} ${unitText.slice(pin.start, pin.end).replace(/\s+/gu, ' ')}`;
  const full = pins.length >= PINPOINTS, list = useRef<HTMLUListElement>(null);
  const drawn = `${occurrence?.id}:${pins.map(({ start, end, kind }) => `${start}-${end}-${kind}`).join()}`;
  // A kind stepped from the keyboard keeps the focus on that chip's symbol.
  const refocus = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (refocus.current === null) return;
    list.current?.children[refocus.current]?.querySelector('button')?.focus(); refocus.current = null;
  });
  return <div role="group" aria-label="Pinpoints" className="citation-pins">
    <button type="button" className="citation-add-pin" disabled={!adding || full} aria-keyshortcuts="P"
      title={full ? 'A citation takes up to three pinpoints' : hint}
      aria-label="+ Pinpoint" onClick={onAdd}><Plus aria-hidden="true" /><span>Pinpoint</span></button>
    <ul ref={list} className="citation-chips">
      {shown.map((pin, i) => {
        // A pinpoint just added waits for the save to read its kind, its value already shown.
        const [symbol, name] = KINDS[pin.kind] ?? [pin.kind, pin.kind || 'Pinpoint'], written = unitText.slice(pin.start, pin.end).replace(/\s+/gu, ' ');
        const next = CYCLE[(CYCLE.indexOf(pin.kind) + 1) % CYCLE.length], nextName = KINDS[next][1].toLowerCase();
        return <li key={`${drawn}:${i}`} className="citation-chip" title={`${name} ${written}`}>
          <button type="button" aria-label={`${name} ${written}: make it a ${nextName}`} title={`${name}; click for ${nextName}`}
            disabled={!pin.kind} onClick={event => {
              if (event.currentTarget === document.activeElement) refocus.current = i;
              onSet(edit(pins.map((other, j) => j === i ? { ...other, kind: next } : other)));
            }}>{symbol}</button>
          <span>{written}</span>
          <button type="button" aria-label={`Remove pinpoint ${symbol ? `${symbol} ` : ''}${written}`} title="Remove this pinpoint"
            onClick={() => onSet(edit(pins.filter((_, j) => j !== i)))}><X aria-hidden="true" /></button>
        </li>;
      })}
      {pins.length > PINPOINTS && <li className="citation-chip" data-more title={pins.slice(PINPOINTS - 1).map(label).join(', ')}>
        <span>+{pins.length - PINPOINTS + 1} more</span></li>}
    </ul>
  </div>;
}

const SECTIONS = ['In-text', 'Footnotes'] as const;
type AuthorityOption = { authorityId: string; section: typeof SECTIONS[number]; note?: string; label: string; description: string;
  /** The label is a style of cause or title, set in italics. */
  italic: boolean };
/** The authority a short form refers to, chosen from a searchable list that opens upward over the
 * document: the authorities cited in full before it, laid out as the citation list is (those cited
 * in-text, then each footnote's under its number), and None. */
function AuthorityPicker({ options, current, currentLabel, currentItalic = 0, busy, onPick }: {
  options: AuthorityOption[]; current?: AuthorityIdentity; currentLabel?: string;
  /** How much of the current label is its style of cause or title. */
  currentItalic?: number; busy: boolean; onPick(authorityId: string | null): void;
}) {
  const [open, setOpen] = useState(false), [query, setQuery] = useState('');
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Each opening starts unfiltered.
    if (!open) { setQuery(''); return; }
    root.current?.querySelector('[role=option][aria-selected=true]')?.scrollIntoView?.({ block: 'center' });
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    addEventListener('pointerdown', outside, true);
    return () => removeEventListener('pointerdown', outside, true);
  }, [open]);
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const shown = options.filter(option => words.every(word => `${option.label} ${option.description}`.toLowerCase().includes(word)));
  const pick = (authorityId: string | null) => { setOpen(false); trigger.current?.focus(); onPick(authorityId); };
  return <div ref={root} className="citation-authority" onKeyDown={event => {
    if (!open) return;
    // Keys inside the list stay in the list: arrows move between choices and Escape closes it.
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); trigger.current?.focus(); }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = [...root.current!.querySelectorAll<HTMLElement>('[role=option],input')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[Math.min(items.length - 1, Math.max(0, at + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  }}>
    <button ref={trigger} type="button" className="citation-authority-trigger" disabled={busy} aria-haspopup="listbox"
      aria-expanded={open} aria-labelledby="citation-refers citation-authority-name"
      title={currentLabel} onClick={() => setOpen(value => !value)}>
      <span id="citation-authority-name" data-empty={current ? undefined : ''}>{currentLabel
        ? <CitationText text={currentLabel} italic={currentItalic} /> : 'No authority'}</span>
      <ChevronUp aria-hidden="true" />
    </button>
    {open && <div className="citation-authority-menu">
      <div role="listbox" aria-label="Authorities">
        {SECTIONS.map(section => {
          const items = shown.filter(option => option.section === section);
          const choice = (option: AuthorityOption) => <button key={option.authorityId} type="button" role="option"
            aria-selected={option.authorityId === current?.id} onClick={() => pick(option.authorityId)}>
            <span>{option.italic ? <i>{option.label}</i> : option.label}</span>{option.description !== option.label && <small>{option.description}</small>}</button>;
          return !!items.length && <div key={section} role="group" aria-label={section}>
            <h4 aria-hidden="true">{section}</h4>
            {section === 'Footnotes' ? [...new Set(items.map(option => option.note))].map(note =>
              <div key={note} role="group" aria-label={`Footnote ${note}`} className="citation-note">
                <span className="citation-note-number" aria-hidden="true">{note}</span>
                <div>{items.filter(option => option.note === note).map(choice)}</div>
              </div>) : items.map(choice)}
          </div>;
        })}
        {!shown.length && <p>No authority matches</p>}
        <button type="button" role="option" aria-selected={!current} className="citation-authority-none"
          onClick={() => pick(null)}>None</button>
      </div>
      <input autoFocus aria-label="Search authorities" placeholder="Search authorities" value={query}
        onChange={event => setQuery(event.target.value)} />
    </div>}
  </div>;
}

type ReviewKeyActions = {
  busy: boolean; hasSelected: boolean; flushNudge: () => void; onHistory: (back: boolean) => boolean;
  readSelection: () => (CitationSelection & { unitId: string }) | null;
  intentOf: (span: (CitationSelection & { unitId: string }) | null) => 'active' | 'other' | 'new' | null;
  pinTarget: (span?: (CitationSelection & { unitId: string }) | null) => (CitationSelection & { unitId: string }) | null;
  nudgeEdge: (side: 'start' | 'end', direction: 1 | -1) => void;
  step: (delta: number, focus?: boolean) => void;
  setActiveRange: (span: { start: number; end: number }) => void;
  addCitation: (span: CitationSelection & { unitId: string }) => void;
  addPinpoint: (span: CitationSelection & { unitId: string }) => void;
  remove: () => void;
};

function runHistoryShortcut(event: React.KeyboardEvent, actions: ReviewKeyActions): boolean {
  if (!(event.ctrlKey || event.metaKey)) return false;
  if (!event.altKey && /^[zy]$/iu.test(event.key) && !actions.busy) {
    actions.flushNudge();
    if (actions.onHistory(event.key.toLowerCase() === 'z' && !event.shiftKey)) event.preventDefault();
  }
  return true;
}

function handleReviewKeyDown(event: React.KeyboardEvent, actions: ReviewKeyActions) {
  const element = event.target as Element, key = event.key;
  if (element.closest('input,textarea,select,[role=dialog]') || runHistoryShortcut(event, actions)) return;
  if (element.closest('.docx-view-container,.citation-fallback') && (key.length === 1 || ['Backspace', 'Delete', 'Enter'].includes(key)))
    event.preventDefault();
  const now = actions.readSelection(), meaning = actions.intentOf(now);
  if (event.shiftKey && (key === 'ArrowLeft' || key === 'ArrowRight') && !now) {
    event.preventDefault();
    if (!actions.busy) actions.nudgeEdge(event.altKey ? 'start' : 'end', key === 'ArrowRight' ? 1 : -1);
    return;
  }
  if (event.altKey || (event.shiftKey && (key.startsWith('Arrow') || key === 'Enter')) || (actions.busy && !key.startsWith('Arrow'))) return;
  if (runReviewShortcut(key, element, now, meaning, actions)) event.preventDefault();
}

function runReviewShortcut(key: string, element: Element, now: (CitationSelection & { unitId: string }) | null,
  meaning: 'active' | 'other' | 'new' | null, actions: ReviewKeyActions): boolean {
  const listed = element.getAttribute('role') === 'option';
  if (key === 'ArrowUp' || key === 'ArrowDown') { actions.step(key === 'ArrowDown' ? 1 : -1, listed); return true; }
  if (listed && (key === 'Home' || key === 'End')) { actions.step(key === 'Home' ? -Infinity : Infinity, true); return true; }
  if (key === 'Enter' && meaning === 'active' && now && actions.hasSelected && !element.closest('button')) {
    actions.setActiveRange(now); return true;
  }
  if ((key === 'Enter' && !element.closest('button') || key === 'n' || key === 'N') && meaning === 'new' && now) {
    actions.addCitation(now); return true;
  }
  if ((key === 'p' || key === 'P') && actions.pinTarget(now)) { actions.addPinpoint(now!); return true; }
  if (key === 'Delete') { actions.remove(); return true; }
  return false;
}

function reviewQuoteIssueLabel(finding?: Finding) {
  if (!finding) return { label: 'No quote issue', title: 'No quote issue' };
  if (finding.kind === 'wrong_pinpoint') return { label: 'Pinpoint may be wrong', title: 'Pinpoint may be wrong: open it' };
  if (finding.kind === 'different_case') return { label: 'Citation names a different case', title: 'Citation names a different case: open it' };
  return { label: 'Quote differs from source', title: 'Quote differs from source: open it' };
}

function ReviewFindingsBanner({ check, discrepancies, onReview }: {
  check: 'running' | 'done' | 'unavailable' | 'failed';
  discrepancies: Finding[]; onReview: (id: string) => void;
}) {
  return <div className="citation-findings" role="status">
    {check === 'running' ? <span>Checking quotations and citations…</span> : discrepancies.length
      ? <><span>{discrepancies.length} to review</span>
        <button type="button" onClick={event => { event.stopPropagation(); onReview(discrepancies[0].id); }}>Review</button></>
      : <span>{check === 'failed' ? 'Quotations not checked: the sources could not be looked up'
        : check === 'unavailable' ? 'No citation to review'
        : 'No quotation or citation to review'}</span>}
  </div>;
}

function ReviewBottomPanel({ index, total, busy, selected, intent, unitText, reference, options, linked,
  productState, review, finding, canAddPinpoint, pinHint, onStep, onAddCitation, onRemove, onLink, onReview, onSetPinpoints, onAddPinpoint }: {
  index: number; total: number; busy: boolean; selected?: AuthorityOccurrence;
  intent: 'active' | 'other' | 'new' | null; unitText: string; reference: boolean;
  options: AuthorityOption[]; linked?: AuthorityIdentity; productState: AuthoritiesProduct['state'];
  review: boolean; finding?: Finding; canAddPinpoint: boolean; pinHint: string;
  onStep: (delta: number) => void; onAddCitation: () => void; onRemove: () => void;
  onLink: (authorityId: string | null) => void; onReview: (id: string) => void;
  onSetPinpoints: (pinpoints: ReturnType<typeof edit>) => void; onAddPinpoint: () => void;
}) {
  const quoteLabel = reviewQuoteIssueLabel(finding);
  const currentLabel = linked ? authorityCitationText(productState, linked)
    : reference && !options.length ? 'No earlier citation' : reference ? 'None' : undefined;
  return <div className="citation-panel">
    <div role="group" aria-label="Citations" className="citation-nav">
      <Button variant="ghost" size="icon-sm" aria-label="Previous citation" title="Previous citation (↑)"
        aria-keyshortcuts="ArrowUp" disabled={index < 1} onClick={() => onStep(-1)}><ChevronLeft /></Button>
      <Button variant="ghost" size="icon-sm" aria-label="Next citation" title="Next citation (↓)" aria-keyshortcuts="ArrowDown"
        disabled={index >= total - 1} onClick={() => onStep(1)}><ChevronRight /></Button>
      <span>{total ? index + 1 : 0} of {total}</span>
    </div>
    <div role="group" aria-label="Edit citation" className="citation-edit">
      <button type="button" disabled={busy || intent !== 'new'} onClick={onAddCitation} aria-keyshortcuts="N"
        title={intent === 'other' ? 'The selection overlaps another citation' : 'Add the selected text as a citation (N)'}>Add citation</button>
      <button type="button" disabled={busy || !selected} onClick={onRemove} aria-keyshortcuts="Delete"
        title="Not a citation (Delete). Ctrl+Z puts it back">Remove</button>
    </div>
    <span id="citation-refers" className="citation-label" data-row="1">{reference ? 'Refers to' : 'Source'}</span>
    <AuthorityPicker options={options} current={linked} currentItalic={linked ? authorityItalic(productState, linked) : 0}
      currentLabel={currentLabel} busy={busy || !reference || !options.length && !linked} onPick={onLink} />
    {(review || finding) && <button type="button" className="citation-quote" disabled={!finding}
      aria-label={quoteLabel.label} title={quoteLabel.title}
      onClick={() => finding && onReview(finding.id)}><TextQuote aria-hidden="true" /></button>}
    <span className="citation-label" data-row="2" aria-hidden="true">Pinpoints</span>
    <PinpointChips occurrence={selected} unitText={unitText} adding={canAddPinpoint} hint={pinHint}
      onSet={onSetPinpoints} onAdd={onAddPinpoint} />
  </div>;
}

function buildReferenceOptions(units: AuthoritiesProduct['state']['units'], occurrences: AuthoritiesProduct['state']['occurrences'],
  selected: AuthorityOccurrence | undefined, authorityById: Map<string, AuthorityIdentity>,
  unitById: Map<string, AuthoritiesProduct['state']['units'][number]>, labels: ReturnType<typeof noteLabels>,
  state: AuthoritiesProduct['state']): AuthorityOption[] {
  if (!selected || selected.kind !== 'reference') return [];
  return [...new Map(readingOrder(units, occurrences, selected.id).flatMap(row => {
    const authority = row.kind !== 'reference' && authorityById.get(row.authorityId ?? ''), place = unitById.get(row.unitId);
    if (!authority || !place) return [];
    const note = place.kind === 'footnote' ? labels.get(place.id) : undefined;
    return [[`${note}\0${authority.id}`, { authorityId: authority.id, section: note ? 'Footnotes' : 'In-text', note,
      label: authorityName(authority), description: authorityCitationLine(state, authority),
      italic: authorityItalic(state, authority) > 0 && !!(authority.displayName || authority.name) } as AuthorityOption]] as const;
  })).values()];
}

function ReviewFallback({ unit, error, sourceReady, located, ready, fallbackRef }: {
  unit?: AuthoritiesProduct['state']['units'][number]; error: string; sourceReady: boolean;
  located: boolean; ready: number; fallbackRef: React.RefObject<HTMLDivElement | null>;
}) {
  if (!unit || !(error || (sourceReady && !located && ready > 0))) return null;
  return <div className="citation-fallback" data-full={error ? '' : undefined}>
    <p>{error || 'This passage could not be located in the document.'}</p>
    <div ref={fallbackRef} contentEditable suppressContentEditableWarning role="textbox" aria-readonly="true"
      aria-multiline="true" aria-label={`${unit.kind === 'footnote' ? 'Footnote' : 'In-text citation'} context`}
      spellCheck={false}>{unit.text}</div>
  </div>;
}

type DocumentPaneActions = {
  restoreScroll: () => void; decorate: (root: HTMLElement, page?: number) => void;
  onError: (message: string) => void; onReady: () => void;
  onHover: (event: ReactPointerEvent) => void; onGrab: (event: ReactPointerEvent) => boolean;
  onClearHot: () => void; onFocusReview: () => void; onRememberSelection: () => void;
  onReadOnly: (event: React.SyntheticEvent) => void; onChoose: (id: string) => void;
};

const ReviewDocumentPane = memo(function ReviewDocumentPane({ documentRef, fallbackRef, source, pdf, error, located, ready, busy, unit, drawPage, actions }: {
  documentRef: React.RefObject<HTMLDivElement | null>; fallbackRef: React.RefObject<HTMLDivElement | null>;
  source?: { buffer: ArrayBuffer; pdf: Uint8Array }; pdf: boolean; error: string; located: boolean;
  ready: number; busy: boolean; unit?: AuthoritiesProduct['state']['units'][number];
  drawPage: React.MutableRefObject<((page: number) => Promise<boolean>) | null>;
  actions: DocumentPaneActions;
}) {
  const documentView = !source ? (!error && <p className="citation-source-status" role="status">Opening document…</p>)
    : pdf ? <PdfCanvas bytes={source.pdf} rounded={false} ariaLabel="Source document" drawPage={drawPage}
        initialView={unit?.pageNumbers[0] ? { pageNumber: unit.pageNumbers[0] } : undefined}
        onUnavailable={() => actions.onError('The document preview could not be opened.')}
        onTextReady={(page, element) => actions.decorate(element.querySelector<HTMLElement>('.pdf-text-layer') ?? element, page)} />
    : <DocxCanvas bytes={source.buffer} maxZoom={1.25} onReady={() => { actions.restoreScroll(); actions.onReady(); }}
        onUnavailable={() => actions.onError('The document preview could not be opened.')} />;
  return <div ref={documentRef} className="citation-document"
    onPointerMove={actions.onHover} onPointerDown={event => { if (!actions.onGrab(event)) actions.onFocusReview(); }}
    onPointerLeave={actions.onClearHot} onMouseUp={actions.onRememberSelection} onKeyUp={actions.onRememberSelection}
    onBeforeInput={actions.onReadOnly} onPaste={actions.onReadOnly} onDrop={actions.onReadOnly}
    onClick={event => {
      if (!window.getSelection()?.isCollapsed || busy) return;
      const mark = (event.target as Element).closest<HTMLElement>('[data-citation-id]');
      if (mark?.dataset.citationId) { event.preventDefault(); actions.onChoose(mark.dataset.citationId); }
    }}>
    {documentView}
    <ReviewFallback unit={unit} error={error} sourceReady={!!source} located={located} ready={ready} fallbackRef={fallbackRef} />
  </div>;
}, (a, b) => a.source === b.source && a.pdf === b.pdf && a.error === b.error && a.located === b.located &&
  a.ready === b.ready && a.busy === b.busy && a.actions === b.actions &&
  ((!a.error && (a.located || !a.ready)) || a.unit === b.unit));

/** While unseen it is not drawn again: what changed meanwhile is marked when it is shown. */
export const CitationReview = memo(Review, (before, after) => !!before.hidden && !!after.hidden);
function selectionIntent(span: (CitationSelection & { unitId: string }) | null,
  unitById: Map<string, AuthoritiesProduct['state']['units'][number]>,
  occurrences: AuthoritiesProduct['state']['occurrences'], selected?: AuthorityOccurrence) {
  if (!span) return null;
  const touched = (unitById.get(span.unitId)?.occurrenceIds ?? []).filter(id => {
    const item = occurrences[id];
    return item && item.start < span.end && span.start < item.end;
  });
  return selected && touched.includes(selected.id) ? 'active' : touched.length ? 'other' : 'new';
}

function pinpointIssue(span: (CitationSelection & { unitId: string }) | null | undefined,
  selected: AuthorityOccurrence | undefined, pins: ReturnType<typeof placedPins>) {
  if (!selected) return 'Choose a citation to add its pinpoints';
  if (!span || span.end <= span.start) return 'Select the pinpoint in the text, then add it (P)';
  if (span.unitId !== selected.unitId) return 'Select the pinpoint in this citation’s paragraph or footnote';
  if (span.start < selected.authoritySpan.end && selected.authoritySpan.start < span.end)
    return 'Select the pinpoint without the authority';
  if (pins.some(pin => pin.start < span.end && span.start < pin.end)) return 'This text is already a pinpoint';
  return pins.length >= PINPOINTS ? 'A citation takes up to three pinpoints' : null;
}

function remarkDocumentLocations(units: AuthoritiesProduct['state']['units'],
  occurrences: AuthoritiesProduct['state']['occurrences'], locations: LocatedUnit[], marked: Map<string, string>) {
  const current = new Map(units.map(unit => [unit.id, unit]));
  const changed = new Map(units.flatMap(unit => {
    const before = marked.get(unit.id), after = marking(unit, occurrences);
    return before === undefined || before === after ? [] : [[unit.id, new Set(remarked(before, after))] as const];
  }));
  const touched = new Set(locations.filter(item => changed.has(item.unit.id)).map(item => item.root));
  const nextLocations = locations.filter(item => item.root.isConnected).map(item => {
    const now = current.get(item.unit.id) ?? item.unit;
    if (changed.has(now.id)) clearCitationMarks(item.root, now.id, changed.get(now.id));
    return touched.has(item.root) ? { ...item, unit: now } : Object.assign(item, { unit: now });
  });
  if (!changed.size) return { locations: nextLocations, changed: false };
  const ids = new Set([...changed.values()].flatMap(set => [...set]));
  markCitations(nextLocations.filter(item => changed.has(item.unit.id)),
    Object.fromEntries(Object.entries(occurrences).filter(([id]) => ids.has(id))));
  touched.forEach(citationMarksChanged);
  for (const id of changed.keys()) marked.set(id, marking(current.get(id)!, occurrences));
  return { locations: nextLocations, changed: true };
}

function useReviewSelectionState(product: AuthoritiesProduct, sourceVersion: number,
  occurrences: AuthorityOccurrence[], authorities: AuthorityIdentity[], discrepancies: Finding[],
  selected?: AuthorityOccurrence) {
  const { units } = product.state, imported = product.state.import;
  const pdf = imported.kind === 'document' && imported.fileType === 'pdf';
  const src = product.state.bindings.source;
  const bindingKey = !src ? '' : src.kind === 'local-file'
    ? `local:${src.handleId}:${src.lastSeen.sha256 ?? ''}:${src.lastSeen.modified}:${src.lastSeen.size}:${src.lastSeen.name}`
    : src.kind === 'document'
      ? `doc:${src.documentId}:${src.version === 'latest' ? 'latest' : `${src.version.versionId}:${src.version.sha256}`}`
      : `out:${src.workProductId}:${src.role}`;
  const sourceKey = `${product.id}\0${sourceVersion}\0${bindingKey}`;
  const derived = useMemo(() => {
    const unitById = new Map(units.map(unit => [unit.id, unit]));
    const authorityById = new Map(authorities.map(authority => [authority.id, authority]));
    const navigation = [...occurrences.filter(row => unitById.get(row.unitId)?.kind === 'body'), ...units.flatMap(item =>
      item.kind === 'footnote' ? item.occurrenceIds.map(id => product.state.occurrences[id]).filter(Boolean) : [])];
    const occurrenceIndex = new Map(navigation.map((row, i) => [row.id, i]));
    return {
      unitById, authorityById, navigation, occurrenceIndex,
      textKey: units.map(unit => `${unit.id}:${unit.text.length}`).join(),
      labels: noteLabels(units),
    };
  }, [units, product.state.occurrences, occurrences, authorities]);
  const unit = selected && derived.unitById.get(selected.unitId);
  const index = derived.occurrenceIndex.get(selected?.id ?? '') ?? 0;
  const pins = selected ? placedPins(selected) : [];
  const pinKey = selected && pins.map(({ start, end }) => `${start}:${end}`).join(',');
  const reference = selected?.kind === 'reference';
  const referenceKind = selected?.reference?.kind ?? selected?.referenceKind ?? (reference ? 'short' : undefined);
  const linked = derived.authorityById.get(selected?.reference?.targetAuthorityId ?? selected?.authorityId ?? '');
  const finding = selected && discrepancies.find(item => item.occurrenceId === selected.id);
  return {
    units, imported, pdf, sourceKey, ...derived, unit, index,
    pins, pinKey, reference, referenceKind, linked, finding,
  };
}

function Review({ product, host, sourceVersion, occurrences, selected, authorities, discrepancies, check = 'done',
  busy, hidden = false, reveal = 0, review = true, onSelect, onAction, onHistory, onReview, onFocusChange }: {
  product: AuthoritiesProduct; host: AuthoritiesHost; sourceVersion: number;
  occurrences: AuthorityOccurrence[]; selected?: AuthorityOccurrence; authorities: AuthorityIdentity[];
  discrepancies: Finding[]; busy: boolean;
  /** Whether the quotation and citation check is running, done, or could not run: no footnote case has an
   *  A2AJ source to check its quotation against, or the sources could not be looked up. */
  check?: 'running' | 'done' | 'unavailable' | 'failed';
  /** Kept drawn, unseen, while another step shows: it reports no focus and paints nothing. */
  hidden?: boolean;
  /** Counts the times the selected citation is to be brought into view from outside (a finding opened). */
  reveal?: number;
  /** Whether the quotation and citation check shows: its line atop the list and its button in the bar (AuthoritiesApp.review). */
  review?: boolean; onSelect(id: string): void;
  onAction(action: AuthoritiesAction, done?: (next: AuthoritiesProduct) => void): void;
  /** Takes the last review edit back (`true`) or makes it again; false when there is none. */
  onHistory(back: boolean): boolean;
  onReview(id: string): void; onFocusChange?(focus?: WorkProductFocus): void;
}) {
  const reviewRef = useRef<HTMLDivElement>(null), listRef = useRef<HTMLDivElement>(null);
  const documentRef = useRef<HTMLDivElement>(null), fallbackRef = useRef<HTMLDivElement>(null);
  const locations = useRef<LocatedUnit[]>([]), texts = useRef(new WeakMap<LocatedUnit, UnitText>());
  // Each page's text layer as searched for citations (a page scrolled far away loses its layer, and
  // is searched again when drawn again), and each marked unit's citations.
  const decorated = useRef(new Map<number, HTMLElement>()), marked = useRef(new Map<string, string>());
  // The frame a paint is waiting for, and the widest paint asked of it.
  const preview = useRef<CitationPaint>({}), painting = useRef<{ frame: number; mode: PaintMode } | null>(null);
  const hot = useRef<string | undefined>(undefined);
  const nudge = useRef<{ id: string; from: number; to: number; commit(): void; timer: ReturnType<typeof setTimeout> }>(undefined);
  // Document events and frames read the latest props here.
  const live = useRef({ product, selected, onAction, onSelect, hidden });
  useLayoutEffect(() => { live.current = { product, selected, onAction, onSelect, hidden }; });
  const [restore] = useState(() => (id: string) => live.current.onAction({ type: 'restore-occurrence', occurrenceId: id },
    () => live.current.onSelect(id)));
  const [source, setSource] = useState<{ buffer: ArrayBuffer; pdf: Uint8Array }>();
  // The draft whose brief is shown, so a new version of it is told from another draft's brief.
  const shownFor = useRef('');
  const [error, setError] = useState(''), [ready, setReady] = useState(0);
  // The selected text, in whichever unit it lies.
  const [selection, setSelection] = useState<CitationSelection & { unitId: string } | null>(null);
  // False once the passage's pages have been searched without finding it.
  const [located, setLocated] = useState(true);
  // Only outline and navigation choices move the view; a click in the document never does.
  const scrollPending = useRef(true);
  // Draws a PDF page and its text before the view goes to it (set by the PDF view once it opens).
  const drawPage = useRef<((page: number) => Promise<boolean>) | null>(null);
  const {
    units, imported, pdf, sourceKey, unitById, authorityById, navigation, textKey, labels,
    unit, index, pins, pinKey, reference, referenceKind, linked, finding,
  } = useReviewSelectionState(product, sourceVersion, occurrences, authorities, discrepancies, selected);
  // Choosing the selected citation again from the list brings it back into view.
  const choose = (id: string, scroll: boolean) => {
    if (id !== selected?.id) { scrollPending.current = scroll; onSelect(id); }
    else if (scroll) { scrollPending.current = true; activate(); }
  };
  const cachedUnitText = (location: Parameters<typeof unitText>[0]) =>
    texts.current.get(location) ?? texts.current.set(location, unitText(location)).get(location)!;
  // The active unit as rendered: its place in the document, or the extracted text shown instead.
  const unitInfo = (target = unit, last = false) => {
    const fallback = fallbackRef.current;
    const location = fallback && target ? wholeUnit(target, fallback)
      : target && locations.current[last ? 'findLast' : 'find'](item => item.unit.id === target.id && item.root.isConnected);
    return location ? { location, text: cachedUnitText(location) } : null;
  };
  // The document's selection, read again by every command: a key pressed straight after selecting
  // arrives before the `selectionchange` that refreshes `selection`.
  const liveRange = () => window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : null;
  const readSelection = () => {
    const range = liveRange(), fallback = !!(range && !range.collapsed && fallbackRef.current?.contains(range.startContainer));
    const location = !range || range.collapsed ? null : fallback ? unitInfo()?.location : selectedUnit(locations.current, range);
    const span = location && citationSelection(location, cachedUnitText(location), range);
    return location && span && span.end > span.start ? { unitId: location.unit.id, ...span } : null;
  };
  const rememberSelection = () => setSelection(readSelection());
  /** Where the active citation's pinpoints are written in the rendered document. */
  const pinRanges = () => {
    const { selected, product } = live.current, own = selected && product.state.units.find(item => item.id === selected.unitId);
    const info = selected ? unitInfo(own || undefined, true) : null;
    return selected && info ? placedPins(selected).flatMap(pin => info.text.range(info.text.index(pin.start), info.text.index(pin.end)) ?? []) : [];
  };
  const paint = (next: PaintMode) => {
    if (painting.current) cancelAnimationFrame(painting.current.frame);
    painting.current = null;
    if (live.current.hidden) return;
    documentRef.current?.querySelectorAll<HTMLElement>(SCROLLERS).forEach(scroller =>
      paintCitations(scroller, { active: live.current.selected?.id, ...preview.current, pins: pinRanges }, next));
  };
  const repaint = (next: PaintMode) => {
    const rank = { scroll: 0, active: 1, layout: 2 }, waiting = painting.current;
    if (!waiting) painting.current = { mode: next, frame: requestAnimationFrame(() => paint(painting.current?.mode ?? 'scroll')) };
    else if (rank[next] > rank[waiting.mode]) waiting.mode = next;
  };
  const flushNudge = () => { clearTimeout(nudge.current?.timer); nudge.current?.commit(); };
  /** Marks the selected citation active and brings it into view when a navigation asked for that.
   * A PDF page not yet rendered is drawn where it is first, so the view never shows it blank; its
   * text layer then marks and places the citation, or the view goes to the page if it holds no mark. */
  const activate = () => {
    const { selected, product } = live.current, root = documentRef.current;
    if (!root || !selected) return;
    root.querySelectorAll('.citation-mark[data-active]').forEach(mark => mark.removeAttribute('data-active'));
    const marks = marksOf(root, selected.id);
    marks.forEach(mark => { mark.dataset.active = ''; });
    const pages = product.state.units.find(unit => unit.id === selected.unitId)?.pageNumbers ?? [];
    const found = locations.current.some(location => location.unit.id === selected.unitId && location.root.isConnected);
    setLocated(found || product.state.import.kind === 'document' && product.state.import.fileType === 'pdf' &&
      !pages.every(page => decorated.current.get(page)?.isConnected));
    const scroller = scrollerOf(root);
    if (!scrollPending.current || !scroller) return;
    // The part of the brief on screen: the page itself may be scrolled to show the finding card below it.
    const box = scroller.getBoundingClientRect(), top = Math.max(box.top, 0), bottom = Math.min(box.bottom, window.innerHeight);
    const view = { top, bottom, height: Math.max(0, bottom - top) };
    // The document's own marks place the view; the passage shown below it when it is not found never does.
    const placed = marks.find(mark => !mark.closest('.citation-fallback'));
    if (placed) {
      scrollPending.current = false;
      const mark = placed.getBoundingClientRect();
      if (mark.top < view.top + 36 || mark.bottom > view.bottom - 36) scroller.scrollTop += mark.top - view.top - view.height / 3;
      return;
    }
    const pageOf = () => pages[0] && scroller.querySelector(`.page[data-page-number="${pages[0]}"]`)?.getBoundingClientRect();
    const page = pageOf();
    if (!page || page.bottom >= view.top && page.top <= view.bottom) return;
    const toPage = () => {
      const now = pageOf(), shown = scroller.getBoundingClientRect();
      if (now && (now.bottom < shown.top || now.top > shown.bottom) && scrollPending.current &&
        live.current.selected?.id === selected.id) scroller.scrollTop += now.top - shown.top;
    };
    if (drawPage.current) void drawPage.current(pages[0]).then(toPage, toPage);
    else toPage();
  };
  const decorate = (root: HTMLElement, page?: number) => {
    const { product } = live.current;
    clearCitationMarks(root);
    const found = locateCitationUnits(root, product.state.units, page);
    // A page's text layer is rebuilt on zoom and resize; the layer it replaced leaves with it.
    locations.current = page ? [...locations.current.filter(item => item.root !== root && item.root.isConnected), ...found] : found;
    if (page) decorated.current.set(page, root);
    markCitations(found, product.state.occurrences); citationMarksChanged(root);
    for (const { unit } of found) marked.current.set(unit.id, marking(unit, product.state.occurrences));
    activate(); repaint('scroll');
    if (page) setReady(value => value || 1);
  };

  // A new version of the same brief (a correction saved to it) opens where the reader was: the old
  // version stays shown until the new one is read, and the view keeps its place.
  const keptScroll = useRef<{ draft: string; top: number } | null>(null);
  useEffect(() => {
    let live = true;
    const scroller = scrollerOf(documentRef.current);
    const same = shownFor.current === product.id && !!scroller;
    keptScroll.current = same ? { draft: product.id, top: scroller.scrollTop } : null;
    if (!same) setSource(undefined);
    setError(''); setLocated(true);
    if (!same) setReady(0);
    void (async () => {
      if (!host.readSource || imported.kind !== 'document') throw new Error('The source document is unavailable.');
      const blob = await host.readSource(product, imported.bindingRole), buffer = await blob.arrayBuffer();
      if (!live) return;
      locations.current = []; decorated.current.clear(); marked.current.clear();
      if (keptScroll.current) scrollPending.current = false;
      shownFor.current = product.id; setSource({ buffer, pdf: new Uint8Array(buffer) });
    })().catch(cause => { if (live) setError(errorMessage(cause)); });
    return () => { live = false; };
  }, [host, sourceKey]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Once the new version is drawn, the view goes back to where it was. */
  const restoreScroll = () => {
    const kept = keptScroll.current, scroller = scrollerOf(documentRef.current);
    if (!kept || !scroller || kept.draft !== live.current.product.id) return;
    keptScroll.current = null; scroller.scrollTop = kept.top;
  };
  // Marked and placed before the frame that shows the document, so it never shows first at its top.
  useLayoutEffect(() => {
    preview.current = {};
    if (imported.kind !== 'document' || !source) return;
    if (imported.fileType === 'docx') {
      const root = documentRef.current?.querySelector<HTMLElement>('.docx-view-container');
      if (root && ready) {
        root.contentEditable = 'true'; root.spellcheck = false;
        root.setAttribute('role', 'textbox'); root.setAttribute('aria-label', 'Source document');
        root.setAttribute('aria-readonly', 'true'); root.setAttribute('aria-multiline', 'true');
        decorate(root);
      }
    } else documentRef.current?.querySelectorAll<HTMLElement>('.pdf-text-layer').forEach(root =>
      decorate(root, Number(root.closest<HTMLElement>('[data-page-number]')?.dataset.pageNumber)));
  }, [imported.kind === 'document' && imported.fileType === 'docx' ? ready : 0, source, textKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // An edit marks again only the citations it changed; its bands are drawn with the frame.
  useLayoutEffect(() => {
    const result = remarkDocumentLocations(units, product.state.occurrences, locations.current, marked.current);
    locations.current = result.locations;
    if (!result.changed) return;
    activate(); repaint('active');
  }, [units, product.state.occurrences]); // eslint-disable-line react-hooks/exhaustive-deps
  // A finding opened on its citation shows it in the brief, as a choice from the list does, once the card below
  // has come into view (the page may scroll for it).
  useEffect(() => {
    if (!reveal) return;
    const frame = requestAnimationFrame(() => { scrollPending.current = true; activate(); });
    return () => cancelAnimationFrame(frame);
  }, [reveal]);
  useLayoutEffect(() => {
    // The selection is kept by its own events: reading it here would lay out the page again.
    flushNudge(); activate(); repaint('active');
  }, [selected?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const root = fallbackRef.current;
    if (!root || !unit || !selected) return;
    clearCitationMarks(root);
    markCitations([{ unit, root, start: 0, end: unit.text.length }], product.state.occurrences);
    citationMarksChanged(root);
    marksOf(root, selected.id).forEach(mark => { mark.dataset.active = ''; });
    repaint('active');
  }, [error, located, ready, source, selected?.id, units, product.state.occurrences]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!busy) preview.current = {}; repaint('active'); }, [busy, pinKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // Bands follow the text through scrolling, zoom and layout changes.
  useEffect(() => {
    const root = documentRef.current, scroll = () => repaint('scroll');
    if (!root) return;
    const observer = window.ResizeObserver && new ResizeObserver(() => repaint('layout'));
    [root, ...root.querySelectorAll('.pdfViewer,.docx-view-container')].forEach(element => observer?.observe(element));
    root.addEventListener('scroll', scroll, true);
    return () => { observer?.disconnect(); root.removeEventListener('scroll', scroll, true); };
  }, [source, ready]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    document.addEventListener('selectionchange', rememberSelection);
    return () => document.removeEventListener('selectionchange', rememberSelection);
  }, [unit]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const own = selection && selected && selection.unitId === selected.unitId ? selection : null;
    onFocusChange?.(selected && !hidden ? { itemId: selected.id, ...(own && { selection: { start: own.start, end: own.end } }) } : undefined);
  }, [selected?.id, selection, onFocusChange, hidden]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { if (painting.current) cancelAnimationFrame(painting.current.frame); flushNudge(); onFocusChange?.(); }, [onFocusChange]);
  // The review fills what its scroll frame shows below it, so nothing under it is cut off.
  const fitted = useRef('');
  useLayoutEffect(() => {
    const review = reviewRef.current;
    // Unseen, it reads nothing; shown again, it is drawn as it was left, with anything that moved meanwhile.
    if (!review || hidden) return;
    let scroller = review.parentElement;
    while (scroller && !/auto|scroll/u.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    const frame = scroller ?? document.documentElement;
    const fit = () => {
      const top = review.getBoundingClientRect().top + frame.scrollTop -
        (scroller ? scroller.getBoundingClientRect().top : 0);
      review.style.setProperty('--citation-review-height', `${Math.max(336, frame.clientHeight - top - 16)}px`);
    };
    // Shown again in a window of the same size, it fits as it did: nothing is read, so the step lays out once.
    const size = `${innerWidth}x${innerHeight}:${!!(selected && unit)}`;
    const refit = () => { fitted.current = `${innerWidth}x${innerHeight}:${!!(live.current.selected)}`; fit(); };
    if (fitted.current !== size) { fitted.current = size; fit(); }
    repaint('layout'); addEventListener('resize', refit);
    return () => removeEventListener('resize', refit);
  }, [!!(selected && unit), hidden]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep focus alive if the last active control vanished or disabled, and mark only the selected outline row.
  const focused = useRef<HTMLElement | null>(null);
  const activeOptionId = selected?.id;
  useLayoutEffect(() => {
    if (hidden) return;
    const control = focused.current;
    if (control && [document.body, control].includes(document.activeElement as HTMLElement) &&
      (!control.isConnected || control.matches(':disabled')))
      reviewRef.current?.focus({ preventScroll: true });
  }, [busy, selected?.id, hidden]);
  const optionEl = (id?: string) => id ? listRef.current?.querySelector<HTMLElement>(`[role=option][data-id="${CSS.escape(id)}"]`) : null;
  useLayoutEffect(() => {
    const list = listRef.current;
    if (hidden || !list) return;
    const prev = list.querySelector<HTMLElement>('[role=option][aria-selected="true"]');
    if (prev && prev.dataset.id !== activeOptionId) { prev.setAttribute('aria-selected', 'false'); prev.tabIndex = -1; }
    const next = optionEl(activeOptionId);
    if (next && next.getAttribute('aria-selected') !== 'true') {
      next.setAttribute('aria-selected', 'true'); next.tabIndex = 0; next.scrollIntoView?.({ block: 'nearest' });
    }
  }, [activeOptionId, occurrences, hidden]);
  const findings = useMemo(() => new Set(discrepancies.map(item => item.occurrenceId)), [discrepancies]);
  // An edit shows at once: the drag or nudge it previewed gives way to the citation as edited.
  const submit = (action: AuthoritiesAction, then?: (next: AuthoritiesProduct) => void) => {
    preview.current = {};
    onAction(action, next => { window.getSelection()?.removeAllRanges(); setSelection(null); then?.(next); });
  };
  const step = (delta: number, focus = false) => {
    const next = Math.min(navigation.length - 1, Math.max(0, delta === Infinity ? navigation.length - 1 : index + delta));
    if (next === index) return;
    choose(navigation[next].id, true);
    if (focus) optionEl(navigation[next].id)?.focus();
  };
  // The reviewer keeps their place: the next citation becomes active where the view already is.
  const remove = () => {
    if (!selected) return;
    const next = navigation[index + 1] ?? navigation[index - 1];
    submit({ type: 'remove-occurrence', occurrenceId: selected.id }, () => { if (next) choose(next.id, false); });
  };
  // What a selection means: a new citation where it touches none, the active citation's own range
  // where it touches that one, and nothing where it touches another.
  const intentOf = (span: typeof selection) => selectionIntent(span, unitById, product.state.occurrences, selected);
  const intent = intentOf(selection);
  /** Why `span` cannot be added as a pinpoint of the active citation, or null when valid. */
  const pinIssue = (span = selection) => pinpointIssue(span, selected, pins);
  const pinTarget = (span = selection) => !pinIssue(span) ? span! : null;
  const pinHint = (span = selection) => pinIssue(span) ?? 'Add the selected text as a pinpoint (P)';
  /** Show the selection immediately; the save reads its kind from the surrounding words. */
  const addPinpoint = (span = selection) => {
    const target = pinTarget(span);
    if (!target || !selected || !unit) return;
    submit({ type: 'set-pinpoints', occurrenceId: selected.id,
      pinpoints: [...edit(pins), { start: target.start, end: target.end }] });
  };
  /** A new citation from the selection; it becomes active where the view already is. */
  const addCitation = (span = selection) => {
    if (intentOf(span) !== 'new' || !span || busy) return;
    const { unitId, start, end } = span, before = new Set(unitById.get(unitId)?.occurrenceIds);
    submit({ type: 'add-occurrence', unitId, start, end }, next => {
      const added = next.state.units.find(item => item.id === unitId)?.occurrenceIds.find(id => !before.has(id));
      if (added) choose(added, false);
    });
  };
  const commitRange = (target: AuthorityOccurrence, text: UnitText, from: number, to: number, draw = repaint) => {
    const start = text.from(from), end = text.to(to);
    if (start !== target.start || end !== target.end) submit({ type: 'set-citation-range', occurrenceId: target.id, start, end });
    else { preview.current = {}; draw('active'); }
  };
  /** Moves one edge of the active citation a word; the range commits once the keys rest. */
  const nudgeEdge = (side: 'start' | 'end', direction: 1 | -1) => {
    const found = unitInfo();
    if (!found || !selected) return;
    const { text } = found, id = selected.id;
    const now = nudge.current?.id === id ? nudge.current : { from: text.index(selected.start), to: text.index(selected.end) };
    const edge = side === 'start' ? text.next(now.from, 'start', direction, 0, now.to - 1)
      : text.next(now.to, 'end', direction, now.from + 1, text.count);
    if (edge == null) return;
    const from = side === 'start' ? edge : now.from, to = side === 'end' ? edge : now.to;
    clearTimeout(nudge.current?.timer);
    const commit = () => { nudge.current = undefined; commitRange(selected, text, from, to); };
    nudge.current = { id, from, to, commit, timer: setTimeout(commit, 600) };
    preview.current = { range: text.range(from, to) }; repaint('active');
  };
  const hover = (event: ReactPointerEvent) => {
    if (event.buttons || documentRef.current?.dataset.dragging) return;
    // Another citation under the pointer is tinted: a click makes it active.
    const over = (event.target as Element).closest<HTMLElement>('[data-citation-id]')?.dataset.citationId;
    if (over === hot.current) return;
    hot.current = over;
    const root = documentRef.current;
    root?.querySelectorAll<HTMLElement>('.citation-band[data-hot]').forEach(band => band.removeAttribute('data-hot'));
    if (over) root?.querySelectorAll<HTMLElement>(`.citation-band[data-id="${CSS.escape(over)}"]`).forEach(band => band.setAttribute('data-hot', ''));
  };
  /** A grip drags a citation edge from word to word. The band follows the pointer every frame;
   * release commits once and Escape cancels. */
  const grab = (event: ReactPointerEvent) => {
    const grip = (event.target as HTMLElement).closest<HTMLElement>('.citation-grip')?.dataset.grip;
    const found = grip && selected && unitInfo(), root = documentRef.current;
    // The overlay holds the pointer while dragging: its few shapes take the drag cursor, not the whole text.
    const holder = (event.target as HTMLElement).closest<HTMLElement>('.citation-overlay');
    if (!grip) return false;
    // A grip never starts a text selection, even while an edit is saving.
    event.preventDefault();
    if (!found || !selected || !root || !holder || busy || event.button !== 0) return true;
    flushNudge();
    const { text } = found, side = grip === 'start' ? 'start' : 'end', pointer = event.pointerId;
    let from = text.index(selected.start), to = text.index(selected.end), point: { x: number; y: number } | undefined, raf = 0;
    const follow = () => {
      raf = 0;
      const caret = point && caretAt(point.x, point.y), k = caret && text.at(caret.node, caret.offset);
      const edge = k == null ? null : side === 'start' ? text.snap(k, 'start', 0, to - 1) : text.snap(k, 'end', from + 1, text.count);
      if (edge == null || edge === (side === 'start' ? from : to)) return;
      if (side === 'start') from = edge; else to = edge;
      preview.current = { range: text.range(from, to) }; paint('active');
    };
    const move = (moved: PointerEvent) => { point = { x: moved.clientX, y: moved.clientY }; if (!raf) raf = requestAnimationFrame(follow); };
    const finish = (commit: boolean) => {
      cancelAnimationFrame(raf); delete root.dataset.dragging;
      root.removeEventListener('pointermove', move); root.removeEventListener('pointerup', up);
      root.removeEventListener('pointercancel', cancel); removeEventListener('keydown', escape, true);
      if (holder.hasPointerCapture(pointer)) holder.releasePointerCapture(pointer);
      holder.style.cursor = '';
      if (commit) commitRange(selected, text, from, to, paint); else { preview.current = {}; paint('active'); }
    };
    const up = () => finish(true), cancel = () => finish(false);
    const escape = (key: KeyboardEvent) => {
      if (key.key === 'Escape') { key.preventDefault(); key.stopPropagation(); finish(false); }
    };
    window.getSelection()?.removeAllRanges(); root.dataset.dragging = '';
    holder.setPointerCapture(pointer); holder.style.cursor = 'ew-resize';
    root.addEventListener('pointermove', move); root.addEventListener('pointerup', up);
    root.addEventListener('pointercancel', cancel); addEventListener('keydown', escape, true);
    return true;
  };
  const keys = (event: React.KeyboardEvent) => handleReviewKeyDown(event, {
    busy, hasSelected: !!selected, flushNudge, onHistory, readSelection, intentOf, pinTarget, nudgeEdge, step,
    setActiveRange: (span) => selected && submit({ type: 'set-citation-range', occurrenceId: selected.id, start: span.start, end: span.end }),
    addCitation, addPinpoint, remove,
  });
  const readOnly = (event: React.SyntheticEvent) => {
    if ((event.target as Element).closest('.docx-view-container,.citation-fallback')) event.preventDefault();
  };
  const options = buildReferenceOptions(units, product.state.occurrences, selected, authorityById, unitById, labels, product.state);
  const link = (authorityId: string | null) => referenceKind && selected && submit({ type: 'set-reference', occurrenceId: selected.id,
    reference: authorityId ? { kind: referenceKind, targetAuthorityId: authorityId } : null });
  const focusReview = () => { if (!reviewRef.current?.contains(document.activeElement)) reviewRef.current?.focus({ preventScroll: true }); };
  const clearHot = () => { hot.current = undefined; documentRef.current?.querySelectorAll('[data-hot]').forEach(band => band.removeAttribute('data-hot')); };
  const docLive = useRef<DocumentPaneActions>(undefined!);
  docLive.current = { restoreScroll, decorate, onError: setError, onReady: () => setReady(value => value + 1),
    onHover: hover, onGrab: grab, onClearHot: clearHot, onFocusReview: focusReview,
    onRememberSelection: rememberSelection, onReadOnly: readOnly, onChoose: (id) => choose(id, false) };
  const docActions = useMemo<DocumentPaneActions>(() => ({
    restoreScroll: () => docLive.current.restoreScroll(), decorate: (root, page) => docLive.current.decorate(root, page),
    onError: (message) => docLive.current.onError(message), onReady: () => docLive.current.onReady(),
    onHover: (event) => docLive.current.onHover(event), onGrab: (event) => docLive.current.onGrab(event),
    onClearHot: () => docLive.current.onClearHot(), onFocusReview: () => docLive.current.onFocusReview(),
    onRememberSelection: () => docLive.current.onRememberSelection(), onReadOnly: (event) => docLive.current.onReadOnly(event),
    onChoose: (id) => docLive.current.onChoose(id),
  }), []);
  return <div ref={reviewRef} className="authorities-review citation-review" tabIndex={-1} onKeyDown={keys}
    onFocus={event => { focused.current = event.target as HTMLElement; }}
    onMouseDown={event => {
      if (!(event.target as Element).closest('.citation-panel button,.citation-dismissed button') ||
        (event.target as Element).closest('.citation-authority')) return;
      event.preventDefault(); focusReview();
    }}>
    <div ref={listRef} className="citation-outline" role="listbox" aria-label="Citations" onClick={event => {
      const id = (event.target as Element).closest<HTMLElement>('[role=option]')?.dataset.id;
      if (id) choose(id, true);
    }}>
      {(review || discrepancies.length > 0) && <ReviewFindingsBanner check={check} discrepancies={discrepancies} onReview={onReview} />}
      {!navigation.length && <p className="citation-none">No citations were found. Select one in the brief and choose Add citation.</p>}
      <Outline units={product.state.units} byId={product.state.occurrences} authorities={product.state.authorities}
        dismissedOccurrences={product.state.dismissedOccurrences} occurrences={occurrences} findings={findings} labels={labels} busy={busy} onRestore={restore} />
    </div>
    <ReviewDocumentPane documentRef={documentRef} fallbackRef={fallbackRef} source={source} pdf={pdf} error={error}
      located={located} ready={ready} busy={busy} unit={unit} drawPage={drawPage} actions={docActions} />
    <ReviewBottomPanel index={index} total={navigation.length} busy={busy} selected={selected} intent={intent}
      unitText={unit?.text ?? ''} reference={reference} options={options} linked={linked} productState={product.state}
      review={review} finding={finding} canAddPinpoint={!!pinTarget()} pinHint={pinHint()}
      onStep={step} onAddCitation={() => addCitation()} onRemove={remove} onLink={link} onReview={onReview}
      onSetPinpoints={pinpoints => selected && submit({ type: 'set-pinpoints', occurrenceId: selected.id, pinpoints })}
      onAddPinpoint={() => addPinpoint()} />
  </div>;
}
