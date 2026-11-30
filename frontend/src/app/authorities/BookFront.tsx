import { Fragment, useEffect, useState, type ReactNode } from "react";
import { FolderSearch, Plus, Scale, Upload, X } from "lucide-react";
import { Modal } from "@/app/components/modals/Modal";
import { ModalSelect } from "@/app/components/modals/ModalSelect";
import { ChoiceModalButton } from "@/app/components/modals/ChoiceModalButton";
import { CourtChoiceModal } from "@/app/components/modals/CourtChoiceModal";
import { Button } from "@/app/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { cn } from "@/app/lib/utils";
import { FileCard, OptionCard, OptionCards, type CardOption } from "./OptionCards";
import { FileInputButton } from "./FileInputButton";
import { AUTHORITIES_PROFILES, authoritiesProfile } from "./profiles";
import type { AuthoritiesFile, AuthoritiesHost } from "./host";
import { applyCourtProfile } from "../../../../shared/authorities-cover.mjs";
import { canonicalJson } from "../../../../shared/canonical-json.mjs";
import { excerptContext, federalPaperBook, STATUTE_EXCERPT_PAGES } from "../../../../shared/authorities-sources.mjs";
import type { AuthoritiesAction, AuthoritiesBuildSettings, AuthoritiesCover, AuthoritiesProduct,
  AuthoritiesProfileId } from "./types";
import { FrontPreview, PagesPreview, Preview, PREVIEW_KEYS, previewActions, type FrontSlot } from "./FrontPreview";
import { changedSettings } from "./workspaceHelpers";

const ON_OFF = (value: unknown) => value ? "on" : "off";
const COURT_WORDS: Partial<Record<keyof Settings, [string, (value: never) => string]>> = {
  sourceMode: ["Source handling", (value: Settings["sourceMode"]) => ({ automatic: "automatic sources",
    "manual-originals": "originals, the rest added by you", render: "rebuilt from text" })[value]],
  passageMarking: ["Passage marking", (value: Settings["passageMarking"]) => ({ margin: "red line and quote highlight",
    sidelined: "black line", paragraph: "paragraph highlight", text: "quote highlight", none: "none" })[value]],
  scannedPdfPolicy: ["Scanned PDFs", (value: Settings["scannedPdfPolicy"]) => ({ "page-margin": "kept as images",
    "cited-pages": "cited pages recognized", full: "every page recognized" })[value]],
  indexShows: ["Index", (value: Settings["indexShows"]) => value === "tabs-and-pages" ? "tabs and pages" : "tabs"],
  tabPages: ["TAB pages", ON_OFF],
  rightHandStarts: ["Right-hand starts", ON_OFF],
  grouping: ["Group", (value: Settings["grouping"]) => ({ "cases-first": "cases first",
    "legislation-first": "legislation first", none: "none" })[value ?? "cases-first"]],
  tableOrder: ["Order", (value: Settings["tableOrder"]) => ({ alphabetical: "alphabetical",
    "first-reference": "first cited", custom: "as arranged" })[value]],
  missingSourcePolicy: ["Missing sources", (value: Settings["missingSourcePolicy"]) =>
    value === "omit" ? "left out of the book" : "keep their tabs"],
  tableDelivery: ["Table", (value: Settings["tableDelivery"]) => ({ "native-append": "Word's table",
    "linked-append": "linked table", "native-marks": "marked citations only", "ruled-append": "ruled table" })[value]],
  tableLocation: ["Table locations", (value: Settings["tableLocation"]) => ({ pages: "pages",
    pinpoints: "pinpoints", combined: "pages and pinpoints" })[value]],
  filingMedium: ["Filing", (value: Settings["filingMedium"]) => value === "paper" ? "paper" : "electronic"],
  bookRole: ["Filed by", (value: Settings["bookRole"]) => value ? value.replaceAll("-", " ") : "not chosen"],
};
function courtChange(before: AuthoritiesProduct["state"], after: AuthoritiesProduct["state"]) {
  const changes = (Object.keys(COURT_WORDS) as Array<keyof Settings>).flatMap((key) => {
    if (canonicalJson(before.settings[key]) === canonicalJson(after.settings[key])) return [];
    const [name, read] = COURT_WORDS[key]!;
    return [`${name}: ${read(after.settings[key] as never)}`];
  });
  if (before.outputMode !== after.outputMode) changes.unshift(`Outputs: ${({ book: "the book",
    table: "the table", both: "the book and the table" })[after.outputMode]}`);
  const roles = (state: AuthoritiesProduct["state"]) => state.cover.partyGroups.map(({ role }) => role).join(", ");
  if (roles(before) !== roles(after)) changes.push(`Cover roles: ${roles(after) || "none"}`);
  if (before.insertIntoDocument !== after.insertIntoDocument)
    changes.push(`Filing PDF: ${after.insertIntoDocument ? "made" : "not made"}`);
  const court = authoritiesProfile(after.settings.profileId).label;
  return changes.length ? `Saving with ${court} also changes ${changes.join("; ")}.` : `${court} changes no other setting.`;
}

export type Settings = AuthoritiesProduct["state"]["settings"];
/** The settings each authority's pages in the book are made from. */
export const PAGE_KEYS = ["caseCopy", "legislationCopy", "otherCopy", "contextPages", "contextParagraphs", "excerptFirstPage",
  "caseLinks"] as const;
const FIELD = "mt-1 h-9 border-gray-300 text-sm md:text-sm";
const AREA = "mt-1 min-h-14 w-full resize-y rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-950 outline-none focus-visible:ring-2 focus-visible:ring-accent-600";
const LABEL = "block min-w-0 text-sm font-medium text-gray-800";
type Contact = NonNullable<AuthoritiesCover["contact"]>;
const EMPTY_CONTACT: Contact = { name: "", address: "", phone: "", fax: "", email: "" };
const CONTACT = [["name", "Name"], ["email", "Email"], ["address", "Address"], ["phone", "Phone"], ["fax", "Fax"]] as const;
/** The contact as the form lays it out: the short fields two to a line, the address under them. */
const CONTACT_ORDER = [CONTACT[0], CONTACT[1], CONTACT[3], CONTACT[4], CONTACT[2]] as const;

