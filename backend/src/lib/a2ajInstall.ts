// Installs and updates Beaver's local A2AJ store (a2aj.sqlite, read by the engine) from the
// Parquet files A2AJ publishes on Hugging Face (a2aj/canadian-case-law, a2aj/canadian-laws), one court
// or jurisdiction at a time, using the shared Rust SQLite writer and Parquet window reader.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { AsyncBuffer } from "hyparquet";
import { a2ajStorePath } from "./legalDataPath";
import {
  A2AJ_KINDS,
  a2ajBytesToDownload,
  a2ajCourtStale,
  a2ajStoreStatus as baseStoreStatus,
  fetchA2AJSnapshot,
  resolveParquetUrl,
  runA2AJInstall,
  type A2AJCourtStatus,
  type A2AJInstallProgress,
  type A2AJKind,
  type A2AJRemoteFile,
  type A2AJSnapshot,
} from "./a2ajParquet";

export { A2AJ_KINDS, a2ajBytesToDownload, a2ajCourtStale, fetchA2AJSnapshot };
export type { A2AJCourtStatus, A2AJInstallProgress, A2AJKind, A2AJRemoteFile, A2AJSnapshot };

const downloads = (store: string) => path.join(path.dirname(store), "downloads");
const download = (store: string, kind: A2AJKind, court: string) => path.join(downloads(store), kind, `${court}.parquet`);
const sizeOf = (file: string) => stat(file).then((info) => info.size, () => 0);

/** Every court the store or the snapshots have: what is installed, what is current, what is partly downloaded. */
export async function a2ajStoreStatus(
  snapshots: Partial<Record<A2AJKind, A2AJSnapshot>> = {},
  store = a2ajStorePath(),
): Promise<A2AJCourtStatus[]> {
  return baseStoreStatus(snapshots, store, async (kind, court) =>
    Math.max(await sizeOf(`${download(store, kind, court)}.part`), await sizeOf(download(store, kind, court))));
}

async function sha256File(file: string, signal?: AbortSignal) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** The court's file, downloaded (resuming a stopped download) and verified. */
async function fetchFile(
  store: string,
  snapshot: A2AJSnapshot,
  file: A2AJRemoteFile,
  options: { signal?: AbortSignal; fetched: (bytes: number) => void },
) {
  const target = download(store, snapshot.kind, file.court), part = `${target}.part`;
  if (await sizeOf(target) === file.size && await sha256File(target, options.signal) === file.sha256) return target;
  await mkdir(path.dirname(target), { recursive: true });
  let written = await sizeOf(part);
  if (written > file.size) { await rm(part); written = 0; }
  if (written < file.size) {
    const url = resolveParquetUrl(snapshot.repository, snapshot.revision, file.path);
    const response = await fetch(url, { signal: options.signal, headers: written ? { Range: `bytes=${written}-` } : {} });
    if (!response.ok || !response.body) throw new Error(`Hugging Face did not send ${snapshot.repository}/${file.path} (${response.status}).`);
    if (written && response.status !== 206) written = 0;
    const handle = await open(part, written ? "r+" : "w");
    try {
      await handle.truncate(written);
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        await handle.write(chunk, 0, chunk.byteLength, written);
        written += chunk.byteLength;
        options.fetched(chunk.byteLength);
      }
      await handle.sync();
    } finally { await handle.close(); }
  }
  if (await sizeOf(part) !== file.size || await sha256File(part, options.signal) !== file.sha256) {
    await rm(part, { force: true });
    throw new Error(`The downloaded ${snapshot.repository}/${file.path} did not match its published SHA-256. Install it again.`);
  }
  await rename(part, target);
  return target;
}

/**
 * Makes these courts ("cases/SCC", "laws/LEGISLATION-FED") current in the store from the snapshots,
 * and removes the courts in `remove`. Each court is committed on its own, so stopping keeps every court
 * finished so far, and installing again resumes a court's download where it stopped.
 */
export async function installA2AJCourts(
  snapshots: Partial<Record<A2AJKind, A2AJSnapshot>>,
  courts: Iterable<string>,
  options: {
    remove?: Iterable<string>;
    store?: string;
    signal?: AbortSignal;
    progress?: (progress: A2AJInstallProgress) => void;
  } = {},
) {
  const store = options.store ?? a2ajStorePath(), wanted = new Set(courts), removing = new Set(options.remove ?? []);
  await mkdir(path.dirname(store), { recursive: true });
  const status = await a2ajStoreStatus(snapshots, store);
  await runA2AJInstall({
    store,
    wal: true,
    snapshots,
    status,
    wanted,
    remove: removing,
    signal: options.signal,
    progress: options.progress,
    obtainParquet: async (snapshot, file, fetched) => {
      const filename = await fetchFile(store, snapshot, file, { signal: options.signal, fetched });
      const handle = await open(filename, "r");
      const size = (await handle.stat()).size;
      const buffer: AsyncBuffer = {
        byteLength: size,
        async slice(start, end = size) {
          const bytes = new Uint8Array(end - start);
          await handle.read(bytes, 0, bytes.length, start);
          return bytes.buffer;
        },
      };
      return {
        buffer,
        cleanup: async () => {
          await handle.close();
          await rm(filename, { force: true });
        },
      };
    },
  });
  await rm(downloads(store), { recursive: true, force: true }).catch(() => undefined);
}
