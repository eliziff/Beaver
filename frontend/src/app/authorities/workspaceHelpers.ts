import { canonicalJson } from "../../../../shared/canonical-json.mjs";
import { authorityCitation as citationOf, authorityCitations as citationsOf, authorityProcedure } from "../../../../shared/authorities-order.mjs";
import { attachedAuthoritySources, authoritiesInputPlan, authorityPdfRequired, authoritySourceRequirement,
  bilingualEnactmentRequired } from "../../../../shared/authorities-sources.mjs";
import { PAGE_STORE } from "@/app/lib/pageStore";
import { errorMessage } from "@/app/lib/utils";
import type { Document } from "@/app/lib/api/documents";
import { PASSAGE_OPTIONS } from "./BookFront";
import { SOURCE_OPTIONS, type Remembered } from "./ImportWizard";
import type { AuthoritiesFile, AuthoritiesHost, AuthoritiesLibraryPdfTarget, AuthoritiesSourceIssue } from "./host";
import { AUTHORITY_PROFILE_BY_ID, authoritiesProfile } from "./profiles";
import type { AuthoritiesAction, AuthoritiesBuildSettings, AuthoritiesProduct, AuthoritiesProfileId,
  AuthorityIdentity, AuthorityOccurrence, AuthoritySourceLanguage } from "./types";
import type { Finding } from "./QuotationFinding";

export function authorityName(item: AuthorityIdentity) {
  return item.displayName || item.name || item.mentionedAs || item.citation || "Untitled authority";
}
export function authorityLabel(item: AuthorityIdentity) {
  const name = authorityName(item), citation = item.citation.trim();
  return !citation || name.toLocaleLowerCase().includes(citation.toLocaleLowerCase()) ? name : `${name}, ${citation}`;
}
const citationsCache = new WeakMap<AuthoritiesProduct["state"],
  { cited: ReturnType<typeof citationsOf>; read: WeakMap<AuthorityIdentity, ReturnType<typeof citationOf>> }>();
function authorityCitation(state: AuthoritiesProduct["state"], item: AuthorityIdentity) {
  let held = citationsCache.get(state);
  if (!held) citationsCache.set(state, held = { cited: citationsOf(state), read: new WeakMap() });
  let citation = held.read.get(item);
  if (!citation) held.read.set(item, citation = citationOf(state, item, held.cited));
  return citation;
}
export const authorityCitationText = (state: AuthoritiesProduct["state"], item: AuthorityIdentity) => authorityCitation(state, item).text;
export const authorityItalic = (state: AuthoritiesProduct["state"], item: AuthorityIdentity) => authorityCitation(state, item).italic;
export const authorityNameItalic = (state: AuthoritiesProduct["state"], item: AuthorityIdentity) =>
  authorityItalic(state, item) > 0 && !!(item.displayName || item.name);
export function authorityCitationLine(state: AuthoritiesProduct["state"], item: AuthorityIdentity) {
  const { text, lead, cited } = authorityCitation(state, item);
  return text.slice(lead, cited).replace(/^[\s,]+/u, "") || text.slice(0, cited);
}
const courtRequirements = (state: AuthoritiesProduct["state"]) => authoritiesProfile(state.settings.profileId).requirements;
export const requiresBilingualSources = (state: AuthoritiesProduct["state"], item: AuthorityIdentity) =>
  bilingualEnactmentRequired(item, courtRequirements(state));
export const sourceLanguageLabel = (language: AuthoritySourceLanguage) =>
  language === "en" ? "English" : language === "fr" ? "French" : "English and French";
export const requiresPdf = (state: AuthoritiesProduct["state"], item: AuthorityIdentity) =>
  authorityPdfRequired(state, item, courtRequirements(state));