/** The court: a button naming it, which opens the court chooser the court records share. */
export function AuthoritiesCourtField({ value, disabled, preferredKeys, onChange, className,
  bookOnly = false }: {
  value: AuthoritiesProfileId; disabled?: boolean; preferredKeys: string[];
  onChange: (value: AuthoritiesProfileId) => void; className?: string; bookOnly?: boolean;
}) {
  const current = authoritiesProfile(value);
  const [open, setOpen] = useState(false);
  return <div className={className}>
    <ChoiceModalButton icon={<Scale aria-hidden="true" className="h-4 w-4 shrink-0 text-gray-500" />}
      label="Court" value={current.label} disabled={disabled} className="w-full"
      onClick={() => setOpen(true)} />
    <CourtPicker open={open} value={value} preferredKeys={preferredKeys} bookOnly={bookOnly}
      onChange={onChange} onClose={() => setOpen(false)} />
  </div>;
}

/** The court chooser itself: jurisdictions, then their courts, in one dialog. */
type Marking = AuthoritiesBuildSettings["passageMarking"];
const RED_LINE = "rgb(191 20 20 / .9)", BLACK_LINE = "rgb(20 20 20 / .9)";
export const YELLOW = "rgb(255 235 153 / .45)";

function MarkPreview({ type }: { type: Marking }) {
  const line = type === "margin" ? RED_LINE : type === "sidelined" ? BLACK_LINE : undefined;
  return <span aria-hidden="true" className="relative block h-10 w-14 shrink-0 overflow-hidden rounded border border-gray-400 bg-white">
    {[[5, 36], [14, 38], [20, 30], [29, 34]].map(([top, width]) =>
      <span key={top} className="absolute left-2.5 h-0.5 bg-gray-500" style={{ top, width }} />)}
    {line && <span className="absolute left-1 w-0.5" style={{ top: 12, height: 12, background: line }} />}
    {type === "paragraph" && [12, 18].map(top => <span key={top} className="absolute left-2 h-1.5 mix-blend-multiply"
      style={{ top, width: 42, background: YELLOW }} />)}
    {(type === "margin" || type === "text") && <span className="absolute h-1.5 mix-blend-multiply"
      style={{ top: 12, left: 22, width: 20, background: YELLOW }} />}
  </span>;
}

export function MarkingSample({ type }: { type: Marking }) {
  const quote = "the conduct must be assessed as a whole, and not piece by piece";
  const highlight = { background: YELLOW, boxDecorationBreak: "clone" as const, WebkitBoxDecorationBreak: "clone" as const };
  const paragraph = (number: number, text: ReactNode, cited = false) => <p key={number} className="relative m-0 pl-7"
    style={cited && type === "paragraph" ? highlight : undefined}>
    {cited && type === "margin" && <span aria-hidden="true" className="absolute -left-3 inset-y-0 w-[3px]" style={{ background: RED_LINE }} />}
    <span className="absolute left-0">[{number}]</span>{text}</p>;
  return <div role="img" aria-label="A sample page marked as chosen" style={{ containerType: "size" }}
    className="mx-auto aspect-[8.5/11] h-full max-w-full bg-white shadow-[0_1px_3px_rgb(0_0_0/.15)]">
    <div style={{ fontFamily: '"Times New Roman", Times, serif', fontSize: "2.6cqh" }}
      className="flex h-full flex-col gap-[1.6cqh] px-[9%] py-[8%] leading-[1.45] text-gray-900">
      <p className="m-0 text-center font-semibold">R v Sample, 2024 ABKB 1</p>
      {paragraph(11, "The Crown relies on the accused\u2019s statements to the officers and on the evidence of the two witnesses who saw the vehicle leave the lot shortly after midnight.")}
      {paragraph(12, <>Where the question is whether the accused acted with the required intent, <span style={type === "margin" || type === "text" ? highlight : undefined}>{quote}</span>. A single remark, taken alone, will rarely decide it.</>, true)}
      {paragraph(13, "Counsel for the accused says the statements were made in a state of shock and should be given little weight. I do not accept that submission for the reasons that follow.")}
      {paragraph(14, "The witnesses were consistent with one another and with the video, and neither was shaken in cross-examination on the points that matter.")}
    </div>
  </div>;
}

export const PASSAGE_OPTIONS: ReadonlyArray<CardOption<Marking>> = [
  { value: "paragraph", label: "Paragraph highlight", preview: <MarkPreview type="paragraph" /> },
  { value: "margin", label: "Red line and quote highlight", preview: <MarkPreview type="margin" /> },
  { value: "text", label: "Quote highlight", preview: <MarkPreview type="text" /> },
  { value: "none", label: "No passage marks", preview: <MarkPreview type="none" /> },
];
const MARKED_PASSAGE_OPTIONS = PASSAGE_OPTIONS.filter(({ value }) => value !== "none");
export const passageOptions = (profileId: AuthoritiesProfileId) =>
  authoritiesProfile(profileId).requirements?.markedPassages ? MARKED_PASSAGE_OPTIONS : PASSAGE_OPTIONS;

export function CourtPicker({ open, value, preferredKeys, bookOnly = false, onChange, onClose }: {
  open: boolean; value: AuthoritiesProfileId; preferredKeys: string[]; bookOnly?: boolean;
  onChange: (value: AuthoritiesProfileId) => void; onClose: () => void;
}) {
  if (!open) return null;
  const available = AUTHORITIES_PROFILES.filter((item) => !bookOnly || item.locked?.outputMode !== "table");
  return <CourtChoiceModal open={open} title="Choose court" searchLabel="Search courts"
    value={value} preferredKeys={preferredKeys}
    options={available.map(({ id, label, court, jurisdiction }) => ({ value: id, label,
      jurisdictionId: jurisdiction.id, keywords: court.abbreviation }))}
    onChange={(id) => onChange(id as AuthoritiesProfileId)} onClose={onClose} />;
}
/** The changes a new court makes to a draft, as Build's Book dialog saves them. */
export function courtActions(state: AuthoritiesProduct["state"], profileId: AuthoritiesProfileId): AuthoritiesAction[] {
  if (profileId === state.settings.profileId) return [];
  const court = applyCourtProfile(state, profileId);
  return [{ type: "set-profile", profileId }, ...frontActions(court, court.cover, {})];
}

