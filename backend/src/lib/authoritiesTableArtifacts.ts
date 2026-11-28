import type { AuthoritiesOutputRole } from "mike/shared/authorities-contract.d.ts";
import {
  authoritySourceUrl,
  type AttachedAuthoritySource,
  type AuthoritiesDraft,
  type AuthorityIdentity,
} from "./authoritiesDomain";
import { locatorLabel } from "./authoritiesCore";
import type { BookPart } from "mike/shared/engine-types/BookPart";
import { sha256 } from "./hash";
import type { DocxAuthorityMark } from "mike/shared/engine-types/DocxAuthorityMark";
import { structureNative } from "./structureNative";
import type { WorkProductBuildReceipt } from "./workProduct";
import { authorityCitation, authorityCitations, authorityProcedure, tabNumber, tabReference } from "mike/shared/authorities-order.mjs";
import { filingLinkUrl } from "./authoritiesFinalPdf";
import { authorityTabbed, freeDatabaseCase } from "mike/shared/authorities-sources.mjs";

/** Word's sort of a table's entries (ICU's root collation, as the engine's table of authorities sorts them). */
const entryOrder = new Intl.Collator("en", { numeric: false }).compare;

// A draft's citations by authority, read once per draft: a book of 120 authorities read every unit of the brief for each.
const citedIn = new WeakMap<object, ReturnType<typeof authorityCitations>>();
export const citedOf = (draft: Parameters<typeof authorityCitations>[0]) =>
  citedIn.get(draft) ?? citedIn.set(draft, authorityCitations(draft)).get(draft)!;

type BareArtifact = {
  role: AuthoritiesOutputRole;
  filename: string;
  mimeType: string;
  bytes: Buffer;
  sha256: string;
  pageCount: number | null;
  receipt?: WorkProductBuildReceipt;
};

export type Entry = {
  authority: AuthorityIdentity;
  name: string;
  /** How many of the name's first characters are italic: its style of cause or title. */
  italic: number;
  citedAt: string;
  tab: string;
  sourceUrl: string | null;
};

export type Group = { label: string; entries: Entry[] };

export function artifact(
  role: AuthoritiesOutputRole, filename: string, mimeType: string,
  bytes: Buffer, pageCount: number | null,
): BareArtifact {
  return { role, filename, mimeType, bytes, sha256: sha256(bytes), pageCount };
}

function citedPages(draft: AuthoritiesDraft, authorityId: string) {
  return [...new Set(draft.units.flatMap((unit) => unit.occurrenceIds.some((id) =>
    draft.occurrences[id]?.authorityId === authorityId) ? unit.pageNumbers : []))]
    .sort((left, right) => left - right).join(", ");
}

function citedPinpoints(draft: AuthoritiesDraft, authorityId: string) {
  const labels = Object.values(draft.occurrences).flatMap((occurrence) =>
    occurrence.authorityId === authorityId ? occurrence.pinpoints.map(({ kind, text }) =>
      locatorLabel(kind, text)) : []);
  return [...new Set(labels)].join(", ");
}

function citedAt(draft: AuthoritiesDraft, authorityId: string) {
  const pages = citedPages(draft, authorityId), pinpoints = citedPinpoints(draft, authorityId);
  const value = draft.settings.tableLocation === "pages" ? pages
    : draft.settings.tableLocation === "pinpoints" ? pinpoints
      : [pages, pinpoints].filter(Boolean).join("; ");
  return value || "—";
}

export function authoritySourceLink(authority: AuthorityIdentity) {
  const value = authoritySourceUrl(authority);
  if (!value) return null;
  // Same canonicalization every other legal link gets: the Decisia iframe and
  // mobile parameters without which the document text never renders, the
  // CanLII PDF and Justice Laws path rewrites, and the pinpoint anchor when
  // the authority cites exactly one.
  const [locator] = authority.locators;
  const only = authority.locators.length === 1 && locator &&
    ["paragraph", "page", "section"].includes(locator.kind)
    ? structureNative().sourceAnchor(value, locator.kind, [locator.label])[0] ?? undefined
    : undefined;
  return structureNative().sourceUrl(value, only);
}