function missingSource(state: AuthoritiesProduct["state"], item: AuthorityIdentity, prepared = false) {
  const owed = requiresPdf(state, item);
  return !!authoritySourceRequirement(state, item, { completeBookSources: owed,
    bilingualEnactments: owed && !!courtRequirements(state)?.bilingualEnactments }, prepared);
}
export const relinkable = (issue?: AuthoritiesSourceIssue | null): issue is AuthoritiesSourceIssue =>
  issue?.status === "missing" && issue.reason === "permission";

export type WorkspaceTab = "automatic" | "manual" | "drafts";
export type StartPreferences = Remembered;
export type LibraryTarget = { kind: "import" } | { kind: "manual" } |
  { kind: "authority"; authorityId: string } |
  Extract<AuthoritiesLibraryPdfTarget, { kind: "book" }>;
export type PdfChoice = AuthoritiesFile | Document;

export const TABS: ReadonlyArray<{ value: WorkspaceTab; label: string }> = [
  { value: "automatic", label: "Automatic" }, { value: "manual", label: "Manual" },
  { value: "drafts", label: "Drafts" },
];
// Every view, the citation review among them, and the header and steps above it share one
// readable frame, so nothing moves between them and a document page shows at about its own size.
export const FRAME = "mx-auto w-full max-w-[68rem] px-4 sm:px-6 md:mx-auto";
export const SOURCE_LANGUAGE_OPTIONS = [
  { value: "bilingual", label: "English and French", description: "One bilingual official PDF." },
  { value: "en", label: "English", description: "The English official PDF." },
  { value: "fr", label: "French", description: "The French official PDF." },
] as const;

export const STEP_PROGRESS = new Set(["Finding source PDFs", "Checking source PDFs"]);
export const STEPS = [{ value: "citations", label: "Citations" }, { value: "sources", label: "Sources" },
  { value: "highlights", label: "Highlights" }, { value: "build", label: "Build book" }] as const;
export type Step = typeof STEPS[number]["value"];

export const NO_SOURCE_ISSUES: Record<string, AuthoritiesSourceIssue> = {};
/** An app without a book gives its sources no tabs. */
export const NO_TABS: ReadonlyMap<string, string> = new Map();

export const isLibraryDocument = (selected: PdfChoice): selected is Document => "id" in selected;
export const pdfChoiceName = (selected: PdfChoice) => isLibraryDocument(selected)
  ? selected.filename : selected.file.name;
export const isPdfChoice = (selected: PdfChoice) => isLibraryDocument(selected)
  ? selected.file_type?.toLowerCase() === "pdf"
  : selected.file.type === "application/pdf" || selected.file.name.toLowerCase().endsWith(".pdf");

export function libraryTitle(target: LibraryTarget | undefined, sourceLabel: string) {
  if (target?.kind === "import") return `Choose source document from ${sourceLabel}`;
  if (target?.kind === "book") return `Choose ${target.slot} from ${sourceLabel}`;
  return `Choose authority PDF from ${sourceLabel}`;
}

export const draftMode = ({ state }: AuthoritiesProduct) => state.import.kind === "manual" ? "manual" : "automatic";

/** Unlocked settings in `patch` whose value differs from `state.settings`. */
export function changedSettings(
  state: AuthoritiesProduct["state"],
  patch: Partial<AuthoritiesBuildSettings>,
): Partial<AuthoritiesBuildSettings> {
  const locked = authoritiesProfile(state.settings.profileId).locked?.settings ?? {};
  return Object.fromEntries(
    Object.entries(patch).filter(([key, value]) =>
      value !== undefined && !(key in locked) &&
      canonicalJson(state.settings[key as keyof AuthoritiesBuildSettings]) !== canonicalJson(value)),
  );
}

/** What decides a draft's sources: its authorities, as cited and kept, and how sources are made.
 *  Gathered sources serve the Sources step while these hold, whatever else was saved since. */
export const sourcesInputs = (product: AuthoritiesProduct) => canonicalJson([product.state.settings.sourceMode,
  product.state.authorityOrder.map((id) => {
    const { citation, excluded, kind } = product.state.authorities[id];
    return [id, citation, excluded, kind];
  })]);