/** The cover the court files a book under: the Federal Court's Form 66, King's Bench's Alberta cover,
 *  or the plain one every other book has. */
export function coverForm(profileId: AuthoritiesProfileId) {
  const { requirements } = authoritiesProfile(profileId);
  return requirements?.federalFormatting ? "federal" : requirements?.albertaCover ? "alberta" : "plain";
}
/** The cover as it is saved: trimmed, and empty party lines dropped. */
export function savedCover(cover: AuthoritiesCover): AuthoritiesCover {
  return { ...cover, courtFileNumber: cover.courtFileNumber.trim(), applicationUnder: cover.applicationUnder.trim(),
    title: cover.title.trim(),
    partyGroups: cover.partyGroups.map(({ role, parties }) => ({ role: role.trim(),
      parties: parties.map((party) => party.trim()).filter(Boolean) }))
      .filter(({ role, parties }) => role || parties.length),
    ...cover.judicialCentre !== undefined && { judicialCentre: cover.judicialCentre.trim() },
    ...cover.contact && { contact: Object.fromEntries(CONTACT.map(([key]) => [key, cover.contact?.[key]?.trim() ?? ""])) as Contact } };
}
/** The cover a Federal Form 66 needs before the book can be built. */
export const completeFederalCover = (cover: AuthoritiesCover) => !!cover.courtFileNumber.trim() &&
  cover.partyGroups.length >= 2 && cover.partyGroups.every(({ role, parties }) =>
    !!role.trim() && parties.some((party) => !!party.trim()));

/** The cover's details as the court's cover asks for them, with who files where the court asks. */
export function CoverFields({ cover, profileId, settings, disabled, court, onCover, onSettings }: {
  cover: AuthoritiesCover; profileId: AuthoritiesProfileId; settings: Settings; disabled?: boolean; court?: ReactNode;
  onCover: (cover: AuthoritiesCover) => void; onSettings: (patch: Partial<Settings>) => void;
}) {
  const form = coverForm(profileId), options = authoritiesProfile(profileId).options;
  const group = (index: number, patch: Partial<AuthoritiesCover["partyGroups"][number]>) =>
    onCover({ ...cover, partyGroups: cover.partyGroups.map((item, position) => position === index ? { ...item, ...patch } : item) });
  const text = (label: ReactNode, value: string, change: (value: string) => void, className?: string, placeholder?: string) =>
    <label className={cn(LABEL, className)}>{label}
      <Input value={value} placeholder={placeholder} disabled={disabled} onChange={(event) => change(event.target.value)}
        className={FIELD} /></label>;
  const optional = <span className="font-normal text-gray-500">(optional)</span>;
  const title = (className?: string) => text(<>Title {optional}</>, cover.title, (title) => onCover({ ...cover, title }), className,
    form === "alberta" ? "Book of Authorities of the Applicant" : form === "plain" ? "Book of Authorities" : undefined);
  const longCourt = !!court && authoritiesProfile(profileId).label.length > 22;
  // Two to a line: the court beside its file number, a short field beside another; only the title of a
  // Federal cover and the parties take the width.
  return <fieldset className="grid min-w-0 gap-4" disabled={disabled}>
    <legend className="sr-only">Cover</legend>
    <div className="grid grid-cols-2 gap-x-3 gap-y-3">
      {/* A court whose name would not fit half the width takes the whole line, so it is never cut. */}
      {court && <div className={cn("min-w-0", longCourt && "col-span-2")}>{court}</div>}
      {form === "plain" ? title(longCourt ? "col-span-2" : undefined)
        : text("Court file number", cover.courtFileNumber, (courtFileNumber) => onCover({ ...cover, courtFileNumber }))}
      {form === "alberta" && text("Judicial centre", cover.judicialCentre ?? "", (judicialCentre) => onCover({ ...cover, judicialCentre }))}
      {form === "alberta" && title("col-span-2")}
      {form !== "plain" && options?.filingMedium && options.bookRole && <>
        <Choice label="Filing" value={settings.filingMedium ?? "electronic"} options={options.filingMedium} disabled={disabled}
          onChange={(filingMedium) => onSettings({ filingMedium })} />
        <Choice label="Filed by" value={settings.bookRole ?? ""} options={options.bookRole} disabled={disabled}
          placeholder={settings.bookRole ? null : "Choose filing party"} onChange={(bookRole) => onSettings({ bookRole })} />
      </>}
      {form === "federal" && title("col-span-2")}
    </div>
    {/* The parties as a table: each role beside its parties, one per line. */}
    {form !== "plain" && <div role="group" aria-label="Parties" className="grid grid-cols-[9rem_minmax(0,1fr)_1.75rem] items-start gap-x-2 gap-y-1.5 border-t border-gray-200 pt-3">
      <span className={LABEL}>Role</span>
      <span className={LABEL}>Parties <span className="font-normal text-gray-500">(one per line)</span></span><span />
      {cover.partyGroups.map(({ role, parties }, index) => <Fragment key={index}>
        <Input aria-label={`Role ${index + 1}`} value={role} disabled={disabled} onChange={(event) => group(index, { role: event.target.value })}
          className="h-8 border-gray-300 text-sm md:text-sm" />
        {/* As tall as its parties, a long name's wrapped lines included, so no line is cut off. */}
        <textarea aria-label={`Parties for ${role || `role ${index + 1}`}`} rows={1} value={parties.join("\n")}
          disabled={disabled} onChange={(event) => group(index, { parties: event.target.value.split(/\r?\n/u) })}
          className="min-h-8 w-full resize-none overflow-hidden rounded-md border border-gray-300 bg-white px-2.5 py-1 text-sm leading-5 text-gray-950 outline-none [field-sizing:content] focus-visible:ring-2 focus-visible:ring-accent-600" />
        <button type="button" aria-label={`Remove ${role || `role ${index + 1}`}`} disabled={disabled || cover.partyGroups.length <= 2}
          title="Remove this role" onClick={() => onCover({ ...cover, partyGroups: cover.partyGroups.filter((_, position) => position !== index) })}
          className="grid size-8 place-items-center rounded-md text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:invisible"><X className="size-4" /></button>
      </Fragment>)}
      <button type="button" disabled={disabled} className="col-span-2 inline-flex h-7 w-fit items-center gap-1 rounded-md px-1.5 text-[0.8125rem] font-medium text-gray-700 hover:bg-gray-100"
        onClick={() => onCover({ ...cover, partyGroups: [...cover.partyGroups, { role: "", parties: [""] }] })}>
        <Plus className="size-3.5" /> Add role</button>
    </div>}
    {form === "federal" && text(<>Application under {optional}</>, cover.applicationUnder,
      (applicationUnder) => onCover({ ...cover, applicationUnder }))}
    {form === "alberta" && <div className="border-t border-gray-200 pt-3"><fieldset className="grid grid-cols-2 gap-x-3 gap-y-3">
      <legend className="mb-2 text-sm font-semibold text-gray-950">Address for service and contact information</legend>
      {CONTACT_ORDER.map(([key, label]) => key === "address"
        ? <label key={key} className={cn(LABEL, "col-span-2")}>{label}
          <textarea rows={2} value={cover.contact?.address ?? ""} className={AREA}
            onChange={(event) => onCover({ ...cover, contact: { ...EMPTY_CONTACT, ...cover.contact, address: event.target.value } })} /></label>
        : <label key={key} className={LABEL}>{label}
          <Input value={cover.contact?.[key] ?? ""} type={key === "email" ? "email" : "text"} className={FIELD}
            onChange={(event) => onCover({ ...cover, contact: { ...EMPTY_CONTACT, ...cover.contact, [key]: event.target.value } })} /></label>)}
    </fieldset></div>}
  </fieldset>;
}

