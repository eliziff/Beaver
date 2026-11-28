/** Authorities' operations: every app's (authoritiesSourceOperations.ts), with the book of authorities' own: a source read
 *  as the book reads it, an excerpt's pages, a source's highlights, the book's front, a book
 *  part attached, and the book built. Its sources' step typesets a PDF from a provider's text where there is no original. */
import { AUTHORITIES_BOOK_SLOTS } from "mike/shared/authorities-sources.mjs";
import { reject } from "./applicationError";
import { excerptPageCounts } from "./authoritiesBuild";
import { structureNative } from "./structureNative";
import { bookSourceServices, gatherAuthoritySources, resolveAuthoritiesSources } from "./authoritiesBookSources";
import { authoritiesSourceText, createAuthoritiesPreparation } from "./authoritiesPreparation";
import { attachBookFile, authoritiesBookFrontPdf, authorityAnnotations, buildAuthoritiesDraft } from "./authoritiesBookCore";
import { sha256 } from "./hash";
import { decodeAuthoritiesUserAction, text } from "./authoritiesActionContract";
import { attachedInput, createAuthoritiesSourceOperations, draft, fileResult, inRuns, json, keptByPage,
  sourceBytes, standalonePdfInput, value, type OperationContext, type OperationsOptions } from "./authoritiesSourceOperations";

import type { AuthoritiesOperationInput, AuthoritiesRuntimeResult } from "mike/shared/runtime/authoritiesRuntime.mjs";

const MAX_BUILD_INPUT_BYTES = 512 * 1024 * 1024;

export function assertAuthoritiesBuildUploadSize(
  files: ReadonlyArray<{ size: number }>,
) {
  if (files.reduce((total, file) => total + file.size, 0) > MAX_BUILD_INPUT_BYTES)
    reject(413, "Authorities build files are too large together. Maximum total is 512 MB.");
}

