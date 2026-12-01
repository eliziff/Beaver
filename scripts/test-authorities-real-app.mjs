// Exhaustive real-Chrome E2E check against the built standalone Authorities.html on file://.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { writeStressFixtures } from "./authorities-stress/fixtures.mjs";

const REPO = path.resolve(import.meta.dirname, "..");
const HTML_PATH = path.join(REPO, "AuthoritiesHelper/modern/out/Authorities.html");
const TMP_DIR = path.join(REPO, ".tmp/authorities-real-app");
const urlFlag = process.argv.indexOf("--url");
const TARGET_URL = urlFlag >= 0 && process.argv[urlFlag + 1] ? process.argv[urlFlag + 1] : pathToFileURL(HTML_PATH).href;

const results = {};
const consoleErrors = [];
const pageErrors = [];

const pickFiles = async (page, trigger, files) => {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), trigger()]);
  await chooser.setFiles(files);
};

const finishImportWizard = async (page, briefFile, { assertPreviews = false } = {}) => {
  const start = Date.now();
  await pickFiles(page, () => page.getByRole("button", { name: "Add file" }).click(), [briefFile]);
  const setup = page.getByRole("dialog", { name: "Import" });
  await setup.waitFor({ timeout: 15_000 });
  const stepBtn = (name) => setup.getByRole("list", { name: "Steps", exact: true }).getByRole("button", { name, exact: true });
  for (const s of ["Cover", "Index", "Pages", "Marking"]) {
    if (!await stepBtn(s).count()) continue;
    await stepBtn(s).click();
    if (assertPreviews && (s === "Cover" || s === "Index")) {
      const region = setup.locator(`[aria-label="Preview: ${s}"]`);
      await region.locator("canvas").first().waitFor({ timeout: 15_000 });
      const alerts = await setup.locator("[role=alert]").allInnerTexts();
      assert.deepEqual(alerts.map((a) => a.trim()).filter(Boolean), [], `Import preview ${s} showed alert`);
    }
  }
  await setup.getByRole("button", { name: "Next", exact: true }).click();
  await setup.waitFor({ state: "detached", timeout: 25_000 });
  await page.locator(".citation-document .citation-band[data-active]").first().waitFor({ timeout: 60_000 });
  return Date.now() - start;
};

const dismissGotIt = async (page) => {
  const gotIt = page.getByRole("button", { name: "Got it" });
  await gotIt.waitFor({ state: "visible", timeout: 3000 }).then(() => gotIt.click()).catch(() => {});
};

const uploadFirstSource = async (page, pdfFile) => {
  await dismissGotIt(page);
  const list = page.getByRole("list", { name: "Authority tab slots" });
  await list.waitFor({ timeout: 15_000 });
  const uploadBtn = list.getByRole("button", { name: /^(?:Upload|Replace) (?:PDF )?for/u }).first();
  await pickFiles(page, async () => {
    await uploadBtn.click();
    const menu = page.getByRole("menuitem", { name: "Upload from computer" });
    if (await menu.count()) await menu.click();
  }, [pdfFile]);
  await list.getByRole("button", { name: /^View PDF for/u }).first().waitFor({ timeout: 30_000 });
};

const buildAndWait = async (page) => {
  const dock = page.getByRole("region", { name: "Outputs" });
  await dock.getByRole("button", { name: "Build" }).click();
  const warning = page.getByRole("dialog", { name: "Authorities without a PDF" });
  const ready = dock.getByRole("status").filter({ hasText: /\b(?:is|are) ready\.$/u });
  const asked = await Promise.race([
    warning.waitFor({ timeout: 60_000 }).then(() => true),
    ready.waitFor({ timeout: 60_000 }).then(() => false),
  ]);
  if (asked) {
    await warning.getByRole("button", { name: /Build/i }).click();
    await ready.waitFor({ timeout: 60_000 });
  }
  return dock;
};

const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--headless=new", "--enable-unsafe-webgpu"],
});