const GROUP_OPTIONS: ReadonlyArray<{ value: NonNullable<AuthoritiesBuildSettings["grouping"]>; label: string }> = [
  { value: "legislation-first", label: "Legislation first" }, { value: "cases-first", label: "Cases first" },
  { value: "none", label: "No groups" }];
const ORDER_OPTIONS: ReadonlyArray<{ value: AuthoritiesBuildSettings["tableOrder"]; label: string }> = [
  { value: "first-reference", label: "First cited" }, { value: "alphabetical", label: "Alphabetical" },
  { value: "custom", label: "As arranged in Sources" }];
const TAB_STYLES: ReadonlyArray<{ value: AuthoritiesBuildSettings["tabStyle"]; label: string }> = [
  { value: "numeric", label: "1, 2, 3" }, { value: "alpha", label: "A, B, C" }, { value: "lower-alpha", label: "a, b, c" },
  { value: "roman", label: "I, II, III" }, { value: "lower-roman", label: "i, ii, iii" }];

/** A yes-or-no choice on one line. */
function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return <label className="flex min-h-7 items-center gap-2.5 text-sm text-gray-900">
    <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)}
      className="size-4 shrink-0 accent-accent-700" />{label}</label>;
}

/** How the authorities are grouped and ordered. A choice the court fixes is not offered. */
export function ArrangementChoices({ settings, disabled, onChange }: {
  settings: Settings; disabled?: boolean; onChange: (patch: Partial<Settings>) => void;
}) {
  const locked = authoritiesProfile(settings.profileId).locked?.settings;
  return <fieldset className="grid min-w-0 gap-3" disabled={disabled}>
    <legend className="sr-only">Order</legend>
    {(!locked?.grouping || !locked.tableOrder) && <div className="grid grid-cols-2 gap-3">
      {!locked?.grouping && <Choice label="Groups" disabled={disabled} options={GROUP_OPTIONS}
        value={settings.grouping ?? (settings.tableOrder === "first-reference" ? "none" : "cases-first")}
        onChange={(grouping) => onChange({ grouping })} />}
      {!locked?.tableOrder && <Choice label="Order" value={settings.tableOrder} disabled={disabled}
        options={settings.tableOrder === "custom" ? ORDER_OPTIONS : ORDER_OPTIONS.filter(({ value }) => value !== "custom")}
        onChange={(tableOrder) => onChange({ tableOrder })} />}
    </div>}
  </fieldset>;
}

/** Integer input that preserves un-committed typing until it forms a valid number in `[min, max]`. */
function BoundedIntInput({ value, min, max, onValue, ...props }: Omit<React.ComponentProps<typeof Input>, "value" | "onChange" | "type" | "min" | "max"> & {
  value: number; min: number; max?: number; onValue: (next: number) => void;
}) {
  const [typed, setTyped] = useState<string>();
  return <Input type="number" min={min} max={max} inputMode="numeric" value={typed ?? String(value)}
    onBlur={() => setTyped(undefined)} onChange={(event) => {
      const text = event.target.value, count = Number(text); setTyped(text);
      if (text.trim() && Number.isSafeInteger(count) && count >= min && (max === undefined || count <= max) && count !== value)
        onValue(count);
    }} {...props} />;
}

/** What the index gives, how it groups and orders the authorities, how the tabs are numbered, and how each tab
 *  opens. A tab of its own is named at its row in Sources. A number being typed is kept as typed until it is one. */