const withProfile = (value: StartPreferences, profileId: AuthoritiesProfileId): StartPreferences =>
  ({ ...value, profileId, passageMarking: authoritiesProfile(profileId).requirements?.markedPassages &&
    value.passageMarking === "none" ? "paragraph" : value.passageMarking });

/** A court chosen at import brings its own passage marking (King's Bench: the yellow paragraph). */
export const courtChosen = (value: StartPreferences, profileId: AuthoritiesProfileId): StartPreferences =>
  withProfile({ ...value, passageMarking: authoritiesProfile(profileId).defaults.settings.passageMarking }, profileId);

const GENERAL_PROFILE = authoritiesProfile("general");
const DEFAULTS: StartPreferences = {
  profileId: GENERAL_PROFILE.id, sourceMode: GENERAL_PROFILE.defaults.settings.sourceMode,
  passageMarking: GENERAL_PROFILE.defaults.settings.passageMarking,
};
export const bookPreferences = ({ profileId, sourceMode, passageMarking }: StartPreferences): StartPreferences =>
  withProfile({ profileId, sourceMode, passageMarking },
    authoritiesProfile(profileId).locked?.outputMode === "table" ? GENERAL_PROFILE.id : profileId);

export function missingSources(draft: AuthoritiesProduct,
  sourceIssues: Record<string, AuthoritiesSourceIssue> = {}, plan = authorityProcedure(draft.state)) {
  const roles = authoritiesInputPlan(draft.state,
    authoritiesProfile(draft.state.settings.profileId).requirements).byteRoles;
  return plan.map(({ id }) => draft.state.authorities[id])
    .filter((item) => !item.excluded &&
      (missingSource(draft.state, item, draft.state.stage !== "citations") ||
        item.source.kind === "attached" && item.source.sources.some(source =>
          roles.has(source.bindingRole) && sourceIssues[source.bindingRole]?.status === "missing")));
}

export function orderedOccurrences(draft?: AuthoritiesProduct) {
  if (!draft) return [];
  return draft.state.units.flatMap((unit) => unit.occurrenceIds
    .flatMap((id) => draft.state.occurrences[id] ? [draft.state.occurrences[id]] : []));
}

/** The check's findings and each citation that names a different case not yet decided, in reading order. */
export function allFindings(product: AuthoritiesProduct | undefined, quotes: readonly Finding[]): Finding[] {
  if (!product) return [...quotes];
  const { state } = product, decided = state.discrepancyDecisions ?? {};
  const reading = orderedOccurrences(product), order = new Map(reading.map(({ id }, index) => [id, index]));
  const cases = Object.values(state.authorities).flatMap((authority): Finding[] => {
    const cited = authority.citedCase;
    if (!cited || decided[cited.id] || authority.excluded || quotes.some(({ id }) => id === cited.id)) return [];
    const first = reading.find((occurrence) => occurrence.authorityId === authority.id && occurrence.kind !== "reference");
    if (!first) return [];
    const unit = state.units.find(({ id }) => id === first.unitId);
    return [{ kind: "different_case", id: cited.id, occurrenceId: first.id, authorityId: authority.id,
      footnoteId: unit?.footnoteId ?? null, citation: first.authoritySpan.text, text: unit?.text ?? "",
      cited: { citation: cited.citation, name: cited.name }, named: cited.named,
      actions: [...cited.named ? ["use_named_case" as const] : [],
        ...product.state.import.kind === "document" && product.state.import.fileType === "docx" ? ["use_cited_name" as const] : [],
        "keep_cited_case", "ignore"] }];
  });
  return [...quotes, ...cases].sort((left, right) => (order.get(left.occurrenceId) ?? 0) - (order.get(right.occurrenceId) ?? 0));
}

