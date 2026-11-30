import { useState } from "react";
import { ChevronLeft, ChevronRight, FileText, Loader2 } from "lucide-react";
import { Modal } from "@/app/components/modals/Modal";
import { Button } from "@/app/components/ui/button";
import { cn } from "@/app/lib/utils";
import { courtCover } from "../../../../shared/authorities-cover.mjs";
import { OptionCards, type CardOption } from "./OptionCards";
import { authoritiesProfile } from "./profiles";
import { ArrangementChoices, AuthoritiesCourtField, CoverFields, FrontLayout, MarkingSample, PAGE_KEYS,
  PagesStep, FrontStep, IndexFields, passageOptions, StepTabs, useFilingContact, type OwnFront,
  type OwnPdfs, type Settings } from "./BookFront";
import { FRONT_KEYS, PREVIEW_KEYS, Preview, previewActions, previewBook, type FrontSlot } from "./FrontPreview";
import type { AuthoritiesBookSlot, AuthoritiesFile, AuthoritiesHost } from "./host";
import type { AuthoritiesAction, AuthoritiesBuildSettings, AuthoritiesCover, AuthoritiesProduct,
  AuthoritiesProfileId } from "./types";
import { pickSinglePdf } from "./workspaceHelpers";

export const SOURCE_OPTIONS: ReadonlyArray<CardOption<AuthoritiesBuildSettings["sourceMode"]>> = [
  { value: "automatic", label: "Automatic sources",
    detail: "Uses original PDFs where they exist and builds the rest from their text." },
  { value: "manual-originals", label: "Use available original PDFs and manually add the PDFs myself for the rest" },
  { value: "render", label: "Rebuild all sources from text (where available)",
    detail: "Builds every source from its text, even where an original PDF exists." },
];
const SCANNED_OPTIONS: ReadonlyArray<CardOption<AuthoritiesBuildSettings["scannedPdfPolicy"]>> = [
  { value: "full", label: "Recognize every page",
    detail: "Recognizes the text of every scanned page." },
  { value: "cited-pages", label: "Recognize cited pages",
    detail: "Recognizes the scanned pages your brief cites, to mark their passages." },
  { value: "page-margin", label: "Keep scans as images",
    detail: "Keeps scanned pages as images. Their cited passages are marked in the margin." },
];

type SourceSettings = Pick<AuthoritiesBuildSettings, "sourceMode" | "scannedPdfPolicy">;
/** Where the sources' PDFs come from and how scanned ones are read, at Sources beside the sources themselves. */
export function SourceChoices({ settings, sources = true, recognition = true, disabled, onChange }: {
  settings: SourceSettings; sources?: boolean; recognition?: boolean;
  disabled?: boolean; onChange: (patch: Partial<SourceSettings>) => void;
}) {
  return <div className="grid content-start gap-5 lg:grid-cols-2">
    {sources && <OptionCards legend="Source handling" value={settings.sourceMode} options={SOURCE_OPTIONS} disabled={disabled}
      onChange={(sourceMode) => onChange({ sourceMode })} />}
    {recognition && <OptionCards legend="Scanned PDFs" value={settings.scannedPdfPolicy} options={SCANNED_OPTIONS}
      disabled={disabled} onChange={(scannedPdfPolicy) => onChange({ scannedPdfPolicy })} />}
  </div>;
}

/** The import's choices: the court, the cover and the index, the pages and the marking. Where the sources come
 *  from is the court's default or the last choice made at Sources. */
const WIZARD_KEYS = [...FRONT_KEYS, ...PAGE_KEYS, "sourceMode", "scannedPdfPolicy", "passageMarking"] as const;
/** A book's steps; a court that takes only a table has its table and the marking. */
const BOOK_STEPS = ["Cover", "Index", "Pages", "Marking"] as const, TABLE_STEPS = ["Table", "Marking"] as const;

export type Remembered = Pick<AuthoritiesBuildSettings, "sourceMode" | "passageMarking"> & {
  profileId: AuthoritiesProfileId;
};

