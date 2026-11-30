/// <reference path="./hyparquetThrift.d.ts" />
// Shared A2AJ Hugging Face catalog, column-page Parquet windowing, and Rust SQLite install orchestration
// used by both Beaver's CLI installer (a2ajInstall.ts) and the standalone browser OPFS installer.
import { parquetMetadataAsync, parquetReadObjects, type AsyncBuffer, type FileMetaData } from "hyparquet";
import { deserializeTCompactProtocol } from "hyparquet/src/thrift.js";
import type { ImportRow } from "../../../shared/engine-types/operations";
import { structureNative } from "./structureNative";

export type A2AJKind = "cases" | "laws";
export const A2AJ_KINDS: readonly A2AJKind[] = ["cases", "laws"];
export const REPOSITORIES: Record<A2AJKind, string> = { cases: "a2aj/canadian-case-law", laws: "a2aj/canadian-laws" };

export type A2AJRemoteFile = { court: string; path: string; sha256: string; size: number };
export type A2AJSnapshot = {
  kind: A2AJKind;
  repository: string;
  revision: string;
  lastModified: string;
  files: A2AJRemoteFile[];
};

/** The dataset's current revision and its Parquet files (one per court), from Hugging Face. */
export async function fetchA2AJSnapshot(kind: A2AJKind, signal?: AbortSignal): Promise<A2AJSnapshot> {
  const repository = REPOSITORIES[kind];
  const timeout = AbortSignal.timeout(15_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(`https://huggingface.co/api/datasets/${repository}/revision/main?blobs=true`, { signal: requestSignal });
  if (!response.ok) throw new Error(`Hugging Face did not list ${repository} (${response.status}).`);
  const payload = await response.json() as {
    sha?: string;
    lastModified?: string;
    siblings?: Array<{ rfilename?: string; size?: number; lfs?: { sha256?: string; size?: number } }>;
  };
  const files = (payload.siblings ?? []).flatMap((item) => {
    const file = String(item.rfilename ?? ""), court = file.split("/")[0];
    if (!file.endsWith(".parquet") || !/^[A-Z][A-Z0-9-]*$/u.test(court)) return [];
    const sha256 = String(item.lfs?.sha256 ?? "");
    if (sha256.length !== 64) throw new Error(`Hugging Face omitted the SHA-256 of ${repository}/${file}.`);
    return [{ court, path: file, sha256, size: Number(item.lfs?.size ?? item.size ?? 0) }];
  }).sort((left, right) => left.court.localeCompare(right.court));
  if (!files.length) throw new Error(`Hugging Face listed no Parquet files for ${repository}.`);
  return { kind, repository, revision: String(payload.sha ?? ""), lastModified: String(payload.lastModified ?? ""), files };
}

export async function fetchAllA2AJSnapshots(signal?: AbortSignal): Promise<Record<A2AJKind, A2AJSnapshot>> {
  const [cases, laws] = await Promise.all(A2AJ_KINDS.map((kind) => fetchA2AJSnapshot(kind, signal)));
  return { cases, laws };
}

export type A2AJCourtStatus = {
  kind: A2AJKind;
  court: string;
  /** What the store holds of this court: documents, and the file it came from when recorded. */
  installed: { documents: number; sha256: string | null; size: number | null; revision: string | null } | null;
  /** The current revision's file, when the snapshot was given. */
  remote: A2AJRemoteFile | null;
  /** Bytes of the current file already downloaded by an install that stopped. */
  partial: number;
};

/** Every court the store or the snapshots have: what is installed, what is current, what is partly downloaded. */
export async function a2ajStoreStatus(
  snapshots: Partial<Record<A2AJKind, A2AJSnapshot>> = {},
  store: string,
  partialBytes: (kind: A2AJKind, court: string) => Promise<number> = async () => 0,
): Promise<A2AJCourtStatus[]> {
  const installed = new Map((structureNative().a2ajCourts(store) ?? []).map((court) => [`${court.docType}/${court.court}`, court]));
  const remote = new Map<string, A2AJRemoteFile>(
    A2AJ_KINDS.flatMap((kind) => snapshots[kind]?.files.map((file) => [`${kind}/${file.court}`, file] as const) ?? []),
  );
  const keys = [...new Set([...installed.keys(), ...remote.keys()])].sort();
  return Promise.all(keys.map(async (key) => {
    const [kind, court] = key.split("/") as [A2AJKind, string], have = installed.get(key), file = remote.get(key) ?? null;
    const partial = file && have?.sha256 !== file.sha256 ? Math.min(await partialBytes(kind, court), file.size) : 0;
    return {
      kind,
      court,
      remote: file,
      partial,
      installed: have ? { documents: have.documents, sha256: have.sha256, size: have.size, revision: have.revision } : null,
    };
  }));
}

/** Whether an installed court differs from the current revision's file (or its file was never recorded). */
export const a2ajCourtStale = (court: A2AJCourtStatus) =>
  !!court.installed && !!court.remote && court.installed.sha256 !== court.remote.sha256;

/** Bytes still to fetch to have these courts ("cases/SCC") current. */
export const a2ajBytesToDownload = (status: A2AJCourtStatus[], courts: Iterable<string>) => {
  const wanted = new Set(courts);
  return status.reduce((total, court) => !wanted.has(`${court.kind}/${court.court}`) || !court.remote ||
    court.installed?.sha256 === court.remote.sha256 ? total : total + court.remote.size - court.partial, 0);
};

export type A2AJInstallProgress = {
  kind: A2AJKind;
  court: string;
  phase: "download" | "import" | "installed" | "removed";
  /** Bytes fetched in this install, of the bytes it set out to fetch; documents read into the store for this court. */
  downloaded: number;
  toDownload: number;
  documents: number;
};

function storedText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 19);
  const text = typeof value === "string" ? value : typeof value === "bigint" ? value.toString() : typeof value === "number" ? String(value) : JSON.stringify(value);
  return text.trim() ? text : null;
}

