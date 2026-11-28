import { Router, type Request, type RequestHandler, type Response } from "express";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { ApplicationError } from "../lib/applicationError";
import { createAuthoritiesOperations, assertAuthoritiesBuildUploadSize } from "../lib/authoritiesOperations";
import { asyncRoute } from "../lib/asyncRoute";
import { followedRoute } from "../lib/followedRoute";
import { multipleFileUpload, singleFileUpload } from "../lib/upload";
import type { AuthoritiesOperation, AuthoritiesOperationInput, AuthoritiesRuntimeResult, AuthoritiesSourceStep } from "mike/shared/runtime/authoritiesRuntime.mjs";
function sendMultipart(res: Response, metadata: Record<string, unknown>,
  files: Iterable<{ role: string; mimeType: string; bytes: Uint8Array; filename?: string }>) {
  const boundary = `beaver-${randomUUID()}`;
  res.setHeader("Content-Type", `multipart/form-data; boundary=${boundary}`);
  return pipeline((function* () {
    for (const [name, value] of Object.entries(metadata)) yield Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n` +
      `Content-Type: application/json\r\n\r\n${JSON.stringify(value)}\r\n`);
    for (const file of files) {
      yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; ` +
        `name="${file.role}"; filename="${file.filename ?? "output"}"\r\n` +
        `Content-Type: ${file.mimeType}\r\n\r\n`);
      yield file.bytes;
      yield Buffer.from("\r\n");
    }
    yield Buffer.from(`--${boundary}--\r\n`);
  })(), res);
}




async function operationInput(req: Request): Promise<AuthoritiesOperationInput> {
  const files = Array.isArray(req.files) ? req.files : req.file ? [req.file] : [];
  assertAuthoritiesBuildUploadSize(files);
  return { ...req.body, files: await Promise.all(files.map(async file => ({
    filename: file.originalname, bytes: await readFile(file.path), modified: Number(req.body?.modified),
  }))) };
}
async function sendResult(res: Response, operation: AuthoritiesOperation, result: AuthoritiesRuntimeResult) {

  if (operation === "book-front") return void res.type("application/pdf").send(Buffer.from(result.files![0].bytes));
  if (result.files) return sendMultipart(res, result.data as Record<string, unknown>, result.files);
  res.json(result.data);
}
export function createAuthoritiesRuntimeRouter(authenticate: RequestHandler) {
  const router = Router(); router.use(authenticate);
  const operations = createAuthoritiesOperations();
  router.get("/capabilities", asyncRoute(async (_req, res) => { res.json((await operations.capabilities()).data); }));
  // A quote check sends the PDFs attached for its authorities: their quotations are read from them.
  router.post("/quote-check", multipleFileUpload("files", 500, 16 * 1024 * 1024), asyncRoute(async (req, res) => {
    const abort = new AbortController(); res.once("close", () => abort.abort());
    const streamed = req.accepts("text/event-stream") && req.get("accept") === "text/event-stream";
    if (!streamed) return sendResult(res, "quote-check", await operations["quote-check"](await operationInput(req), { signal: abort.signal }));
    res.setHeader("Content-Type", "text/event-stream"); res.setHeader("Cache-Control", "no-cache"); res.flushHeaders();
    try {
      const result = await operations["quote-check"](await operationInput(req), { signal: abort.signal,
        quoteProgress: value => res.write(`data: ${JSON.stringify(value)}\n\n`) });
      res.write(`data: ${JSON.stringify({ done: true, counts: (result.data as { counts: unknown }).counts })}\n\n`);
    } catch (error) {
      if (!abort.signal.aborted) res.write(`data: ${JSON.stringify({ error: error instanceof ApplicationError
        ? error.message : "Checking stopped. Completed receipts are available to download." })}\n\n`);
    } finally { res.end(); }
  }));
  const uploads = new Set<AuthoritiesOperation>(["source-text", "source-quotes", "source-read", "excerpt-pages",
    "annotations", "import", "refresh", "discrepancies/actions", "pdf", "pdf-authority"]);
  const streamed = new Set<AuthoritiesOperation>(["source-text", "source-read", "sources", "build"]);
  for (const operation of Object.keys(operations) as AuthoritiesOperation[]) {
    if (operation === "capabilities" || operation === "quote-check") continue;
    // Gathering's steps go as events, each PDF in base64.
    const handle = async (req: Request, res: Response, progress?: (message: string) => void, event?: (value: unknown) => void) => {
      const abort = new AbortController(); res.once("close", () => abort.abort());
      await sendResult(res, operation, await operations[operation](await operationInput(req), { signal: abort.signal, progress,
        sourceProgress: event && ((value: unknown) => { const { attachment, ...step } = value as AuthoritiesSourceStep; event({ ...step,
          ...attachment && { attachment: { ...attachment, bytes: Buffer.from(attachment.bytes).toString("base64") } } }); }) }));
    };
    const middleware = operation === "build" ? [multipleFileUpload("files", 500, 16 * 1024 * 1024)]
      : uploads.has(operation) ? [singleFileUpload("file")] : [];
    router.post(`/${operation}`, ...middleware, streamed.has(operation) ? followedRoute(handle) : asyncRoute(handle));
  }
  return router;
}