/** The settings the import makes: the court's defaults, what was remembered from the last import,
 *  and what was chosen here, under the court's locks. A choice the court does not offer is dropped. */
function wizardSettings(profileId: AuthoritiesProfileId, chosen: Partial<Settings>, remembered: Remembered): Settings {
  const profile = authoritiesProfile(profileId);
  const offered = Object.entries(chosen).filter(([key, value]) => key !== "filingMedium" && key !== "bookRole" ||
    !!profile.options?.[key]?.some((option) => option.value === value));
  const settings: Settings = { profileId, ...profile.defaults.settings, sourceMode: remembered.sourceMode,
    ...profileId === remembered.profileId && { passageMarking: remembered.passageMarking },
    ...Object.fromEntries(offered), ...profile.locked?.settings };
  if (profile.requirements?.markedPassages && settings.passageMarking === "none")
    settings.passageMarking = profile.defaults.settings.passageMarking;
  return settings;
}
/** What finishing makes of the draft read from the brief: its court, then every choice here, then the
 *  cover as the form shows it, so the book says what the form and the preview say. */
const importActions = previewActions;

/** The import: the court and the front of the book, then its pages and the marking, each beside a preview of
 *  what it makes. The brief is read, and its sources found, while these are chosen. */
export function ImportWizard({ file, host, draft, remembered, jurisdictionOrder, finishing, error, onCancel, onFinish }: {
  /** The brief's file name. */
  file?: string; host: AuthoritiesHost; draft?: AuthoritiesProduct; remembered: Remembered;
  jurisdictionOrder: string[];
  /** The finish was asked for and waits for the brief to be read. */
  finishing: boolean; error: string;
  onCancel: () => void; onFinish: (actions: (state: AuthoritiesProduct["state"]) => AuthoritiesAction[],
    remembered: Remembered, own: ReadonlyArray<readonly [AuthoritiesBookSlot, AuthoritiesFile]>) => void;
}) {
  const [step, setStep] = useState(0);
  const [profileId, setProfileId] = useState(remembered.profileId);
  const [chosen, setChosen] = useState<Partial<Settings>>({});
  const [cover, setCover] = useState<AuthoritiesCover>();
  // A cover or index of the user's own, added once the import finishes.
  const [own, setOwn] = useState<Record<FrontSlot, OwnFront>>({ cover: { own: false }, index: { own: false } });
  const pdfs: OwnPdfs = { attach: !!host.attachBookPdf, choose: pickSinglePdf(host) };
  const ownFor = (slot: FrontSlot) => (value: OwnFront) => setOwn((current) => ({ ...current, [slot]: value }));
  // The cover as the draft will hold it under the court chosen here: the court's party roles, until a
  // party is named.
  const courtOf = draft?.state.settings.profileId ?? remembered.profileId;
  const shownCover = courtCover(cover ?? draft?.state.cover ?? EMPTY_COVER, courtOf, profileId);
  const changeCover = (change: (cover: AuthoritiesCover) => AuthoritiesCover) =>
    setCover((current) => change(courtCover(current ?? draft?.state.cover ?? EMPTY_COVER, courtOf, profileId)));
  useFilingContact(host, shownCover, profileId, changeCover);
  const settings = wizardSettings(profileId, chosen, remembered);
  const choose = (patch: Partial<Settings>) => setChosen((current) => ({ ...current, ...patch }));
  const profile = authoritiesProfile(profileId);
  const book = (profile.locked?.outputMode ?? profile.defaults.outputMode) !== "table";
  const finish = () => onFinish((state) => {
    const fallback = courtCover(cover ?? state.cover ?? EMPTY_COVER, state.settings.profileId, profileId);
    return importActions(state, profileId, settings, fallback, WIZARD_KEYS);
  },
    { profileId, sourceMode: settings.sourceMode, passageMarking: settings.passageMarking },
    (["cover", "index"] as const).flatMap((slot) => book && own[slot].own && own[slot].chosen ? [[slot, own[slot].chosen!] as const] : []));
  // A brief that could not be read stops the import where it is: its error shows and the steps stay usable.
  const busy = finishing;
  const front = previewBook();
  const frontActions = importActions(front.state, profileId, settings, shownCover, PREVIEW_KEYS);
  const steps: readonly string[] = book ? BOOK_STEPS : TABLE_STEPS, at = Math.min(step, steps.length - 1), name = steps[at];
  const last = at === steps.length - 1;
  // The court is the cover's first field (the table's, where the court takes no book).
  const courtField = <AuthoritiesCourtField value={profileId} preferredKeys={jurisdictionOrder} disabled={busy} onChange={setProfileId} />;
  // The brief named by its file, quietly, beside the title.
  const brief = file && <span title={file} className="inline-flex min-w-0 max-w-[min(34rem,60vw)] items-center gap-1.5 rounded-md border border-gray-300 bg-gray-50 px-2 py-0.5 text-sm font-normal leading-5 text-gray-700">
    <FileText aria-hidden="true" className="size-3.5 shrink-0 text-gray-500" /><span className="truncate">{file}</span></span>;
  return <Modal open onClose={onCancel} size="2xl" breadcrumbs={[<span key="title" className="flex min-w-0 items-center gap-3">Import{brief}</span>]}
    className="h-[min(54rem,calc(100dvh-2rem))] max-w-6xl" bodyClassName="pb-4 lg:overflow-hidden"
    footerStatus={<div className="mr-auto flex min-w-0 items-center gap-3">
      <Button type="button" variant="outline" className={cn("border-gray-400", !at && "invisible")}
        aria-hidden={!at || undefined} tabIndex={at ? undefined : -1} disabled={busy} onClick={() => setStep(at - 1)}>
        <ChevronLeft /> Back</Button>
      <span role="status" className={cn("min-w-0 truncate text-sm", error ? "text-red-800" : "text-gray-600")}>
        {error || (finishing ? <span className="inline-flex items-center gap-2"><Loader2 className="size-4 motion-safe:animate-spin" />
          Finding citations</span> : "")}</span>
    </div>}
    // Next on every step; the last imports.
    primaryAction={{ label: <>Next <ChevronRight /></>, disabled: busy || last && !!error, onClick: last ? finish : () => setStep(at + 1) }}>
    <StepTabs steps={steps} at={at} disabled={busy} onStep={setStep} />
    {name === "Cover" ? <FrontStep slot="cover" host={host} draft={front} actions={frontActions} value={own.cover} pdfs={pdfs}
      disabled={busy} onChange={ownFor("cover")} court={courtField}>
      <CoverFields cover={shownCover} profileId={profileId} settings={settings} disabled={busy} court={courtField}
        onCover={(next) => setCover(next)} onSettings={choose} />
    </FrontStep>
    : name === "Index" ? <FrontStep slot="index" host={host} draft={front} actions={frontActions} value={own.index} pdfs={pdfs}
      disabled={busy} onChange={ownFor("index")} own={<IndexFields own settings={settings} disabled={busy} onChange={choose} />}>
      <IndexFields settings={settings} disabled={busy} onChange={choose} />
    </FrontStep>
    : name === "Table" ? <div className="grid max-w-3xl content-start gap-5 overflow-y-auto p-1">
      <section aria-label="Court" className="grid max-w-md gap-1.5">
        {courtField}
        <p className="text-sm text-gray-600">This court takes a Table of Authorities, not a book.</p>
      </section>
      <ArrangementChoices settings={settings} disabled={busy} onChange={choose} />
    </div>
    : name === "Pages" ? <PagesStep settings={settings} disabled={busy} onChange={choose} />
    : <FrontLayout preview={<Preview label="Preview of a marked page"><div className="flex min-h-0 flex-1 p-4"><MarkingSample type={settings.passageMarking} /></div></Preview>}>
      <OptionCards legend="Passage marking" value={settings.passageMarking} options={passageOptions(profileId)}
        disabled={busy} onChange={(passageMarking) => choose({ passageMarking })} />
    </FrontLayout>}
  </Modal>;
}
const EMPTY_COVER: AuthoritiesCover = { courtFileNumber: "", partyGroups: [], applicationUnder: "", title: "" };
