/** Workbook ("[CHECKED]") and verified Word outputs from a completed quote verification. */
import { reject } from "../applicationError";
import type { AuthoritiesDraft } from "../authoritiesDraft";
import { structureNative } from "../structureNative";
import { alrCheckedWorkbook, type AlrModel, type AlrWorkbookOptions } from "./checkedWorkbook";
import { verifyQuotations, type AttachedSources, type QuoteVerification } from "./verifier";
import { wordResult, type WordCitation, type WordCopy, type WordResult } from "./wordResult";
import { docxWrites, wordWrites } from "./wordWrites";

export type { AlrModel, AlrWorkbookOptions, WordCitation, WordCopy, WordResult };

/** "[CHECKED] <stem>.xlsx" for a check of the draft, and its results read onto the document's text (each note's parts
 *  and links, each quotation's corrections), for a Word copy or Word's pane. */
export async function verificationResults(filename: string, draft: AuthoritiesDraft, check: QuoteVerification, input: {
  options?: AlrWorkbookOptions; model?: AlrModel; attached?: AttachedSources; wordCitation?: WordCitation;
  signal?: AbortSignal; progress?: (message: string) => void;
} = {}) {
  const documents = input.attached && new Map([...input.attached].map(([id, { document }]) => [id, document]));
  const written = await alrCheckedWorkbook(filename, draft, check, input.options, input.model, input.signal, documents,
    input.progress);
  return { ...written, word: wordResult(draft, check, written.rows, input.wordCitation ?? "first") };
}

/** The draft's Word document with the results written into it as `copy` says: tracked or highlighted quotations, and
 *  links on the citations. Only a draft imported from a Word document has one. */
export async function writeVerifiedWordCopy(draft: AuthoritiesDraft, bytes: Uint8Array, word: WordResult, copy: WordCopy,
  author: string) {
  if (draft.import.kind !== "document" || draft.import.fileType !== "docx")
    reject(400, "Only a document added as a Word document has a Word copy.");
  const writes = docxWrites(wordWrites(word, copy));
  const { bytes: written, written: placed } = await structureNative().docxWriteSpans(bytes, draft.units, writes, author);
  return { bytes: written, writes: writes.length, written: placed.filter(Boolean).length };
}

/** A Word document's citations linked to their sources, at their pinpoints, as the verifier links them: its quotations
 *  are located, not compared, and nothing else in it changes. */
export async function linkWordCitations(draft: AuthoritiesDraft, bytes: Uint8Array, author: string, input: {
  signal?: AbortSignal; progress?: (message: string) => void } = {}) {
  const check = await verifyQuotations(draft, { compare: false, quotations: "text", signal: input.signal });
  const { word } = await verificationResults(draft.import.kind === "document" ? draft.import.filename : "document",
    draft, check, { signal: input.signal, progress: input.progress });
  return writeVerifiedWordCopy(draft, bytes, word, { quotations: null, links: true, correction: "marked" }, author);
}