function storedCount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) return Number(value.trim());
  return null;
}

export function documentOf(record: Record<string, unknown>): ImportRow {
  const field = (name: string, language?: "en" | "fr") => storedText(record[language ? `${name}_${language}` : name]);
  return {
    citation_en: field("citation", "en"),
    citation_fr: field("citation", "fr"),
    citation2_en: field("citation2", "en"),
    citation2_fr: field("citation2", "fr"),
    name_en: field("name", "en"),
    name_fr: field("name", "fr"),
    document_date_en: field("document_date", "en"),
    document_date_fr: field("document_date", "fr"),
    url_en: field("source_url", "en") ?? field("url", "en"),
    url_fr: field("source_url", "fr") ?? field("url", "fr"),
    unofficial_text_en: field("unofficial_text", "en"),
    unofficial_text_fr: field("unofficial_text", "fr"),
    unofficial_sections_en: field("unofficial_sections", "en"),
    unofficial_sections_fr: field("unofficial_sections", "fr"),
    cases_cited_en: field("cases_cited", "en"),
    cases_cited_fr: field("cases_cited", "fr"),
    cases_citing_en: field("cases_citing", "en"),
    cases_citing_fr: field("cases_citing", "fr"),
    citing_cases_count: storedCount(record.citing_cases_count),
    upstream_license: field("upstream_license"),
  };
}

/** Where each data page of a column chunk starts, read from the page headers: A2AJ's files have one
 *  row group and no page index, so this is what lets a window of rows read only its own pages. */
async function columnPages(file: AsyncBuffer, start: number, end: number) {
  type Header = { field_1: number; field_3: number; field_5?: { field_1: number }; field_8?: { field_3: number } };
  const pages: Array<{ offset: bigint; compressed_page_size: number; first_row_index: bigint }> = [];
  let offset = start, row = 0;
  while (offset < end) {
    let header: Header | undefined, length = 0;
    for (let span = 16 * 1024; !header; span *= 8) {
      const reader = { view: new DataView(await file.slice(offset, Math.min(offset + span, end))), offset: 0 };
      try { header = deserializeTCompactProtocol(reader) as unknown as Header; length = reader.offset; }
      catch (error) { if (offset + span >= end) throw error; }
    }
    if (header.field_1 !== 2) pages.push({ offset: BigInt(offset), compressed_page_size: length + header.field_3, first_row_index: BigInt(row) });
    if (header.field_1 !== 2) row += header.field_5?.field_1 ?? header.field_8?.field_3 ?? 0;
    offset += length + header.field_3;
  }
  return pages;
}