export function IndexFields({ settings, disabled, onChange, own = false }: {
  settings: Settings; disabled?: boolean; onChange: (patch: Partial<Settings>) => void;
  /** The index is the user's own PDF: what it lists is not asked. */
  own?: boolean;
}) {
  // The Federal Court's index links each authority from a source column of its own.
  const federal = !!authoritiesProfile(settings.profileId).requirements?.federalFormatting;
  return <fieldset className="grid min-w-0 gap-4" disabled={disabled}>
    <legend className="sr-only">Index</legend>
    <ArrangementChoices settings={settings} disabled={disabled} onChange={onChange} />
    <div className="grid grid-cols-3 gap-3">
      <Choice label="Tab numbering" value={settings.tabStyle} options={TAB_STYLES} disabled={disabled}
        onChange={(tabStyle) => onChange({ tabStyle })} />
      <label className={LABEL}>Starts at
        <BoundedIntInput min={1} max={10_000} value={settings.tabStart ?? 1} className={FIELD}
          onValue={(tabStart) => onChange({ tabStart })} /></label>
      <label className={LABEL}>Prefix
        <Input value={settings.tabPrefix ?? "Tab "} maxLength={80} className={FIELD}
          onChange={(event) => onChange({ tabPrefix: event.target.value })} /></label>
    </div>
    <div className="grid grid-cols-2 gap-3">
      {!own && <Choice label="Beside each authority" value={settings.indexShows ?? "tabs"} disabled={disabled}
        options={[{ value: "tabs", label: "Its tab" }, { value: "tabs-and-pages", label: "Its tab and book pages" }]}
        onChange={(indexShows) => onChange({ indexShows })} />}
      <Choice label="Bookmarks under each tab" value={settings.bookmarks ?? "highlights"} disabled={disabled}
        options={[{ value: "highlights", label: "Highlighted passages" }, { value: "headings", label: "The source’s own headings" }]}
        onChange={(bookmarks) => onChange({ bookmarks })} />
    </div>
    <div className="grid gap-1">
      {!own && !federal && <Check label="Link each citation to the authority online" checked={settings.indexLinks ?? false}
        onChange={(indexLinks) => onChange({ indexLinks })} />}
      <Check label="A TAB page before each authority" checked={settings.tabPages ?? true} onChange={(tabPages) => onChange({ tabPages })} />
      <Check label="Start each on a right-hand page" checked={settings.rightHandStarts ?? true}
        onChange={(rightHandStarts) => onChange({ rightHandStarts })} />
    </div>
  </fieldset>;
}

/** Whether the book has each case, statute and other source whole or as an excerpt. A Federal Court book on paper
 *  has a decision on a free public database as the court's extract unless excerpts are chosen, or the decision is
 *  chosen whole. */
const caseCopyOptions = (federalPaper: boolean): ReadonlyArray<CardOption<NonNullable<AuthoritiesBuildSettings["caseCopy"]>>> => [
  { value: "whole", label: "Whole", detail: `Includes each case in full.${federalPaper
    ? " Note: A Federal Court book on paper includes a decision on a free public database as an excerpt (Federal Courts Rules, r 70(2.1))." : ""}` },
  { value: "excerpt", label: "Excerpts", detail: "Includes the pages of each case that your brief cites." },
];
const LEGISLATION_COPY_OPTIONS: ReadonlyArray<CardOption<NonNullable<AuthoritiesBuildSettings["legislationCopy"]>>> = [
  { value: "length", label: "By length", detail: `Includes statutes over ${STATUTE_EXCERPT_PAGES} pages as excerpts.` },
  { value: "whole", label: "Whole", detail: "Includes each statute in full." },
  { value: "excerpt", label: "Excerpts", detail: "Include the cited provisions only" },
];
const OTHER_COPY_OPTIONS: ReadonlyArray<CardOption<NonNullable<AuthoritiesBuildSettings["otherCopy"]>>> = [
  { value: "whole", label: "Whole" },
  { value: "excerpt", label: "Excerpts" },
];
/** A sample case of eight pages, cited at a paragraph on page 5 whose paragraph before begins on page 4: whole, or
 *  as the excerpt the settings make of it, the pages left out faded; its link atop its first page where printed. */
function ExcerptSample({ settings }: { settings: Settings }) {
  const { paragraphs, pages, firstPage } = excerptContext(settings), excerpt = settings.caseCopy === "excerpt";
  const kept = Array.from({ length: 8 }, (_, index) => !excerpt || Math.abs(index - 4) <= pages ||
    index === 3 && paragraphs > 0 || index === 0 && firstPage);
  const shown = kept.flatMap((keep, index) => keep ? [index + 1] : []);
  return <div role="img" aria-label={`A sample case of eight pages, cited at a paragraph on page 5${excerpt
    ? `, as an excerpt of page${shown.length > 1 ? "s" : ""} ${shown.join(", ")}` : ", in full"}`} className="m-auto grid w-full max-w-[34rem] grid-cols-4 gap-3">
    {kept.map((keep, index) => <div key={index} className="grid gap-1 text-center">
      <div className={cn("relative flex aspect-[8.5/11] flex-col gap-[5%] bg-white px-[12%] py-[14%] shadow-[0_1px_3px_rgb(0_0_0/.15)]",
        !keep && "opacity-25")}>
        {!index && settings.caseLinks && <span className="absolute inset-x-[12%] top-[5%] h-[2.5%] rounded-sm bg-blue-600" />}
        {!index && <span className="mx-auto mb-[5%] h-[4%] w-3/4 shrink-0 rounded-sm bg-gray-700" />}
        {Array.from({ length: index ? 9 : 7 }, (_, line) => <span key={line} className="h-[3%] shrink-0 rounded-sm bg-gray-300"
          style={index === 4 && line >= 2 && line <= 4 ? { boxShadow: `0 0 0 0.25rem ${YELLOW}` } : undefined} />)}
      </div>
      <span className="text-xs tabular-nums text-gray-600">{index + 1}</span>
    </div>)}
  </div>;
}
/** A count of the context an excerpt keeps, as a card holding its number. A number being typed is kept as typed
 *  until it is one. */
function ContextCount({ label, detail, value, disabled, onChange }: {
  label: string; detail: string; value: number; disabled?: boolean; onChange: (value: number) => void;
}) {
  return <FileCard label={label} detail={detail} disabled={disabled} action={<BoundedIntInput min={0} aria-label={label}
    value={value} disabled={disabled} onValue={onChange} className="h-8 w-16 border-gray-300 text-sm md:text-sm" />} />;
}

