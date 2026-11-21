// One side of the titles A/B: every authority each article's import finds, written as JSON lines to argv[2].
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { importStandaloneAuthoritiesFile } from "./src/lib/authoritiesImport";

const dir = "C:/Users/elias/Desktop/Wordwright/wordwright/reference/submissions/documents";
const rows: string[] = [];
const started = performance.now();
for (const file of readdirSync(dir).filter((name) => name.endsWith(".docx")).sort()) {
  const draft: any = await importStandaloneAuthoritiesFile({ filename: file, fileType: "docx", bytes: readFileSync(path.join(dir, file)), modified: 0 });
  const state = draft.state ?? draft;
  for (const authority of Object.values(state.authorities as Record<string, any>)) {
    rows.push(JSON.stringify({ file, kind: authority.kind, name: authority.name ?? null, citation: authority.citation }));
  }
}
writeFileSync(process.argv[2], rows.join("\n") + "\n");
console.log(`${rows.length} authorities in ${((performance.now() - started) / 1000).toFixed(1)} s`);