export function freePublicDatabaseReference(authority: AuthorityIdentity) {
  const value = freeDatabaseCase(authority) && authoritySourceLink(authority);
  return value ? { url: value, host: new URL(value).hostname.toLowerCase().replace(/\.+$/u, "") } : null;
}

export function groupedEntries(draft: AuthoritiesDraft, purpose: "table" | "book") {
  const planned = authorityProcedure(draft);
  const entry = ({ id, tab }: typeof planned[number]): Entry => {
    const authority = draft.authorities[id], { text, italic } = authorityCitation(draft, authority, citedOf(draft));
    return {
      authority, name: text, italic, citedAt: citedAt(draft, authority.id),
      tab, sourceUrl: authoritySourceLink(authority),
    };
  };
  // A table in alphabetical order lists each group as Word sorts the brief's table: by the full citation.
  const alphabetical = purpose === "table" && draft.settings.tableOrder !== "first-reference";
  return [...new Set(planned.map(({ group }) => group))].map((label): Group => {
    const entries = planned.filter(({ group }) => group === label).map(entry);
    return { label, entries: alphabetical ? entries.sort((left, right) => entryOrder(left.name, right.name)) : entries };
  });
}

/** The table of authorities as its own Word document, read as the table in a Word brief reads: a plain
 *  bold heading, each group under a bold heading of its own, and each authority in full, its style of
 *  cause in italics and its link (when it has one) on the citation itself, then after a dotted leader
 *  the pages it is cited on (a PDF brief's) and its tab. A Court of Appeal table numbers each authority
 *  in the order the brief first cites it, its link printed beneath it for a reader on paper. */