/** Each authority's pages in the book: whole or excerpts by kind, what an excerpt keeps, and each case's link
 *  printed atop it, beside a sample case. A row in Sources can still take a case whole or as an excerpt. */
export function PagesStep({ settings, disabled, onChange }: {
  settings: Settings; disabled?: boolean; onChange: (patch: Partial<Settings>) => void;
}) {
  const { paragraphs, pages, firstPage } = excerptContext(settings), links = settings.caseLinks ?? false;
  const historyOwnTab = (settings.subsequentHistory ?? "include") === "include";
  return <FrontLayout preview={<Preview label="Preview of a case in the book"><div className="flex min-h-0 flex-1 p-4">
    <ExcerptSample settings={settings} /></div></Preview>}>
    <OptionCards legend="Cases" value={settings.caseCopy ?? "whole"} columns disabled={disabled}
      options={caseCopyOptions(federalPaperBook(settings))} onChange={(caseCopy) => onChange({ caseCopy })} />
    <OptionCard type="checkbox" checked={historyOwnTab} disabled={disabled}
      onChange={() => onChange({ subsequentHistory: historyOwnTab ? "omit" : "include" })}
      label="Give a case’s later history its own tab" />
    <OptionCards legend="Legislation" value={settings.legislationCopy ?? "length"} columns={3} disabled={disabled}
      options={LEGISLATION_COPY_OPTIONS} onChange={(legislationCopy) => onChange({ legislationCopy })} />
    <OptionCards legend="Other sources" value={settings.otherCopy ?? "whole"} columns disabled={disabled}
      options={OTHER_COPY_OPTIONS} onChange={(otherCopy) => onChange({ otherCopy })} />
    {/* A row may go in as an excerpt whatever the book's choice, so the context is offered either way. */}
    <fieldset disabled={disabled}>
      <legend className="mb-1.5 text-[0.8125rem] font-medium text-gray-700">Excerpts</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        <ContextCount label="Pages of context" value={pages} disabled={disabled}
          detail="This number controls the amount of pages of context that surround the excerpted page."
          onChange={(contextPages) => onChange({ contextPages })} />
        <ContextCount label="Paragraphs of context" value={paragraphs} disabled={disabled}
          detail="This number controls the amount of paragraphs of context that surround the excerpted paragraph."
          onChange={(contextParagraphs) => onChange({ contextParagraphs })} />
        <OptionCard type="checkbox" checked={firstPage} disabled={disabled} onChange={() => onChange({ excerptFirstPage: !firstPage })}
          label="Include the first page" />
      </div>
    </fieldset>
    <OptionCard type="checkbox" checked={links} disabled={disabled} onChange={() => onChange({ caseLinks: !links })}
      label="Print source's link in header" />
  </FrontLayout>;
}

export function Choice<T extends string>({ label, value, options, onChange, disabled, placeholder = null }: {
  label: string; value: T | ""; options: ReadonlyArray<{ value: T; label: string }>; onChange: (value: T) => void;
  disabled?: boolean; placeholder?: string | null;
}) {
  return <label className={LABEL}>{label}
    <ModalSelect id={`authorities-${label.toLowerCase().replaceAll(" ", "-")}`} value={value} disabled={disabled}
      placeholder={placeholder} className="mt-1" options={options} onChange={(next) => next && onChange(next as T)} />
  </label>;
}

/** The changes to the draft that the cover and settings chosen here make, in the order they apply. */
export function frontActions(state: AuthoritiesProduct["state"], cover: AuthoritiesCover,
  settings: Partial<Settings>): AuthoritiesAction[] {
  const changed = changedSettings(state, settings);
  const saved = savedCover(cover);
  return [...Object.keys(changed).length ? [{ type: "set-settings", settings: changed } as const] : [],
    ...canonicalJson(saved) !== canonicalJson(state.cover)
      ? [{ type: "set-cover", cover: saved } as const] : []];
}

/** The steps as the workspace's own tabs: one fixed line, so nothing under it moves. */
export function StepTabs({ steps, at, disabled, onStep }: {
  steps: readonly string[]; at: number; disabled?: boolean; onStep: (index: number) => void;
}) {
  return <ol aria-label="Steps" className="mb-4 grid h-9 shrink-0 auto-cols-fr grid-flow-col border-b border-gray-200 text-sm">
    {steps.map((label, index) => <li key={label} className="min-w-0">
      <button type="button" aria-current={index === at ? "step" : undefined} disabled={disabled} onClick={() => onStep(index)}
        className="-mb-px h-full w-full truncate border-b-2 border-transparent px-2 font-medium text-gray-500 outline-none hover:text-gray-900 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-600 aria-[current=step]:border-accent-700 aria-[current=step]:text-gray-950">
        {label}</button></li>)}
  </ol>;
}

const FRONT_STEPS = ["Cover", "Index", "Pages"] as const;
const FRONT_SLOTS = ["cover", "index"] as const;
/** The court, the cover and the index at Build: the import's own Cover and Index steps, the book's front
 *  beside them, saved together. The footer says what a new court changes. */
