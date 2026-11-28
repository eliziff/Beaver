import {
  actOnAuthorities,
  attachAuthoritiesBookPdf,
  attachAuthoritiesLibraryPdf,
  attachAuthorityPdf,
  authoritiesPdfAuthority,
  buildAuthorities,
  createAuthorities,
  refreshAuthorities,
  gatherAuthoritiesSources, applyGatheredAuthorities,
  prepareAuthoritiesAnnotations,
  authoritiesSourceOcr,
  authoritiesWordToPdf,
  authoritiesBookFront,
  refreshAuthoritiesInput,
  reviewAuthorities,
  resolveAuthoritiesDiscrepancy,
  uploadAuthoritiesDocument,
} from "@/app/lib/api/authorities";
import {
  createWorkProduct,
  deleteWorkProduct,
  duplicateWorkProduct,
  getWorkProduct,
  getWorkProductResolution,
  listWorkProductMetadata,
  listWorkProducts,
  updateWorkProduct,
} from "@/app/lib/api/workProducts";
import { downloadDocument, getDocument, readDocumentFile, getDocumentPdfQuotes, getDocumentPdfTextLayer } from "@/app/lib/api/documents";
import { pdfProgress, waitForPdfPreparation } from "@/app/lib/pdfPreparation";
import type { WorkProductStore } from "@/app/lib/workProducts";
import { watchedFolder } from "@/app/lib/standaloneWorkProducts";
import { getUserProfile, updateUserProfile } from "@/app/lib/api/account";
import { draftChanges, gatheredSaves, renameDraft, type AuthoritiesHost, type AuthoritiesSourceIssue } from "./host";

const changes = draftChanges();
const drafts: WorkProductStore = {
  list: listWorkProducts, get: getWorkProduct, create: createWorkProduct,
  listMetadata: listWorkProductMetadata,
  update: updateWorkProduct, duplicate: duplicateWorkProduct, remove: deleteWorkProduct,
};

async function prepareSourcePdfs(draft: Parameters<AuthoritiesHost["build"]>[0],
    progress?: (message: string) => void, signal?: AbortSignal) {
    if (draft.state.outputMode !== "table" || draft.state.settings.finalPdf) {
      const unavailable = draft.state.settings.allowIncomplete
        ? (await getWorkProductResolution(draft.id)).inputs : {};
      const sources = new Map(draft.state.authorityOrder.flatMap((authorityId) => {
        const authority = draft.state.authorities[authorityId];
        if (!authority || authority.excluded || authority.source.kind !== "attached") return [];
        return authority.source.sources.flatMap((source) => {
          if (unavailable[source.bindingRole]?.status === "missing") return [];
          const binding = draft.state.bindings[source.bindingRole];
          return binding?.kind === "document"
            ? [[binding.documentId, source.filename] as const] : [];
        });
      }));
      await Promise.all([...sources].map(async ([documentId, filename]) => {
        progress?.(`Preparing ${filename}`);
        await waitForPdfPreparation(documentId,
          (status) => progress?.(`${filename}: ${status}`), signal,
          draft.state.settings.scannedPdfPolicy !== "page-margin");
      }));
    }
}

/** The document and attached source an authority role is bound to. */
function boundSource(draft: Parameters<NonNullable<AuthoritiesHost["readSource"]>>[0], role: string) {
  const binding = draft.state.bindings[role];
  const source = Object.values(draft.state.authorities).flatMap(authority => authority.source.kind === "attached"
    ? authority.source.sources : []).find(item => item.bindingRole === role);
  if (binding?.kind !== "document" || !source) throw new Error("This source is unavailable.");
  return { binding, source };
}
function attachedDocument(draft: Parameters<NonNullable<AuthoritiesHost["readSource"]>>[0], role: string) {
  const { binding, source } = boundSource(draft, role);
  return { documentId: binding.documentId, versionId: binding.version === "latest" ? undefined : binding.version.versionId,
    sourceSha256: source.sourceSha256 };
}
async function sourceVersion(draft: Parameters<NonNullable<AuthoritiesHost["readSource"]>>[0], role: string) {
  const { binding, source } = boundSource(draft, role);
  if (binding.version !== "latest") return { documentId: binding.documentId, versionId: binding.version.versionId };
  const metadata = await getDocument(binding.documentId);
  if (!metadata.current_version_id || metadata.source_sha256 !== source.sourceSha256)
    throw new Error("This PDF changed. Relink the source before editing highlights.");
  return { documentId: binding.documentId, versionId: metadata.current_version_id };
}

