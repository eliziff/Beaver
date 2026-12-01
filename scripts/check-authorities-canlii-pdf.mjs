import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const { canliiCasePage, canliiCasePdfUrl } = await import(
  pathToFileURL(path.join(root, "shared/authorities-draft.mjs")).href
);

assert.equal(
  canliiCasePdfUrl("https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.html"),
  "https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.pdf",
);
assert.equal(
  canliiCasePdfUrl("https://www.canlii.org/fr/ca/csc/doc/2014/2014csc71/2014csc71.html"),
  "https://www.canlii.org/fr/ca/csc/doc/2014/2014csc71/2014csc71.pdf",
);
assert.equal(
  canliiCasePdfUrl("https://www.canlii.org/en/ca/laws/stat/rsc-1985-c-c-46/latest/rsc-1985-c-c-46.html"),
  "https://www.canlii.org/en/ca/laws/stat/rsc-1985-c-c-46/latest/rsc-1985-c-c-46.html",
);

const enPdf = canliiCasePage({
  canlii: [{ en: "https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.html",
    fr: "https://www.canlii.org/fr/ca/csc/doc/2014/2014csc71/2014csc71.html", legislation: false }],
  sourceIdentity: null,
});
assert.equal(enPdf, "https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.pdf");

const frPdf = canliiCasePage({
  canlii: [{ en: "https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.html",
    fr: "https://www.canlii.org/fr/ca/csc/doc/2014/2014csc71/2014csc71.html", legislation: false }],
  sourceIdentity: null,
}, "fr");
assert.equal(frPdf, "https://www.canlii.org/fr/ca/csc/doc/2014/2014csc71/2014csc71.pdf");

const identityPdf = canliiCasePage({
  canlii: [],
  sourceIdentity: { canliiUrl: "https://www.canlii.org/en/ab/abca/doc/2020/2020abca1/2020abca1.html" },
});
assert.equal(identityPdf, "https://www.canlii.org/en/ab/abca/doc/2020/2020abca1/2020abca1.pdf");

const sourcesTs = readFileSync(path.join(root, "backend/src/lib/authoritiesSources.ts"), "utf8");
assert.match(sourcesTs, /canliiCasePdfUrl\(source\?\.canliiUrl\)/u,
  "authoritiesSources.ts must pass source.canliiUrl through canliiCasePdfUrl");

const previewJson = readFileSync(path.join(root, "frontend/src/app/authorities/previewBook.json"), "utf8");
assert.doesNotMatch(previewJson, /https:\/\/www\.canlii\.org\/(?:en|fr)\/[^"]+\/doc\/[^"]+\.html/u,
  "frontend/src/app/authorities/previewBook.json must not contain CanLII case .html links");