export function BookFrontModal({ host, draft, busy, step: first, jurisdictionOrder, pdfs, onClose, onActions, onOwn }: {
  host: AuthoritiesHost; draft: AuthoritiesProduct; busy: boolean; step: typeof FRONT_STEPS[number];
  jurisdictionOrder: string[]; pdfs: OwnPdfs; onClose: () => void; onActions: (actions: AuthoritiesAction[]) => void;
  /** Adds a PDF chosen here as the cover or the index, once the other changes are saved. */
  onOwn: (slot: FrontSlot, chosen: AuthoritiesFile) => void;
}) {
  const before = draft.state, manual = before.import.kind === "manual";
  const [at, setAt] = useState<number>(FRONT_STEPS.indexOf(first));
  const [profileId, setProfileId] = useState(before.settings.profileId);
  const [edited, setEdited] = useState<AuthoritiesCover>();
  const [settings, setSettings] = useState<Partial<Settings>>({});
  // Each page as the draft has it, generated or the user's own, until chosen otherwise here.
  const [own, setOwn] = useState<Record<FrontSlot, OwnFront>>(() =>
    ({ cover: { own: !!before.bookParts.cover }, index: { own: !!before.bookParts.index } }));
  // The draft as the court chosen here leaves it, then the cover and settings changed here.
  const court = applyCourtProfile(before, profileId);
  const cover = edited ?? court.cover;
  useFilingContact(host, cover, profileId, (change) => setEdited((current) => change(current ?? applyCourtProfile(before, profileId).cover)));
  const shown = { ...court.settings, ...settings };
  const chosen = FRONT_SLOTS.flatMap((slot) => own[slot].own && own[slot].chosen ? [[slot, own[slot].chosen!] as const] : []);
  const actions: AuthoritiesAction[] = [...profileId === before.settings.profileId ? [] : [{ type: "set-profile", profileId } as const],
    ...frontActions(court, cover, settings),
    // A page set back to Generated lets its own PDF go.
    ...FRONT_SLOTS.flatMap((slot) => !own[slot].own && before.bookParts[slot] ? [{ type: "clear-book-part", slot } as const] : [])];
  // At Build the draft's authorities are known, so its own index is drawn, every page of it.
  const front = draft;
  const preview = previewActions(front.state, profileId, shown, cover, PREVIEW_KEYS);
  const save = () => {
    onActions(actions); chosen.forEach(([slot, file]) => onOwn(slot, file)); onClose();
    if (coverForm(profileId) === "alberta" && cover.contact) void host.filingContact?.save(savedCover(cover).contact!)
      .catch(() => undefined);
  };
  const patchSettings = (patch: Partial<Settings>) => setSettings((current) => ({ ...current, ...patch }));
  const patchOwn = (slot: FrontSlot, value: OwnFront) => setOwn((current) => ({ ...current, [slot]: value }));
  const step = FRONT_STEPS[at];
  const courtField = <AuthoritiesCourtField value={profileId} preferredKeys={jurisdictionOrder} disabled={busy} bookOnly={manual}
    onChange={(next) => { setProfileId(next); setSettings({}); }} />;
  return <Modal open onClose={onClose} breadcrumbs={["Book"]} size="2xl"
    className="h-[min(54rem,calc(100dvh-2rem))] max-w-6xl" bodyClassName="pb-4 lg:overflow-hidden"
    footerStatus={<p role="status" className="mr-auto min-w-0 flex-1 text-sm text-gray-700">
      {profileId === before.settings.profileId ? "" : courtChange(before, court)}</p>}
    secondaryAction={{ label: "Cancel", onClick: onClose }}
    primaryAction={{ label: "Save", disabled: busy || !actions.length && !chosen.length, onClick: save }}>
    <StepTabs steps={FRONT_STEPS} at={at} disabled={busy} onStep={setAt} />
    {step === "Cover" ? <FrontStep slot="cover" host={host} draft={front} actions={preview} value={own.cover} pdfs={pdfs}
      disabled={busy} onChange={(value) => patchOwn("cover", value)} court={courtField}>
      <CoverFields cover={cover} profileId={profileId} settings={shown} disabled={busy} onCover={setEdited} court={courtField}
        onSettings={patchSettings} />
    </FrontStep>
    : step === "Pages" ? <PagesStep settings={shown} disabled={busy} onChange={patchSettings} />
    : <FrontStep slot="index" host={host} draft={front} actions={preview} value={own.index} pdfs={pdfs} disabled={busy}
      onChange={(value) => patchOwn("index", value)} own={<IndexFields own settings={shown} disabled={busy} onChange={patchSettings} />}>
      <IndexFields settings={shown} disabled={busy} onChange={patchSettings} />
    </FrontStep>}
  </Modal>;
}

/** Options on the left, each in its own scroll, and the preview on the right; one above the other
 *  where the window is narrow. */
export function FrontLayout({ preview, children }: { preview: ReactNode; children: ReactNode }) {
  return <div className="grid min-h-0 flex-1 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
    <div className="@container/front grid min-w-0 content-start gap-5 p-1 lg:min-h-0 lg:overflow-y-auto">{children}</div>
    <div className="h-[28rem] min-w-0 lg:h-auto lg:min-h-0 [&>section]:h-full">{preview}</div>
  </div>;
}

