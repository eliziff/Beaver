import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

// 1. Prevent new serialization churn (JSON.stringify / canonicalJson) in React UI & hooks.
// Existing technical-debt sites carry an exact per-file ceiling so new ones fail immediately
// and any cleanup ratchets the budget down.
const serializationBudget = new Map([
  ["AuthoritiesWorkspace.tsx", 1], // localStorage.setItem(PREFERENCES, ...) only
  ["BookFront.tsx", 4],
  ["CitationReview.tsx", 2],
  ["FrontPreview.tsx", 3],
  ["runtimeClient.ts", 2], // HTTP FormData / JSON request body boundary
  ["sourceOcr.tsx", 1],
  ["standaloneHost.ts", 1],
  ["workspaceHelpers.ts", 5],
]);

const uiDir = path.join(root, "frontend/src/app/authorities");
for (const entry of readdirSync(uiDir)) {
  if (!/\.(?:ts|tsx)$/u.test(entry) || /\.test\.tsx?$/u.test(entry)) continue;
  const source = readFileSync(path.join(uiDir, entry), "utf8");
  const hits = source.match(/\b(?:canonicalJson|JSON\.stringify)\s*\(/gu) ?? [];
  const budget = serializationBudget.get(entry) ?? 0;
  assert.ok(
    hits.length <= budget,
    `frontend/src/app/authorities/${entry}: found ${hits.length} JSON.stringify/canonicalJson call(s), max allowed is ${budget}. Avoid render/effect serialization keys or canonicalJson churn.`,
  );
  if (entry === "AuthoritiesWorkspace.tsx") {
    assert.doesNotMatch(
      source,
      /\bcanonicalJson\s*\(/u,
      "frontend/src/app/authorities/AuthoritiesWorkspace.tsx must not use canonicalJson()",
    );
  }
}

// 2. Prevent O(N) DOM scans of all citation bands on hover.
const citationReview = read("frontend/src/app/authorities/CitationReview.tsx");
assert.doesNotMatch(
  citationReview,
  /querySelectorAll(?:<[^>]+>)?\(\s*['"`]\.citation-band['"`]\s*\)/u,
  "CitationReview.tsx must target [data-hot] and [data-id=...] rather than scanning all .citation-band elements",
);

// 3. Guard against eager DOC model inference and eager authority PDF OCR/page-label loops.
const authoritiesDraft = read("backend/src/lib/authoritiesDraft.ts");
const authorityPdfMatch = authoritiesDraft.match(/export const AUTHORITY_PDF\s*=\s*\{[^}]+\}/u);
assert.ok(authorityPdfMatch, "authoritiesDraft.ts must export AUTHORITY_PDF");
assert.match(authorityPdfMatch[0], /\bocrProvider:\s*null\b/u, "AUTHORITY_PDF must keep ocrProvider: null");
assert.match(authorityPdfMatch[0], /\blayout:\s*false\b/u, "AUTHORITY_PDF must keep layout: false");
assert.match(authorityPdfMatch[0], /\bdoc:\s*false\b/u, "AUTHORITY_PDF must keep doc: false");

const authoritiesBook = read("backend/src/lib/authoritiesBook.ts");
const gatherStart = authoritiesBook.indexOf("async function gatherAuthoritySources");
assert.ok(gatherStart !== -1, "authoritiesBook.ts must define gatherAuthoritySources");
const gatherEnd = authoritiesBook.indexOf("\nasync function ", gatherStart + 1);
const gatherBody = authoritiesBook.slice(gatherStart, gatherEnd === -1 ? gatherStart + 2500 : gatherEnd);
assert.doesNotMatch(
  gatherBody,
  /\bsourcePageLabels\s*\(/u,
  "gatherAuthoritySources must not call sourcePageLabels() eagerly after found()",
);

const pdfProfile = read("backend/src/lib/pdfProfile.ts");
assert.match(
  pdfProfile,
  /\bif\s*\(\s*structure\s*===\s*["']doc["']\s*\)/u,
  'pdfProfile.ts must keep DOC neural inference opt-in (if (structure === "doc"))',
);

// 4. Keep standalone HTML worker startup off requestIdleCallback.
const pageBridge = read("AuthoritiesHelper/modern/html/page-bridge.mjs");
assert.doesNotMatch(
  pageBridge,
  /requestIdleCallback[^;]*\bmainRuntime\b/u,
  "AuthoritiesHelper/modern/html/page-bridge.mjs must start mainRuntime directly after parse instead of via requestIdleCallback",
);

// 5. Ratchet useEffect proliferation in AuthoritiesWorkspace.tsx.
const workspace = read("frontend/src/app/authorities/AuthoritiesWorkspace.tsx");
const workspaceEffects = workspace.match(/\buseEffect\s*\(/gu) ?? [];
assert.ok(
  workspaceEffects.length <= 18,
  `AuthoritiesWorkspace.tsx has ${workspaceEffects.length} useEffect() calls (cap is 18); derive state or handle in events instead of adding effects.`,
);

// 6. Keep structural equality in shared/authorities-draft.mjs off JSON.stringify.
const sharedDraft = read("shared/authorities-draft.mjs");
assert.doesNotMatch(
  sharedDraft,
  /\bsame\s*=\s*[^\n]*JSON\.stringify/u,
  "shared/authorities-draft.mjs must not define same() via JSON.stringify",
);

console.log("check-authorities-patterns: OK");