export const beaverAuthoritiesHost: AuthoritiesHost = {
  async prepareAnnotations(draft, authorityId, role, _file, signal) {
    const authority = draft.state.authorities[authorityId];
    const source = authority?.source.kind === "attached" ? authority.source.sources.find(source => source.bindingRole === role) : null;
    if (!source) throw new Error("This source is unavailable.");
    return prepareAuthoritiesAnnotations(draft.id, authorityId, role, source.sourceSha256, signal,
      draft.state.settings.passageMarking);
  },
  mode: "beaver",
  wordToPdf: authoritiesWordToPdf,
  filingContact: { get: async () => (await getUserProfile()).filingContact,
    save: async (filingContact) => { await updateUserProfile({ filingContact }); } },
  drafts,
  async create({ source, title, projectId, settings }) {
    const imported = source.kind === "file"
      ? { kind: "document" as const,
        documentId: (await uploadAuthoritiesDocument(source.selected.file, projectId)).id,
        version: "latest" as const }
      : source.kind === "document"
        ? { kind: "document" as const, documentId: source.document.id,
          version: "latest" as const }
        : source;
    return createAuthorities({ source: imported, title, projectId, settings });
  },
  act: (id, action) => changes(id, () => actOnAuthorities(id, action)),
  rename: renameDraft(changes, drafts),
  refresh: (id) => changes(id, () => refreshAuthorities(id)),
  review: reviewAuthorities,
  resolveDiscrepancy: (id, input) => changes(id, () => resolveAuthoritiesDiscrepancy(id, input)),
  async prepareSources(id, options = {}) {
    const saves = gatheredSaves((actions) => changes(id, () => applyGatheredAuthorities(id, actions)), options);
    await gatherAuthoritiesSources(id, options.signal, options.authorityId, options.progress,
      (step) => saves.step(step.actions, step.found));
    await saves.done();
    return changes(id, () => getWorkProduct(id));
  },
  relinkSource: (id, role) => changes(id, () => refreshAuthoritiesInput(id, role)),
  attach: (id, authorityId, selected, language = "en") =>
    changes(id, () => attachAuthorityPdf(id, authorityId, selected.file, language, selected.autoFetched)),
  attachBookPdf: (id, slot, selected) => changes(id, () => attachAuthoritiesBookPdf(id, slot, selected.file)),
  pdfAuthority: async (product, file) => (await authoritiesPdfAuthority(product.id, file)).authorityId,
  watchedFolder,
  attachLibraryPdf(id, document, target) {
    const versionId = document.current_version_id;
    if (!versionId) throw new Error("The selected Library file is unavailable.");
    return changes(id, () => attachAuthoritiesLibraryPdf(id, document.id, versionId, target));
  },
  async readSource(draft, role, signal) {
    const resolved = await sourceVersion(draft, role);
    signal?.throwIfAborted();
    const response = await readDocumentFile(resolved.documentId, resolved.versionId, true, signal);
    if (!response.ok) throw new Error(`This source is unavailable (${response.status}).`);
    return response.blob();
  },
  async readSourceText(draft, role, signal, pages) {
    const { documentId, versionId, sourceSha256 } = attachedDocument(draft, role);
    // The text endpoint resolves latest + verifies the displayed hash in the same request.
    return getDocumentPdfTextLayer(documentId, versionId, signal, pages, sourceSha256);
  },
  async sourceQuotes(draft, role, quotes, signal) {
    const { documentId, versionId, sourceSha256 } = attachedDocument(draft, role);
    return getDocumentPdfQuotes(documentId, versionId, quotes, signal, sourceSha256);
  },
  sourceOcr: { progress: pdfProgress,
    start: (id, roles, pages) => authoritiesSourceOcr(id, roles, false, pages),
    cancel: (id, roles) => authoritiesSourceOcr(id, roles, true) },
  bookFront: authoritiesBookFront,
  // In the draft's turn: its outputs are saved with the draft they were built from.
  build: (draft, progress, signal) => changes(draft.id, async () => {
    await prepareSourcePdfs(draft, progress, signal);
    progress?.("Building outputs");
    return buildAuthorities(draft.id, signal, progress);
  }),
  download: (documentId, versionId) =>
    downloadDocument(documentId, versionId).then(({ blob }) => blob),
  async inspectDraft(draft) {
    const resolved = await getWorkProductResolution(draft.id);
    // A "changed" input only means the last build read an older Library version; the next
    // build reads the current one, so it is not an issue.
    const issues = Object.entries(resolved.inputs).flatMap<[string, AuthoritiesSourceIssue]>(([role, input]) =>
      input.status === "missing" ? [[role, { status: "missing" as const,
        reason: input.reason === "deleted" ? "deleted" as const : "unavailable" as const }]] : []);
    return { sourceIssues: Object.fromEntries(issues) };
  },
};
