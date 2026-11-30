/** Verifier workbook ("[CHECKED]") and verified Word copy operations, outside the standalone book bundle. */
import type { AuthoritiesOperationInput, AuthoritiesRuntimeResult } from "mike/shared/runtime/authoritiesRuntime.mjs";
import { reject } from "./applicationError";
import { attachedSourceDocuments, type QuoteVerification } from "./quoteVerification/verifier";
import { verificationResults, writeVerifiedWordCopy, type AlrWorkbookOptions,
  type WordCitation, type WordCopy, type WordResult } from "./quoteVerification/workbookOutputs";
import { draft, inRuns, requiredSource, sourceBytes, type OperationContext, type OperationsOptions } from "./authoritiesSourceOperations";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export function createAuthoritiesVerifierOperations({ verifierModel = () => null }: Pick<OperationsOptions, "verifierModel"> = {}) {
  return inRuns({
    "verify-workbook": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const state = draft(input.draft);
      if (state.import.kind !== "document") reject(400, "The draft has no imported document.");
      const citation = input.wordCitation ?? "first";
      if (citation !== "first" && citation !== "best") reject(400, "Invalid Word citation choice.");
      const run = verifierModel(input.model, (message) => context.progress?.(message));
      const written = await verificationResults(state.import.kind === "document" ? state.import.filename : "document",
        state, input.check as QuoteVerification, { options: (input.options ?? {}) as AlrWorkbookOptions, model: run?.model,
          attached: await attachedSourceDocuments(state, (input.sources ?? []) as Array<{ role: string; bytes: Uint8Array }>,
            context.signal),
          wordCitation: citation as WordCitation, signal: context.signal, progress: (message) => context.progress?.(message) });
      return { data: { references: written.references, ...run ? { model: run.stats } : {} }, files: [
        { role: "workbook", filename: written.name, mimeType: XLSX, bytes: written.workbook },
        { role: "word", filename: "word.json", mimeType: "application/json", bytes: new TextEncoder().encode(JSON.stringify(written.word)) },
        ...written.sidecar ? [{ role: "sidecar", filename: written.sidecar.name, mimeType: "application/json",
          bytes: new TextEncoder().encode(JSON.stringify(written.sidecar.value, null, 2)) }] : []] };
    },
    "verify-docx": async (input: AuthoritiesOperationInput, _context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const state = draft(input.draft), file = requiredSource(input);
      const written = await writeVerifiedWordCopy(state, sourceBytes(file), input.word as WordResult, input.copy as WordCopy,
        typeof input.author === "string" && input.author.trim() ? input.author.trim().slice(0, 100) : "Beaver");
      return { data: { writes: written.writes, written: written.written }, files: [{ role: "docx",
        filename: state.import.kind === "document" ? state.import.filename : file.filename, mimeType: DOCX, bytes: written.bytes }] };
    },
  });
}
