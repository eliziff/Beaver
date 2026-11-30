import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type JSZip from "jszip";
import { decodeXmlText } from "./text";
import { assertBoundedZip, loadZip, readZipEntry, zipReadBudget } from "./zip";
import { isolatedProcessEnv } from "./subprocessEnv";

const MAX_OFFICE_BYTES = 100 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
const execute = promisify(execFile);

/** Shared by PDF conversion and Word candidate verification. Prefer the actual
 * application over a package manager's shell wrapper. */
export function resolveSofficeBinary(): string | null {
  const windows = process.platform === "win32";
  const names = windows ? ["soffice.exe", "soffice.com"] : ["soffice", "libreoffice"];
  const candidates = [...new Set([
    process.env.SOFFICE_BINARY_PATH, process.env.LIBREOFFICE_BINARY_PATH, process.env.LIBRE_OFFICE_EXE,
    ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean)
      .map(d => path.join(d!, "LibreOffice", "program", "soffice.exe")),
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    path.join(process.env.HOME ?? "", "Applications/LibreOffice.app/Contents/MacOS/soffice"),
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).flatMap(d => names.map(n => path.join(d, n))),
    "/usr/bin/soffice", "/usr/bin/libreoffice", "/opt/libreoffice/program/soffice",
    "/snap/bin/libreoffice", "/opt/libreoffice7.6/program/soffice",
  ].filter((s): s is string => !!s))];
  const selected = candidates.find(file => {
    try { accessSync(file, constants.X_OK); return true; } catch { return false; }
  });
  return selected ? realpathSync(selected) : null;
}

let wordToPdf: boolean | undefined;
/** Whether this host can turn a Word brief into PDF itself; asked once per process. */
export const wordToPdfAvailable = () => wordToPdf ??= resolveSofficeBinary() !== null;

/** Each `wanted` element's open tag (any prefix), and with `content` its text up to its close. */
const xmlElements = (xml: string, wanted: string, content = false) => [...xml.matchAll(content
  ? new RegExp(`<(?:[\\w.-]+:)?${wanted}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${wanted}>`, "gu")
  : new RegExp(`<(?:[\\w.-]+:)?${wanted}\\b[^>]*>`, "gu"))];

export async function assertSafeOfficeConversion(zip: JSZip) {
  const budget = zipReadBudget(128 * 1024 * 1024);
  for (const entry of Object.values(zip.files)) {
    const name = entry.name.replace(/\\/gu, "/").toLowerCase();
    if (entry.dir) continue;
    if (name.includes("/embeddings/") || name.includes("/activex/") ||
        name.endsWith("vbaproject.bin")) {
      throw new Error("Office document contains an embedded object");
    }
    if (name.endsWith(".rels")) {
      const xml = (await readZipEntry(entry, 64 * 1024 * 1024, budget,
        "Office XML")).toString("utf8");
      for (const [relationship] of xmlElements(xml, "Relationship")) {
        const attribute = (name: string) => {
          const value = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "u").exec(relationship);
          return decodeXmlText(value?.[1] ?? value?.[2] ?? "");
        };
        if (attribute("TargetMode") === "External" &&
            (!attribute("Type").endsWith("/hyperlink") ||
              !/^(?:https?:|mailto:)/iu.test(attribute("Target")))) {
          throw new Error("Office document contains an active external relationship");
        }
      }
    }
    if (name === "word/document.xml") {
      const xml = (await readZipEntry(entry, 64 * 1024 * 1024, budget,
        "Office document XML")).toString("utf8");
      const instructions = xmlElements(xml, "instrText", true)
        .map(([, text]) => decodeXmlText(text ?? "")).join("").replace(/\s+/gu, "");
      if (xmlElements(xml, "altChunk").length ||
          /(?:DDEAUTO|INCLUDETEXT|INCLUDEPICTURE)/iu.test(instructions)) {
        throw new Error("Office document contains active linked content");
      }
    }
  }
}

async function normalizeDocxZipPaths(buffer: Buffer): Promise<Buffer> {
  let zip: JSZip;
  try { zip = await loadZip(buffer); }
  catch {
    const ole = buffer.subarray(0, 8).equals(
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    );
    if (ole || buffer.subarray(0, 5).toString() === "{\\rtf") return buffer;
    throw new Error("Office document archive is invalid");
  }
  assertBoundedZip(zip, "Office document", {
    maxEntries: 10_000, maxExpandedBytes: MAX_EXPANDED_BYTES,
    selected: { test: /\.xml(?:\.rels)?$/iu, maxEntryBytes: 64 * 1024 * 1024,
      maxBytes: 128 * 1024 * 1024, name: "XML part" },
  });
  await assertSafeOfficeConversion(zip);
  const actualByCanonical = new Map<string, string>();
  for (const entry of Object.values(zip.files)) {
    const canonical = entry.name.replace(/\\/gu, "/");
    const prior = actualByCanonical.get(canonical);
    if (prior && prior !== entry.name)
      throw new Error(`Office document contains duplicate package part ${canonical}`);
    actualByCanonical.set(canonical, entry.name);
  }
  const renames = [...actualByCanonical].filter(([canonical, actual]) => canonical !== actual);
  if (!renames.length) return buffer;
  const budget = zipReadBudget(MAX_EXPANDED_BYTES);
  for (const [canonical, actual] of renames) {
    const entry = zip.file(actual);
    if (!entry) continue;
    zip.file(canonical, await readZipEntry(entry, MAX_OFFICE_BYTES, budget,
      "Office package part"));
    zip.remove(actual);
  }
  return zip.generateAsync({ type: "nodebuffer" });
}

export async function docxToPdf(input: Uint8Array): Promise<Buffer> {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (!buffer.length || buffer.length > MAX_OFFICE_BYTES)
    throw new Error("Office document is empty or exceeds the conversion limit");
  const binary = resolveSofficeBinary();
  if (!binary) throw new Error(
    "LibreOffice/soffice binary was not found. Ensure Railway uses backend/nixpacks.toml or set SOFFICE_BINARY_PATH/LIBREOFFICE_BINARY_PATH.",
  );
  const temporary = await mkdtemp(path.join(os.tmpdir(), "beaver-soffice-"));
  const source = path.join(temporary, "source"), output = `${source}.pdf`;
  try {
    await writeFile(source, await normalizeDocxZipPaths(buffer), { mode: 0o600 });
    await execute(binary, [
      `-env:UserInstallation=${pathToFileURL(path.join(temporary, "profile")).href}`,
      "--headless", "--norestore", "--convert-to", "pdf:writer_pdf_Export",
      "--outdir", temporary, source,
    ], { cwd: temporary, env: isolatedProcessEnv(["SAL_*", "URE_*"]),
      timeout: 3 * 60_000, maxBuffer: 1024 * 1024, windowsHide: true });
    const size = (await stat(output)).size;
    if (!size || size > MAX_OFFICE_BYTES)
      throw new Error("LibreOffice PDF output is empty or exceeds the storage limit");
    const pdf = await readFile(output);
    if (!pdf.subarray(0, 5).equals(Buffer.from("%PDF-")))
      throw new Error("LibreOffice returned an invalid PDF");
    return pdf;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
