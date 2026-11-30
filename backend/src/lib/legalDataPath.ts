import os from "node:os";
import { existsSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { sha256 } from "./hash";

type Environment = Record<string, string | undefined>;

/**
 * Shared provider databases and caches live outside any one application.
 * App-specific documents, projects, preferences, and outputs do not.
 */
export function legalDataHome(options?: {
  env?: Environment;
  platform?: NodeJS.Platform;
  home?: string;
}) {
  const env = options?.env ?? process.env;
  const configured = env.OPEN_LEGAL_DATA_HOME?.trim();
  if (configured) return path.resolve(configured);

  const platform = options?.platform ?? process.platform;
  const home = options?.home ?? os.homedir();
  if (platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA?.trim() || path.join(home, "AppData", "Local");
    return path.resolve(localAppData, "OpenLegalData");
  }
  if (platform === "darwin") {
    return path.resolve(
      home,
      "Library",
      "Application Support",
      "OpenLegalData",
    );
  }
  const dataHome =
    env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
  return path.resolve(dataHome, "OpenLegalData");
}

export function legalProviderDatabase(provider: string, filename: string) {
  return path.join(legalDataHome(), "providers", provider, filename);
}

// Beaver's one local A2AJ store, a2aj.sqlite: installed and updated by a2ajInstall.ts, read by the engine (structureNative's
// a2aj operations). A browser runtime reads a store file the user picked.
let chosenA2AJStore: string | null = null;
/** Reads the A2AJ store at this path instead of the configured one; null returns to the configured one. */
export function useA2AJStore(filename: string | null) { chosenA2AJStore = filename; }

export function a2ajStorePath() {
  if (chosenA2AJStore) return chosenA2AJStore;
  const configured = process.env.MIKE_A2AJ_BULK_DB?.trim();
  return configured ? path.resolve(configured) : legalProviderDatabase("a2aj", "a2aj.sqlite");
}

// Read-only handles an operation keeps for its length (`withSqliteRun`), closed when its last run ends; outside a run
// each query opens and closes its own, so a validated snapshot can replace the live file between operations.
let runs = 0;
const held = new Map<string, { database: DatabaseSync; search: boolean }>();
const runEnds = new Set<() => void>();
// Whether each store an operation asked for is there: it does not ask the disk again while it runs, though its lookups
// ask for each (the engine reads the A2AJ store itself, so no handle here says it is there).
const there = new Map<string, boolean>();
/** Calls `end` whenever the last run ends: a reader that keeps its own handles closes them. */
export const onSqliteRunEnd = (end: () => void) => { runEnds.add(end); };

/** Runs `work` with every read-only database it reads held open until it ends. */
export async function withSqliteRun<T>(work: () => Promise<T>): Promise<T> {
  runs++;
  try {
    return await work();
  } finally {
    if (--runs === 0) {
      for (const { database } of held.values()) database.close();
      held.clear();
      there.clear();
      stats.clear();
      for (const end of runEnds) end();
    }
  }
}

/** Whether an operation is running (withSqliteRun): what it reads is kept until it ends. */
export const inSqliteRun = () => runs > 0;

/** Whether a store's file is there, as an operation first found it until it ends. */
export function storeExists(filename: string) {
  if (held.has(filename)) return true;
  const known = there.get(filename);
  if (known !== undefined) return known;
  const found = existsSync(filename);
  if (runs) there.set(filename, found);
  return found;
}

// Each store's size and times an operation asked for, which say which snapshot its lookups read: asked of the disk once
// while it runs, as whether the store is there is.
const stats = new Map<string, Stats | undefined>();
/** A store's file status (undefined where there is none), asked once while an operation runs. */
export function storeStat(filename: string) {
  if (stats.has(filename)) return stats.get(filename);
  const found = statSync(filename, { throwIfNoEntry: false });
  if (runs) stats.set(filename, found);
  return found;
}

function readonlyHandle(filename: string, search: boolean) {
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const open = (database: DatabaseSync) => {
    if (search) database.exec("PRAGMA query_only=ON; PRAGMA mmap_size=2147418112; PRAGMA cache_size=-131072");
    return database;
  };
  if (!runs) return { database: open(new DatabaseSync(filename, { readOnly: true })), close: true };
  let kept = held.get(filename);
  if (!kept) {
    const database = new DatabaseSync(filename, { readOnly: true });
    // An operation reads many pages: they come from a mapping of the file, not a call each.
    database.exec("PRAGMA mmap_size=2147418112");
    held.set(filename, kept = { database, search: false });
  }
  if (search && !kept.search) { open(kept.database); kept.search = true; }
  return { database: kept.database, close: false };
}

export function withReadonlySqlite<T>(
  filename: string,
  operation: (database: DatabaseSync) => T,
  search = false,
): T | null {
  if (!storeExists(filename)) return null;
  const { database, close } = readonlyHandle(filename, search);
  try {
    return operation(database);
  } finally {
    if (close) database.close();
  }
}

/** A search's handle, with the read settings searches take. */
export function withSearchReadonlySqlite<T>(
  filename: string,
  operation: (database: DatabaseSync) => T,
): T | null {
  return withReadonlySqlite(filename, operation, true);
}

const storeOverrides = new Map<string, string | null>();
/** Overrides or clears a configured store path (`envVar`) in this runtime. */
export function setConfiguredStorePath(envVar: string, filename: string | null) {
  if (filename === null) storeOverrides.delete(envVar);
  else storeOverrides.set(envVar, path.resolve(filename));
}

/** Configured store path from `envVar` (or null), else the default under `legalDataHome()`. */
export function configuredStorePath(envVar: string): string | null;
export function configuredStorePath(envVar: string, provider: string, filename: string): string;
export function configuredStorePath(envVar: string, provider?: string, filename?: string): string | null {
  if (storeOverrides.has(envVar)) return storeOverrides.get(envVar) ?? null;
  const configured = process.env[envVar]?.trim();
  if (configured) return path.resolve(configured);
  return provider && filename ? legalProviderDatabase(provider, filename) : null;
}

export function pdfCacheDirectory() {
  const key = sha256("legalpdf-cache-v1");
  return path.join(path.resolve(mikeLocalDataHome()), "projections", "v1", "legalpdf-cache", key.slice(0, 2), key);
}

export function mikeLocalDataHome(options?: {
  env?: Environment;
  platform?: NodeJS.Platform;
  home?: string;
}) {
  const configured = (options?.env ?? process.env).MIKE_LOCAL_DATA_DIR?.trim();
  if (configured) return path.resolve(configured);

  return path.join(legalDataHome(options), "apps", "mike", "library");
}