export function discrepancyKey(draft?: AuthoritiesProduct) {
  if (!draft || draft.state.import.kind !== "document") return "";
  const { authorities, discrepancyDecisions, occurrences, units } = draft.state;
  const footnotes = new Set(units.filter(({ kind }) => kind === "footnote").map(({ id }) => id));
  if (!Object.values(occurrences).some(({ authorityId, pinpoints, unitId }) => authorityId &&
      footnotes.has(unitId) && pinpoints.length === 1 &&
      authorities[authorityId]?.sourceIdentity?.provider === "a2aj")) return "";
  return JSON.stringify([
    units.map(({ id, kind, ordinal, footnoteId, footnoteRefs, text, occurrenceIds }) =>
      [id, kind, ordinal, footnoteId, footnoteRefs, text, occurrenceIds]),
    Object.keys(occurrences).sort().map((id) => {
      const { unitId, authorityId, pinpoints, citation } = occurrences[id];
      return [id, unitId, authorityId, pinpoints, citation];
    }),
    Object.keys(authorities).sort().map((id) => {
      const { kind, citation, name, sourceIdentity } = authorities[id];
      return [id, kind, citation, name, sourceIdentity];
    }),
    discrepancyDecisions,
  ]);
}

export function metadata({ state: _state, ...item }: AuthoritiesProduct) { return item; }

/** A source's printed page numbers, as they were read when it was attached. */
export const sourcePageLabels = (draft: AuthoritiesProduct | undefined, role: string) => draft &&
  Object.values(draft.state.authorities).flatMap((authority) => attachedAuthoritySources(authority.source))
    .find((source) => source.bindingRole === role)?.pageLabels;

export const sourceIssueKey = (draft?: AuthoritiesProduct) => draft
  ? canonicalJson([draft.id, draft.state.bindings]) : "";

export const errorText = (error: unknown) => errorMessage(error, "Authorities could not be updated.");
export const isAbortError = (caught: unknown) => (caught as { name?: string })?.name === "AbortError";
export const pickSinglePdf = (host: AuthoritiesHost) =>
  host.pickFiles ? async () => (await host.pickFiles!({ multiple: false, accept: "pdf" }).catch(() => []))[0] : undefined;
export const filterSettingsActions = (state: AuthoritiesProduct["state"], actions: AuthoritiesAction[]): AuthoritiesAction[] =>
  actions.flatMap((action): AuthoritiesAction[] => {
    if (action.type !== "set-settings") return [action];
    const settings = changedSettings(state, action.settings);
    return Object.keys(settings).length ? [{ ...action, settings }] : [];
  });

export const lastDraftKey = (projectId: string | undefined, mode: AuthoritiesHost["mode"]) =>
  `${PAGE_STORE}.authorities.${mode === "standalone" ? "standalone." : ""}last.${projectId ?? "library"}`;

export const PREFERENCES = `${PAGE_STORE}.authorities.preferences`;

export function loadPreferences(): StartPreferences {
  try {
    const value = JSON.parse(localStorage.getItem(PREFERENCES) ?? "null") as
      Partial<StartPreferences> | null;
    return value && AUTHORITY_PROFILE_BY_ID.has(value.profileId ?? "") &&
      SOURCE_OPTIONS.some(({ value: id }) => id === value.sourceMode) &&
      PASSAGE_OPTIONS.some(({ value: id }) => id === value.passageMarking)
      ? withProfile(value as StartPreferences, value.profileId!) : DEFAULTS;
  } catch { return DEFAULTS; }
}

export type WatchedFolder = FileSystemDirectoryHandle & {
  values(): AsyncIterable<FileSystemFileHandle | FileSystemDirectoryHandle>;
  queryPermission?(options: { mode: "read" }): Promise<PermissionState>;
  requestPermission?(options: { mode: "read" }): Promise<PermissionState>;
};
export const folderFileId = (file: File) => `${file.name}\0${file.size}\0${file.lastModified}`;
export type FolderPickerWindow = Window & { showDirectoryPicker?: (options: { id: string; mode: "read";
  startIn: "downloads" }) => Promise<WatchedFolder> };