/** An Alberta cover without a contact starts from the one kept for the user. */
export function useFilingContact(host: AuthoritiesHost, cover: AuthoritiesCover, profileId: AuthoritiesProfileId,
  setCover: (change: (cover: AuthoritiesCover) => AuthoritiesCover) => void) {
  const alberta = coverForm(profileId) === "alberta";
  const blank = !Object.values(cover.contact ?? {}).some((value) => value.trim());
  useEffect(() => {
    if (!alberta || !blank || !host.filingContact) return;
    let active = true;
    void host.filingContact.get().then((contact) => {
      if (active && Object.values(contact).some((value) => value.trim()))
        setCover((current) => Object.values(current.contact ?? {}).some((value) => value.trim()) ? current : { ...current, contact });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [alberta, host]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Whether a step's page is the user's own PDF, and the PDF chosen here that the draft takes on saving. */
export type OwnFront = { own: boolean; chosen?: AuthoritiesFile };
/** How a step reaches the user's own PDFs: the picker, the Library, and the PDF the draft keeps. */
export type OwnPdfs = {
  /** Whether a PDF of the user's own can be added here at all; without it, the step is the generated page alone. */
  attach: boolean;
  /** Asks for one PDF; without it, a file input does. */
  choose?: () => Promise<AuthoritiesFile | undefined>;
  library?: { label: string; open: (slot: FrontSlot) => void };
  kept?: (slot: FrontSlot) => KeptPdf | undefined;
  /** The kept PDF's bytes, for the preview. */
  read?: (role: string) => Promise<Blob>;
  relink?: (role: string) => void;
};
type KeptPdf = { filename: string; role: string; issue?: "denied" | "unavailable" };
const NAME: Record<FrontSlot, string> = { cover: "cover", index: "index" };

/** A step's first choice: the page made here, or a PDF of the user's own in its place. The own PDF's
 *  card holds what the step's menu used to: its upload, the Library, and access to it again. */
/** The Cover or Index step: its fields, or a PDF of the user's own, beside the page it makes. The cover's own PDF
 *  still asks for the court. */
export function FrontStep({ slot, host, draft, actions, value, pdfs, disabled, onChange, court, own, children }: {
  slot: FrontSlot; host: AuthoritiesHost; draft?: AuthoritiesProduct; actions: AuthoritiesAction[]; value: OwnFront;
  pdfs: OwnPdfs; disabled?: boolean; onChange: (value: OwnFront) => void; court?: ReactNode; own?: ReactNode; children: ReactNode;
}) {
  return <FrontLayout preview={<FrontSourcePreview slot={slot} value={value} pdfs={pdfs} generated={<FrontPreview host={host}
    draft={draft} actions={actions} part={slot} label={slot === "cover" ? "Cover" : "Index"} />} />}>
    <FrontSource slot={slot} value={value} pdfs={pdfs} disabled={disabled} onChange={onChange}
      own={court ? <div className="grid grid-cols-2 gap-3"><div className="min-w-0">{court}</div></div> : own}>{children}</FrontSource>
  </FrontLayout>;
}

const frontSourceDetail = (value: OwnFront, kept: KeptPdf | undefined, name: string) =>
  value.chosen ? "Added to the book when you save."
    : kept?.issue === "denied" ? "File access was denied. Allow access to use it."
    : kept?.issue === "unavailable" ? "This PDF is unavailable. Upload it again."
    : kept ? `The book's ${name} now.` : "";

function FrontSourceActions({ slot, value, kept, pdfs, disabled, onChange }: {
  slot: FrontSlot; value: OwnFront; kept?: KeptPdf; pdfs: OwnPdfs; disabled?: boolean;
  onChange: (value: OwnFront) => void;
}) {
  const name = NAME[slot], label = value.chosen || kept ? "Replace" : "Upload";
  const control = "h-8 shrink-0 gap-1.5 border-gray-300 px-2.5 text-[0.8125rem] font-medium text-gray-800 [&_svg]:size-3.5";
  const choose = async () => { const chosen = await pdfs.choose?.(); if (chosen) onChange({ own: true, chosen }); };
  return <span className="flex items-center gap-1.5">
    {kept?.issue === "denied" && !value.chosen && pdfs.relink && <Button type="button" variant="outline" className={control}
      disabled={disabled} onClick={() => pdfs.relink!(kept.role)}>Allow file access</Button>}
    {pdfs.choose ? <Button type="button" variant="outline" className={control} disabled={disabled}
      aria-label={`${label} the ${name} PDF`} onClick={() => void choose()}><Upload />{label}</Button>
      : <FileInputButton multiple={false} disabled={!!disabled} label={label} ariaLabel={`${label} the ${name} PDF`}
        accept=".pdf,application/pdf" variant="outline" compact icon={<Upload />} className={control}
        onFiles={([file]) => file && onChange({ own: true, chosen: { file } })} />}
    {pdfs.library && <Button type="button" variant="outline" className={control} disabled={disabled}
      onClick={() => pdfs.library!.open(slot)}><FolderSearch />{pdfs.library.label}</Button>}
  </span>;
}

function FrontSource({ slot, value, pdfs, disabled, onChange, children, own }: {
  slot: FrontSlot; value: OwnFront; pdfs: OwnPdfs; disabled?: boolean; onChange: (value: OwnFront) => void;
  /** The step's fields for a generated page. */
  children: ReactNode;
  /** What the step still asks with a PDF of the user's own. */
  own?: ReactNode;
}) {
  const kept = pdfs.kept?.(slot);
  if (!pdfs.attach && !kept) return children;
  return <>
    <OptionCards legend={slot === "cover" ? "Cover" : "Index"} columns value={value.own ? "own" : "generated"} disabled={disabled}
      options={[{ value: "generated", label: "Generated" },
        { value: "own", label: "Your own PDF" }]}
      onChange={(choice) => onChange({ ...value, own: choice === "own" })} />
    {value.own ? <>
      <FileCard disabled={disabled}
        label={value.chosen?.file.name ?? kept?.filename ?? "Not added yet"} detail={frontSourceDetail(value, kept, NAME[slot])}
        action={<FrontSourceActions slot={slot} value={value} kept={kept} pdfs={pdfs} disabled={disabled} onChange={onChange} />} />
      {own}
    </> : children}
  </>;
}

/** The preview beside a step: the page made here, or the first page of the user's own PDF. */
function FrontSourcePreview({ slot, value, pdfs, generated }: {
  slot: FrontSlot; value: OwnFront; pdfs: OwnPdfs; generated: ReactNode;
}) {
  const kept = pdfs.kept?.(slot), source = value.chosen?.file ?? (kept && !kept.issue ? kept.role : undefined);
  const [bytes, setBytes] = useState<{ source: File | string; bytes: Uint8Array }>();
  useEffect(() => {
    if (!value.own || !source || bytes?.source === source) return;
    let active = true;
    void (typeof source === "string" ? pdfs.read?.(source) : Promise.resolve(source))?.then((blob) => blob.arrayBuffer())
      .then((buffer) => { if (active) setBytes({ source, bytes: new Uint8Array(buffer) }); }).catch(() => undefined);
    return () => { active = false; };
  }, [value.own, source]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!value.own) return generated;
  const label = `Your ${NAME[slot]}`;
  return <Preview label={`Preview: ${label}`}>
    {source ? <PagesPreview bytes={bytes?.source === source ? bytes.bytes : undefined} pages={slot === "cover" ? "first" : "all"}
      label={label} keep={`own:${slot}`} />
      : <p className="m-auto p-6 text-center text-sm text-gray-600">Your PDF shows here.</p>}
  </Preview>;
}