export function createAuthoritiesOperations(options: OperationsOptions = {}) {
  const { citedCases = "resolve" } = options, services = { ...bookSourceServices, ...options.services };
  const shared = createAuthoritiesSourceOperations(options);
  return { ...shared, ...inRuns({
    // Every app's lookups, and then each authority's PDF fetched or, where there is no original, typeset from its
    // provider's text for the book: each step goes to the page as it is made (`sourceProgress`), which keeps the PDF
    // and saves the step.
    "sources": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const { progress, signal } = context, sourceProgress = context.sourceProgress ?? reject(400, "sources streams its steps");
      const onlyAuthorityId = input?.authorityId === undefined ? undefined : text(input.authorityId, 200);
      await gatherAuthoritySources(draft(input?.draft), { progress, signal,
        report: (actions, attachment) => sourceProgress({ actions, attachment }),
        found: () => sourceProgress({ actions: [], found: true }),
        resolve: (state, report) => resolveAuthoritiesSources(state, { ...services, render: (source) => structureNative().renderSourcePdf(source) },
          signal, onlyAuthorityId, progress, input?.keptOnly === true, citedCases, report),
        keep: async ({ filename, bytes, sourceSha256 }) => keptByPage(filename, bytes, sourceSha256, `stored:${sourceSha256}`) });
      return value({});
    },
    "source-read": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const progress = context.progress, { state, role, bytes, source } = attachedInput(input);
      await createAuthoritiesPreparation(state).prepareText(role, { bytes, sourceSha256: source.sourceSha256,
        signal: context.signal, ...(progress ? { progress: (done: number, total: number) => progress(`${done}/${total}`) } : {}) });
      return value({});
    },
    // The source is read as a build reads it, so a source read ahead or built is not read again; the page has no
    // recognition queue of its own, so reading it recognizes what the draft's scan setting asks for.
    "annotations": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const { state, bytes, authority, source } = attachedInput(input, "bindingRole");
      return value(await authorityAnnotations(state, { authorityId: authority.id, bindingRole: source.bindingRole, bytes,
        recognize: true, signal: context.signal }));
    },
    "book-front": async (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> => {
      const actions = Array.isArray(input?.actions) && input.actions.length <= 3 ? input.actions as unknown[]
        : reject(400, "actions are invalid");
      // The pages each excerpted authority keeps, as "excerpt-pages" counted them in the runtime that reads sources.
      const counted = input?.excerptPages === undefined ? {} : typeof input.excerptPages === "string"
        ? json(input.excerptPages, "excerptPages") : input.excerptPages;
      const excerptPages = counted && typeof counted === "object" && Object.values(counted).every((pages) =>
        Number.isSafeInteger(pages) && (pages as number) > 0) ? counted as Record<string, number> : reject(400, "excerptPages is invalid");
      return fileResult(null, [{ role: "output", mimeType: "application/pdf",
        bytes: await authoritiesBookFrontPdf(draft(input?.draft), actions.map(decodeAuthoritiesUserAction),
          String(input?.title ?? ""), excerptPages) }]);
    },
    // An excerpt's pages for the index preview, one PDF at a time: the PDF given is read as a build reads
    // it (a build then finds it read), and its authority's pages counted once all its PDFs are read.
    "excerpt-pages": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const { state, role, bytes, authority, source } = attachedInput(input);
      const read = authoritiesSourceText(state);
      const own = await read(role, { bytes, sourceSha256: source.sourceSha256, signal: context.signal });
      const counts = await excerptPageCounts(state, async (item) => item.bindingRole === role ? own : read(item.bindingRole,
        { sourceSha256: item.sourceSha256, signal: context.signal } as Parameters<typeof read>[1]).catch(() => null), authority.id);
      return value({ authorityId: authority.id, pages: counts[authority.id] ?? null });
    },
    // A book part (cover, index, brief) is the book's; an authority's PDF is attached as every app attaches it.
    "pdf": async (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> => {
      if (input?.authority_id !== undefined) return shared.pdf(input);
      const { current, filename, bytes, keep } = await standalonePdfInput(input);
      const slot = AUTHORITIES_BOOK_SLOTS.find(value => value === input?.slot)
        ?? reject(400, "Book-part slot is invalid");
      return value(await attachBookFile(current, { slot, filename, bytes, keep }));
    },
    "build": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      let raw: unknown, roles: unknown;
      try { raw = json(input?.draft, "draft"); roles = json(input?.roles, "roles"); }
      catch { reject(400, "draft and roles must be JSON"); }
      const state = draft(raw), files = Array.isArray(input.files) ? input.files : [];
      assertAuthoritiesBuildUploadSize(files.map(file => ({ size: file.bytes.length })));
      if (!Array.isArray(roles) || roles.length !== files.length ||
          !roles.every((role) => typeof role === "string" && role.length <= 300))
        reject(400, "Authorities build inputs are invalid");
      const roleNames = roles as string[];
      if (new Set(roleNames).size !== roleNames.length) reject(400, "Duplicate source roles are invalid");
      const id = String(input?.id ?? ""), revision = Number(input?.revision), title = String(input?.title ?? "").trim();
      if (!id || !title || title.length > 300 || !Number.isSafeInteger(revision) || revision < 1)
        reject(400, "Authorities build identity is invalid");
      const buildFiles = files.map((file, index) => {
        const role = roleNames[index], bytes = sourceBytes(file), binding = state.bindings[role];
        const expectedHash = binding?.kind === "local-file" ? binding.lastSeen.sha256
          : binding?.kind === "document" && binding.version !== "latest" ? binding.version.sha256 : null;
        const sourceSha256 = expectedHash && sha256(bytes) === expectedHash ? expectedHash
          : reject(409, "An attached PDF changed. Add the current file before continuing.");
        return { role, filename: file.filename, bytes, sourceSha256 };
      });
      const { built } = await buildAuthoritiesDraft(state, { title, workProduct: { id, revision }, files: buildFiles,
        signal: context.signal, progress: context.progress, sources: services });
      return fileResult({ receipt: built.receipt }, Object.values(built.artifacts).filter((artifact) => artifact !== undefined));
    },
  }) };
}