let page;
try {
  const fx = await writeStressFixtures(browser, TMP_DIR, { longCount: 4 });
  const scanPdf = fx.scans[0]?.file;
  assert.ok(typeof scanPdf === "string" && scanPdf.endsWith(".pdf"), "Expected scan PDF fixture path");
  assert.ok(typeof fx.folderBrief === "string", "Expected folderBrief fixture path");
  assert.ok(typeof fx.decisionPdfs?.[0] === "string", "Expected decisionPdfs[0] fixture path");
  assert.ok(typeof fx.scanBrief === "string", "Expected scanBrief fixture path");
  assert.ok(typeof fx.varietyDocx === "string", "Expected varietyDocx fixture path");

  const context = await browser.newContext({ acceptDownloads: true });
  await context.addInitScript(() => { delete window.showOpenFilePicker; });
  await context.route("https://api.a2aj.ca/**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ results: [] }),
  }));
  page = await context.newPage();
  page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const loadStart = Date.now();
  await page.goto(TARGET_URL, { waitUntil: "load" });
  results.targetUrl = TARGET_URL;
  results.loadMs = Date.now() - loadStart;
  const adapter = await page.evaluate(async () => {
    const a = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    return a ? { vendor: a.info?.vendor ?? "", arch: a.info?.architecture ?? "", isFallback: a.info?.isFallbackAdapter ?? a.isFallbackAdapter ?? false } : null;
  });
  results.webgpuAdapter = adapter;

  // 1. Settings -> Offline legal database
  {
    const t0 = Date.now();
    await page.getByRole("button", { name: "Settings" }).click();
    let offlineLines = [];
    while (Date.now() - t0 < 20_000) {
      const text = await page.evaluate(() => document.body.innerText);
      offlineLines = text.split("\n").filter((l) => /Offline legal|Checking\.\.\.|Not installed|Installed|Could not/i.test(l));
      if (offlineLines.length && !offlineLines.some((l) => /^Checking\.\.\.$/i.test(l.trim()))) break;
      await page.waitForTimeout(300);
    }
    assert.ok(!offlineLines.some((l) => /^Checking\.\.\.$/i.test(l.trim())), `Offline DB stuck on Checking...: ${offlineLines.join(" | ")}`);
    await page.keyboard.press("Escape");
    results.settingsOfflineDb = { ms: Date.now() - t0, offlineLines };
  }

  // 2. Manual mode -> Add files (scanned PDF) -> WebGPU OCR -> Build book
  {
    const t0 = Date.now();
    await page.getByRole("tab", { name: "Manual" }).click();
    await pickFiles(page, () => page.getByRole("button", { name: "Add files" }).click(), [scanPdf]);
    await page.getByRole("tab", { name: "Sources" }).waitFor({ timeout: 30_000 });
    const ocrStart = Date.now();
    while (Date.now() - ocrStart < 30_000) {
      const body = await page.evaluate(() => document.body.innerText);
      assert.ok(!/Authorities could not complete that operation|Failed/i.test(body), `Manual mode failed:\n${body.slice(0, 600)}`);
      if (!/Recognizing/i.test(body) && /Recognized|View/i.test(body)) break;
      await page.waitForTimeout(400);
    }
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("tab", { name: "Highlights", selected: true }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("tab", { name: /Build/, selected: true }).waitFor({ timeout: 15_000 });
    await buildAndWait(page);
    results.manual = { ms: Date.now() - t0, built: true };
  }

  // 3. Automatic PDF (folderBrief + decision-1.pdf) -> Citations -> Highlights (real marks > 0!) -> Build + Download
  {
    const t0 = Date.now();
    await page.getByRole("button", { name: "New" }).click();
    await page.getByRole("tab", { name: "Automatic" }).click();
    await finishImportWizard(page, fx.folderBrief);
    await page.waitForTimeout(800);
    const citText = await page.evaluate(() => document.body.innerText);
    assert.ok(!/Checking quotations and citations…[\s\S]{0,80}0 of 0/i.test(citText), "Citations panel stuck on Checking... 0 of 0");

    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("tab", { name: "Sources", selected: true }).waitFor({ timeout: 15_000 });
    await uploadFirstSource(page, fx.decisionPdfs[0]);

    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("tab", { name: "Highlights", selected: true }).waitFor({ timeout: 15_000 });
    const editBtn = page.getByRole("button", { name: "Edit in PDF" });
    await editBtn.waitFor({ timeout: 10_000 });
    await editBtn.click();
    const editor = page.locator("dialog[open], [role='dialog']").last();
    await editor.waitFor({ timeout: 15_000 });
    const prepStart = Date.now();
    while (Date.now() - prepStart < 20_000) {
      const edText = await editor.innerText();
      if (!/Preparing highlights/i.test(edText)) break;
      await page.waitForTimeout(300);
    }
    const edText = await editor.innerText();
    assert.ok(!/Preparing highlights/i.test(edText), "Highlight editor stuck on Preparing highlights");
    const marksCount = await editor.locator("ul li").count();
    assert.ok(marksCount > 0, `Expected >0 highlights on cited decision PDF, got ${marksCount}. Editor text: ${edText.slice(0, 400)}`);
    await editor.getByRole("button", { name: /Close|Done/i }).first().click();
    await editor.waitFor({ state: "detached", timeout: 10_000 });

    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("tab", { name: /Build/, selected: true }).waitFor({ timeout: 15_000 });
    const dock = await buildAndWait(page);
    const [dl] = await Promise.all([
      page.waitForEvent("download"),
      dock.getByRole("button", { name: /Download/i }).first().click(),
    ]);
    results.automaticTextAndHighlights = { ms: Date.now() - t0, marksCount, filename: dl.suggestedFilename() };
  }

  // 4. Scanned PDF WebGPU OCR in Automatic mode (scan-brief.pdf + scan-1.pdf)
  {
    const t0 = Date.now();
    await page.getByRole("button", { name: "New" }).click();
    await page.getByRole("tab", { name: "Automatic" }).click();
    await finishImportWizard(page, fx.scanBrief);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("tab", { name: "Sources", selected: true }).waitFor({ timeout: 15_000 });
    await uploadFirstSource(page, scanPdf);
    const ocrStart = Date.now();
    while (Date.now() - ocrStart < 30_000) {
      const body = await page.evaluate(() => document.body.innerText);
      assert.ok(!/Authorities could not complete that operation|Recognition failed/i.test(body), `Automatic OCR failed:\n${body.slice(0, 600)}`);
      if (!/Recognizing/i.test(body)) break;
      await page.waitForTimeout(400);
    }
    results.automaticScanOcr = { ms: Date.now() - t0 };
  }

  // 5. Word DOCX + Previews + CanLII .pdf links + Court of Appeal UX + Table of Authorities build
  {
    const t0 = Date.now();
    await page.getByRole("button", { name: "New" }).click();
    await page.getByRole("tab", { name: "Automatic" }).click();
    const importMs = await finishImportWizard(page, fx.varietyDocx, { assertPreviews: true });
    assert.ok(importMs < 25_000, `DOCX import exceeded 25s budget: ${importMs} ms`);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("tab", { name: "Sources", selected: true }).waitFor({ timeout: 15_000 });
    await dismissGotIt(page);
    const canliiHrefs = await page.locator('a[href*="canlii.org"]').evaluateAll((els) => els.map((e) => e.getAttribute("href") || ""));
    for (const href of canliiHrefs) {
      assert.ok(!/\.html(?:$|[?#])/iu.test(href), `CanLII link must not use .html: ${href}`);
    }
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("tab", { name: "Highlights", selected: true }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("tab", { name: /Build/, selected: true }).waitFor({ timeout: 15_000 });
    await buildAndWait(page);
    results.docxBuild = { ms: Date.now() - t0, importMs, canliiCount: canliiHrefs.length, previewsOk: true, built: true };
  }

  // 6. Drafts tab -> list multiple drafts and switch to an earlier draft
  {
    const t0 = Date.now();
    await page.getByRole("tab", { name: "Drafts" }).click();
    const draftButtons = page.locator("main button").filter({ hasText: /harbour-factum|scan-brief|folder-brief/i });
    const count = await draftButtons.count();
    assert.ok(count >= 3, `Expected >=3 saved drafts in Drafts tab, got ${count}`);
    await draftButtons.last().click();
    await page.getByRole("tab", { name: /Citations|Sources/i }).first().waitFor({ timeout: 15_000 });
    results.draftsSwitch = { ms: Date.now() - t0, draftsFound: count };
  }

  assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join(" | ")}`);
  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join(" | ")}`);
  console.log(JSON.stringify({ ok: true, results }, null, 2));
} catch (error) {
  results.lastBody = page ? await page.evaluate(() => document.body.innerText.slice(0, 1000)).catch(() => "") : "";
  console.error(JSON.stringify({ ok: false, results, consoleErrors, pageErrors, error: String(error?.stack || error) }, null, 2));
  process.exitCode = 1;
} finally {
  await Promise.race([browser.close().catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
  try { browser.process()?.kill(); } catch {}
  await fs.rm(TMP_DIR, { recursive: true, force: true }).catch(() => {});
  process.exit(process.exitCode ?? 0);
}