export type ViewedStep = { key: string; value: Step };

export function reachedStep(draft?: AuthoritiesProduct): Step {
  return draft?.state.stage ?? (draft && Object.keys(draft.outputs).length ? "build"
    : draft?.state.import.kind === "manual" ? "sources" : "citations");
}

/** Keeps an in-flight advance view target, while clearing a stale tab override once a backend action changes stage. */
export function nextViewedStep(
  prev: ViewedStep | undefined,
  current: AuthoritiesProduct | undefined,
  next: AuthoritiesProduct | undefined,
  navigate: boolean,
): ViewedStep | undefined {
  if (navigate) return undefined;
  if (current && next && current.id === next.id && current.state.stage !== next.state.stage)
    return prev?.key === `${next.id}:${next.state.stage}` ? prev : undefined;
  return prev;
}

export function activeStep(draft: AuthoritiesProduct | undefined, viewedStep: ViewedStep | undefined, embedded?: Step): Step {
  const reached = reachedStep(draft);
  return embedded ?? (viewedStep?.key === `${draft?.id}:${reached}` ? viewedStep.value : reached);
}

export const spanOverlap = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

function trimmedCitationSpan(text: string, rawStart: number, rawEnd: number) {
  let start = rawStart, end = rawEnd;
  while (start < end && /\s/u.test(text[start])) start += 1;
  while (end > start && /\s/u.test(text[end - 1])) end -= 1;
  return { start, end, text: text.slice(start, end) };
}

function previewRangeEdit(unitText: string, item: AuthorityOccurrence, rawStart: number, rawEnd: number,
  occurrences: Record<string, AuthorityOccurrence>, ids: string[]) {
  const next = trimmedCitationSpan(unitText, rawStart, rawEnd);
  const nextItem: AuthorityOccurrence = { ...item, ...next, authoritySpan: next, coreSpan: next };
  const updatedIds = [...ids];
  for (const id of ids) {
    const other = occurrences[id];
    if (id === item.id || !other || !spanOverlap(other, nextItem)) continue;
    delete occurrences[id];
    const at = updatedIds.indexOf(id);
    if (at >= 0) updatedIds.splice(at, 1);
    for (const [start, end] of [[other.start, nextItem.start], [nextItem.end, other.end]]) {
      const piece = trimmedCitationSpan(unitText, start, end);
      if (!piece.text) continue;
      const pieceId = `${other.id}:${piece.start}`;
      occurrences[pieceId] = { ...other, id: pieceId, ...piece, localOrdinal: piece.start, authoritySpan: piece, coreSpan: piece };
      updatedIds.push(pieceId);
    }
  }
  occurrences[item.id] = nextItem;
  return updatedIds;
}