/** The file's rows, a window at a time: each window is the rows of one page of the file's largest
 *  column, so memory holds a page or two of judgments, not the court. */
export async function* parquetWindows(file: AsyncBuffer, label: string) {
  const metadata: FileMetaData = await parquetMetadataAsync(file);
  const chunks = metadata.row_groups.length === 1 ? metadata.row_groups[0].columns.flatMap(({ meta_data: meta }) =>
    meta && meta.path_in_schema.length === 1 ? [meta] : []) : [];
  if (!chunks.length) throw new Error(`${label} is not laid out as A2AJ's corpus files are.`);
  const pages = Object.fromEntries(await Promise.all(chunks.map(async (meta) => {
    const start = Number(meta.dictionary_page_offset || meta.data_page_offset);
    return [meta.path_in_schema[0], await columnPages(file, start, start + Number(meta.total_compressed_size))] as const;
  })));
  const largest = chunks.reduce((left, right) => Number(right.total_compressed_size) > Number(left.total_compressed_size) ? right : left);
  const starts = pages[largest.path_in_schema[0]].map((page) => Number(page.first_row_index));
  const rows = Number(metadata.num_rows);
  for (let index = 0; index < starts.length; index++) {
    const rowStart = starts[index], rowEnd = starts[index + 1] ?? rows;
    yield await parquetReadObjects({
      file,
      metadata,
      rowStart,
      rowEnd,
      pageLocationsByGroup: [pages],
    } as Parameters<typeof parquetReadObjects>[0]) as Array<Record<string, unknown>>;
  }
}

export const resolveParquetUrl = (repository: string, revision: string, filePath: string) =>
  `https://huggingface.co/datasets/${repository}/resolve/${revision}/${filePath.split("/").map(encodeURIComponent).join("/")}`;

export async function runA2AJInstall(options: {
  store: string;
  wal: boolean;
  snapshots: Partial<Record<A2AJKind, A2AJSnapshot>>;
  status: A2AJCourtStatus[];
  wanted: Set<string>;
  remove: Set<string>;
  signal?: AbortSignal;
  progress?: (progress: A2AJInstallProgress) => void;
  onCourtCommitted?: () => Promise<void>;
  obtainParquet: (
    snapshot: A2AJSnapshot,
    file: A2AJRemoteFile,
    fetched: (bytes: number) => void,
  ) => Promise<{ buffer: AsyncBuffer; cleanup: () => Promise<void> }>;
}) {
  const { store, wal, snapshots, status, wanted, remove, signal, progress, onCourtCommitted, obtainParquet } = options;
  const toDownload = a2ajBytesToDownload(status, wanted);
  let downloaded = 0;
  const engine = structureNative();
  engine.a2ajInstallOpen(store, wal);
  try {
    for (const court of status) {
      const key = `${court.kind}/${court.court}`;
      if (!remove.has(key) || wanted.has(key) || !court.installed) continue;
      engine.a2ajRemoveCourt(store, court.kind, court.court);
      progress?.({ kind: court.kind, court: court.court, phase: "removed", downloaded, toDownload, documents: 0 });
    }
    for (const court of status) {
      signal?.throwIfAborted();
      const snapshot = snapshots[court.kind], file = court.remote;
      if (!wanted.has(`${court.kind}/${court.court}`) || !snapshot || !file || court.installed?.sha256 === file.sha256) continue;
      const report = (phase: A2AJInstallProgress["phase"], documents = 0) =>
        progress?.({ kind: court.kind, court: court.court, phase, downloaded, toDownload, documents });
      report("download");
      const parquet = await obtainParquet(snapshot, file, (bytes) => { downloaded += bytes; report("download"); });
      try {
        engine.a2ajImportCourtBegin(store, court.kind, court.court);
        let documents = 0;
        for await (const records of parquetWindows(parquet.buffer, file.path)) {
          signal?.throwIfAborted();
          documents = engine.a2ajImportCourtBatch(store, records.map(documentOf));
          report("import", documents);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        engine.a2ajImportCourtEnd(store, file.path, file.sha256, file.size, snapshot.revision, new Date().toISOString());
        report("installed", documents);
        if (onCourtCommitted) await onCourtCommitted();
      } finally {
        await parquet.cleanup();
      }
    }
  } finally {
    engine.a2ajInstallClose(store, new Date().toISOString(), wal);
  }
}
