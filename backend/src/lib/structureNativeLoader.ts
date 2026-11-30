import { existsSync } from "node:fs";
import path from "node:path";
import { defaultNativeAddon, nativeAddonFile } from "mike/shared/nativeAddonFile.mjs";
import { structureEngineAddon, type StructureEngineTransport } from "mike/shared/structure-engine.mjs";

export function loadNodeStructureAddon() {
  const root = path.resolve(__dirname, "../../../native/legal-structure-node");
  const filename = process.env.LEGAL_STRUCTURE_NATIVE?.trim() || defaultNativeAddon(root);
  if (!existsSync(filename)) {
    throw new Error(`Missing legal structure native module: ${filename}`);
  }
  const mod = { exports: {} } as NodeModule;
  process.dlopen(mod, nativeAddonFile(filename, root));
  const loaded = mod.exports as Record<string, unknown> | StructureEngineTransport;
  return "callAsync" in loaded
    ? structureEngineAddon(loaded as StructureEngineTransport, { toBuffer: (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) })
    : loaded;
}