export async function tableArtifact(groups: Group[], filename: string, subtitle: string,
  settings: AuthoritiesDraft["settings"], tabs: boolean) {
  const linked = settings.tableDelivery === "linked-append", ruled = settings.tableDelivery === "ruled-append";
  const { AlignmentType, BorderStyle, Document, ExternalHyperlink, LeaderType, Packer, Paragraph, ShadingType, Tab, Table,
    TableCell, TableLayoutType, TableRow, TabStopType, TextRun, WidthType } = await import("docx");
  const heading = (text: string) => new Paragraph({
    keepNext: true, spacing: { before: 240, after: 120 },
    children: [new TextRun({ text, bold: true })],
  });
  const citation = ({ name, italic, sourceUrl }: Entry) => {
    const runs = [name.slice(0, italic), name.slice(italic)].flatMap((text, index) => text
      ? [new TextRun({ text, italics: !index })] : []);
    return sourceUrl ? [new ExternalHyperlink({ link: sourceUrl, children: runs })] : runs;
  };
  // Where an authority is cited is known for a PDF brief (its pages), never for a Word one (Word lays
  // it out): that column goes when no entry has it.
  const hasCitedAt = groups.some(({ entries }) => entries.some(({ citedAt }) => citedAt && citedAt !== "—"));
  const width = 9360, stops = [
    ...hasCitedAt ? [{ type: TabStopType.RIGHT, position: tabs ? width - 1100 : width, leader: LeaderType.DOT }] : [],
    ...tabs ? [{ type: TabStopType.RIGHT, position: width, leader: hasCitedAt ? LeaderType.NONE : LeaderType.DOT }] : [],
  ];
  const children: Array<InstanceType<typeof Paragraph> | InstanceType<typeof Table>> = [heading(linked ? "TABLE OF AUTHORITIES" : "Table of Authorities"),
    ...(linked || !subtitle ? [] : [new Paragraph({ children: [new TextRun({ text: subtitle, italics: true })] })])];
  if (!groups.length) children.push(new Paragraph("No authorities."));
  // The ruled table, as court filings set it out: the tab, the authority and where it is cited, under
  // a header row Word repeats on each page, each group under a row of its own.
  else if (ruled) {
    const columns = [...tabs ? [864] : [], width - (tabs ? 864 : 0) - (hasCitedAt ? 1872 : 0), ...hasCitedAt ? [1872] : []];
    const cell = (runs: Array<InstanceType<typeof TextRun> | InstanceType<typeof ExternalHyperlink>>, column: number,
      { center = false, header = false, span = 1 } = {}) => new TableCell({
      width: { size: columns[column], type: WidthType.DXA },
      columnSpan: span, ...header && { shading: { type: ShadingType.CLEAR, color: "auto", fill: "D9D9D9" } },
      children: [new Paragraph({
        alignment: center ? AlignmentType.CENTER : AlignmentType.LEFT, keepNext: span > 1,
        spacing: { before: 40, after: 40 }, children: runs,
      })],
    });
    const line = { style: BorderStyle.SINGLE, size: 4, color: "auto" };
    const heads = [...tabs ? ["Tab"] : [], "Authority", ...hasCitedAt ? [{
      pages: "Cited at page(s)", pinpoints: "Pinpoint(s)",
      combined: "Cited at",
    }[settings.tableLocation]] : []];
    children.push(new Table({
      width: { size: width, type: WidthType.DXA }, columnWidths: columns, layout: TableLayoutType.FIXED,
      margins: { top: 29, bottom: 29, left: 108, right: 108 },
      borders: { top: line, bottom: line, left: line, right: line, insideHorizontal: line, insideVertical: line },
      rows: [new TableRow({
        tableHeader: true, cantSplit: true, children: heads.map((text, index) =>
          cell([new TextRun({ text, bold: true })], index, { center: tabs && !index, header: true })),
      }),
      ...groups.flatMap((group) => [
        ...groups.length > 1 ? [new TableRow({
          cantSplit: true, children: [cell([new TextRun({ text: group.label, bold: true })], 0,
            { span: columns.length })],
        })] : [],
        ...group.entries.map((entry) => new TableRow({
          cantSplit: true, children: [
            ...tabs ? [cell([new TextRun(tabNumber(settings, entry.tab))], 0, { center: true })] : [],
            cell(citation(entry), tabs ? 1 : 0),
            ...hasCitedAt ? [cell([new TextRun(entry.citedAt === "—" ? "" : entry.citedAt)], columns.length - 1)] : []],
        })),
      ])],
    }), new Paragraph(""));
  } else if (linked) groups.flatMap(({ entries }) => entries).forEach((entry, index) => {
    children.push(new Paragraph({
      spacing: { after: 120 }, children: [new TextRun(`${index + 1}. `), ...citation(entry),
        ...entry.sourceUrl ? [new TextRun({ break: 1 }), new ExternalHyperlink({
          link: entry.sourceUrl,
          children: [new TextRun({ text: entry.sourceUrl, style: "Hyperlink" })],
        })] : []],
    }));
  });
  else for (const group of groups) {
    children.push(heading(group.label));
    for (const entry of group.entries) children.push(new Paragraph({
      tabStops: stops, spacing: { after: 80 },
      // The citation wraps short of the pages and the tab.
      indent: { left: 220, hanging: 220, right: stops.length ? width - stops[0].position + 720 : 0 },
      children: [...citation(entry), ...hasCitedAt ? [new TextRun({ children: [new Tab(), entry.citedAt === "—" ? "" : entry.citedAt] })] : [],
        ...tabs ? [new TextRun({ children: [new Tab(), entry.tab] })] : []],
    }));
  }
  const document = new Document({
    creator: "Beaver", title: "Table of Authorities",
    description: "Legal authorities",
    styles: { default: { document: { run: { font: "Times New Roman", size: 24, color: "000000" } } } },
    // Letter paper, as Canadian courts file.
    sections: [{
      properties: {
        page: {
          size: { width: 12240, height: 15840 }, margin: {
            top: 1440, right: 1440, bottom: 1440, left: 1440,
          },
        },
      }, children,
    }],
  });
  const bytes = await Packer.toBuffer(document);
  return artifact("table", filename, "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    bytes, null);
}

/** Where a citation's tab reference goes: after the short form the brief defines right after it
 *  ("… 2012 SCC 47 [Mabior] [Tab 3]"), whether or not the citation's span takes that bracket in. */
function afterShortForm(text: string, end: number) {
  const bracket = /^ ?\[[^[\]\n]{1,60}\]/u.exec(text.slice(end))?.[0];
  return bracket && !/^ ?\[(?:\d|Tab\b)/u.test(bracket) ? end + bracket.length : end;
}

function nativeMark(draft: AuthoritiesDraft, authority: AuthorityIdentity,
  unitId: string, offset: number): DocxAuthorityMark {
  const citation = authority.citation.trim();
  const shortName = (authority.displayName ?? authority.name ?? citation).trim();
  const { text: longName, italic } = authorityCitation(draft, authority, citedOf(draft));
  return {
    unitId, offset, longName, italic, shortName: shortName || citation,
    category: authority.kind === "case" ? 1 : authority.kind === "legislation" ? 2
      : authority.kind === "commentary" ? 5 : 3,
  };
}

export async function documentArtifact(draft: AuthoritiesDraft, groups: Group[], filename: string,
  bytes: Uint8Array, finalLinks = false) {
  if (!bytes.byteLength) throw new Error("The imported Word document is unavailable.");
  const seen = new Set<string>();
  const tabs = new Map(groups.flatMap(({ entries }) => entries.map(({ authority, tab }) => [authority.id, tab])));
  const marks = draft.units.flatMap((unit) => unit.occurrenceIds.flatMap((id) => {
    const occurrence = draft.occurrences[id], authority = occurrence?.authorityId
      ? draft.authorities[occurrence.authorityId] : null;
    const key = authority && `${unit.id}\0${occurrence.end}\0${authority.id}`;
    if (!authority || !authorityTabbed(draft, authority) || !key || seen.has(key)) return [];
    seen.add(key);
    const tab = tabs.get(authority.id)!;
    // A linked tab needs its reference to click, even where none was chosen.
    const suffix = tabReference(draft.settings, tab) ?? (finalLinks && draft.settings.linkTabs ? `[${tab}]` : null);
    return [{
      ...nativeMark(draft, authority, unit.id, afterShortForm(unit.text, occurrence.end)),
      mark: draft.insertIntoDocument, authorityId: authority.id,
      ...(suffix && {
        suffix: ` ${suffix}`,
        ...(finalLinks && draft.settings.linkTabs && { tabUrl: filingLinkUrl("tab", occurrence.id) }),
      }),
      ...(finalLinks && draft.settings.linkPinpoints && occurrence.pinpointSpan && authority.source.kind === "attached" && {
        pinpointLink: {
          start: occurrence.pinpointSpan.start, end: occurrence.pinpointSpan.end,
          url: filingLinkUrl("pinpoint", occurrence.id),
        },
      }),
    }];
  }));
  // A ruled table gives each authority's tab when there is a book to find it in.
  const linked = groups.flatMap(({ label: group, entries }) => entries.map(({ authority, name, italic, sourceUrl, tab }) =>
    ({
      label: name, italic, url: sourceUrl, authorityId: authority.id, group,
      tab: draft.outputMode === "table" ? undefined : tabNumber(draft.settings, tab),
    })));
  const { bytes: output } = await structureNative().docxTableOfAuthorities(bytes, draft.units, marks,
    draft.insertIntoDocument ? finalLinks && draft.settings.tableDelivery === "native-append"
      ? "linked-append" : draft.settings.tableDelivery : "native-marks", linked);
  return artifact("annotated-document", filename,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    output, null);
}

/** The filing PDF with its table of authorities after it, as the engine lays it out (assembly/book.rs), each
 *  authority without a public link appended after the table. */
export async function filingPdfArtifact(groups: Group[], filename: string,
  bytes: Uint8Array, loadParts: (sources: AttachedAuthoritySource[], entry: Pick<Entry, "name" | "italic">) => Promise<BookPart[]>) {
  if (!bytes.byteLength) throw new Error("The imported filing PDF is unavailable.");
  const entries = await Promise.all(groups.flatMap(({ entries: items }) => items).map(async (entry) => {
    const source = entry.authority.source;
    const parts = !entry.sourceUrl && source.kind === "attached"
      ? await loadParts(source.sources, entry) : [];
    return { key: entry.authority.id, name: entry.name, italic: entry.italic, tab: entry.tab, sourceUrl: entry.sourceUrl, parts };
  }));
  const output = await structureNative().renderFilingPdf(bytes, entries);
  return artifact("annotated-document", filename, "application/pdf", output.bytes, output.pageCount);
}