function previewOccurrenceEdit(
  product: AuthoritiesProduct,
  action: Extract<AuthoritiesAction, { type: "add-occurrence" | "set-citation-range" | "remove-occurrence" | "restore-occurrence" | "set-pinpoints" | "set-reference" }>,
): AuthoritiesProduct | null {
  const state = product.state, occurrences = { ...state.occurrences };
  const item = "occurrenceId" in action ? occurrences[action.occurrenceId] : undefined;
  const unitId = action.type === "add-occurrence" ? action.unitId : action.type === "restore-occurrence"
    ? state.dismissedOccurrences?.[action.occurrenceId]?.occurrence.unitId : item?.unitId;
  const unit = state.units.find(({ id }) => id === unitId);
  if (!unit || (action.type !== "add-occurrence" && action.type !== "restore-occurrence" && !item)) return null;
  let ids = [...unit.occurrenceIds], dismissed = state.dismissedOccurrences;
  if (action.type === "add-occurrence") {
    const span = trimmedCitationSpan(unit.text, action.start, action.end);
    const added: AuthorityOccurrence = { kind: "other", citation: span.text, authorityId: null, reference: null, evidenceIds: [],
      reviewed: true, sourceTextSha256: ids.map((id) => occurrences[id]?.sourceTextSha256).find(Boolean) ?? "", pinpointSpan: null,
      pinpoints: [], id: `${unit.id}:manual:${span.start}:${span.end}`, unitId: unit.id, ...span, localOrdinal: span.start,
      authoritySpan: span, coreSpan: span };
    occurrences[added.id] = added; ids.push(added.id);
  } else if (action.type === "set-citation-range") {
    ids = previewRangeEdit(unit.text, item!, action.start, action.end, occurrences, ids);
  } else if (action.type === "remove-occurrence") {
    delete occurrences[item!.id]; ids = ids.filter((id) => id !== item!.id);
    dismissed = { ...dismissed, [item!.id]: { occurrence: item!, authority: null } };
  } else if (action.type === "restore-occurrence") {
    const saved = dismissed?.[action.occurrenceId];
    if (!saved) return null;
    occurrences[saved.occurrence.id] = saved.occurrence; ids.push(saved.occurrence.id);
    dismissed = { ...dismissed }; delete dismissed[action.occurrenceId];
  } else if (action.type === "set-pinpoints") {
    occurrences[item!.id] = previewPinpoints(unit.text, item!, action);
  } else {
    occurrences[item!.id] = { ...item!, kind: "reference", reference: action.reference,
      authorityId: action.reference?.targetAuthorityId ?? null };
  }
  const units = state.units.map((u) => u.id === unit.id
    ? { ...u, occurrenceIds: ids.sort((a, b) => occurrences[a].start - occurrences[b].start) } : u);
  return { ...product, state: { ...state, units, occurrences, dismissedOccurrences: dismissed } };
}

function previewPinpoints(unitText: string, item: AuthorityOccurrence,
  action: Extract<AuthoritiesAction, { type: "set-pinpoints" }>): AuthorityOccurrence {
  const known = action.pinpoints.map(({ start, end, kind }) => {
    const pin = item.pinpoints.find((other) => other.start === start && other.end === end);
    return pin ? { ...pin, kind: kind ?? pin.kind } : { kind: kind ?? "", text: unitText.slice(start, end), start, end };
  }).sort((a, b) => a.start! - b.start!);
  const span = known.length ? { start: known[0].start!, end: known.at(-1)!.end! } : null;
  const { pinpointManual: _m, ...base } = item;
  return { ...base, pinpoints: known, ...(action.manual !== false && { pinpointManual: true as const }),
    pinpointSpan: span && { ...span, text: unitText.slice(span.start, span.end) } };
}

/** Immediate local preview for interactive switches, citation edits, and pinpoints while host.act saves asynchronously. */
export function previewEdit(product: AuthoritiesProduct, action: AuthoritiesAction): AuthoritiesProduct | null {
  const state = product.state;
  if (action.type === "set-settings" && action.settings.sourceMode === undefined)
    return { ...product, state: { ...state, settings: { ...state.settings, ...action.settings } } };
  if (action.type === "set-document-output") return { ...product, state: { ...state, insertIntoDocument: action.enabled } };
  if (action.type === "set-stage") return { ...product, state: { ...state, stage: action.stage } };
  if (action.type === "set-output-mode") return { ...product, state: { ...state, outputMode: action.outputMode } };
  if (action.type === "set-authority-excerpt") {
    const authority = state.authorities[action.authorityId];
    return authority ? { ...product, state: { ...state, authorities: { ...state.authorities,
      [authority.id]: { ...authority, excerpt: action.excerpt } } } } : null;
  }
  if (action.type === "add-occurrence" || action.type === "set-citation-range" || action.type === "remove-occurrence" ||
      action.type === "restore-occurrence" || action.type === "set-pinpoints" || action.type === "set-reference")
    return previewOccurrenceEdit(product, action);
  return null;
}
