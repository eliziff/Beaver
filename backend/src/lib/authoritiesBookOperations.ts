/** Authorities' book & source operations, without verifier workbook/docx writers. */
import { AUTHORITIES_BOOK_SLOTS } from "mike/shared/authorities-sources.mjs";
import { reject } from "./applicationError";
import { structureNative } from "./structureNative";
import { attachBookFile, authoritiesBookFrontPdf, authoritiesSourceText, authorityAnnotations, bookSourceServices,
  buildAuthoritiesDraft, createAuthoritiesPreparation, excerptPageCounts, gatherAuthoritySources,
  resolveAuthoritiesSources } from "./authoritiesBook";
import { bindingExpectedSha256, decodeAuthoritiesUserAction, text } from "./authoritiesDraft";
import { sha256 } from "./hash";
import { attachedInput, createAuthoritiesSourceOperations, draft, inRuns, json, keptByPage,
  sourceBytes, standalonePdfInput, type OperationContext, type OperationsOptions } from "./authoritiesSourceOperations";

import type { AuthoritiesOperationInput, AuthoritiesRuntimeResult } from "mike/shared/runtime/authoritiesRuntime.mjs";

const MAX_BUILD_INPUT_BYTES = 512 * 1024 * 1024;

export function assertAuthoritiesBuildUploadSize(
  files: ReadonlyArray<{ size: number }>,
) {
  if (files.reduce((total, file) => total + file.size, 0) > MAX_BUILD_INPUT_BYTES)
    reject(413, "Authorities build files are too large together. Maximum total is 512 MB.");
}

export function createAuthoritiesBookOperations(options: OperationsOptions = {}) {
  const { citedCases = "resolve" } = options, services = { ...bookSourceServices, ...options.services };
  const shared = createAuthoritiesSourceOperations(options);
  const { bookPdf, ...bookOps } = inRuns({
    "sources": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const { progress, signal } = context, sourceProgress = context.sourceProgress ?? reject(400, "sources streams its steps");
      const onlyAuthorityId = input?.authorityId === undefined ? undefined : text(input.authorityId, 200);
      await gatherAuthoritySources(draft(input?.draft), { progress, signal,
        report: (actions, attachment) => sourceProgress({ actions, attachment }),
        found: () => sourceProgress({ actions: [], found: true }),
        resolve: (state, report) => resolveAuthoritiesSources(state, { ...services, render: (source) => structureNative().renderSourcePdf(source) },
          signal, onlyAuthorityId, progress, input?.keptOnly === true, citedCases, report),
        keep: async ({ filename, bytes, sourceSha256 }) => keptByPage(filename, bytes, sourceSha256, `stored:${sourceSha256}`) });
      return { data: {} };
    },
    "source-read": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const progress = context.progress, { state, role, bytes, source } = attachedInput(input);
      await createAuthoritiesPreparation(state).prepareText(role, { bytes, sourceSha256: source.sourceSha256,
        signal: context.signal, ...(progress ? { progress: (done: number, total: number) => progress(`${done}/${total}`) } : {}) });
      return { data: {} };
    },
    "annotations": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const { state, bytes, authority, source } = attachedInput(input, "bindingRole");
      return { data: await authorityAnnotations(state, { authorityId: authority.id, bindingRole: source.bindingRole, bytes,
        recognize: false, signal: context.signal }) };
    },
    "book-front": async (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> => {
      const actions = Array.isArray(input?.actions) && input.actions.length <= 3 ? input.actions as unknown[]
        : reject(400, "actions are invalid");
      const counted = input?.excerptPages === undefined ? {} : typeof input.excerptPages === "string"
        ? json(input.excerptPages, "excerptPages") : input.excerptPages;
      const excerptPages = counted && typeof counted === "object" && Object.values(counted).every((pages) =>
        Number.isSafeInteger(pages) && (pages as number) > 0) ? counted as Record<string, number> : reject(400, "excerptPages is invalid");
      return { data: null, files: [{ role: "output", mimeType: "application/pdf",
        bytes: await authoritiesBookFrontPdf(draft(input?.draft), actions.map(decodeAuthoritiesUserAction),
          String(input?.title ?? ""), excerptPages) }] };
    },
    "excerpt-pages": async (input: AuthoritiesOperationInput, context: OperationContext): Promise<AuthoritiesRuntimeResult> => {
      const { state, role, bytes, authority, source } = attachedInput(input);
      const read = authoritiesSourceText(state);
      const own = await read(role, { bytes, sourceSha256: source.sourceSha256, signal: context.signal });
      const counts = await excerptPageCounts(state, async (item) => item.bindingRole === role ? own : read(item.bindingRole,
        { sourceSha256: item.sourceSha256, signal: context.signal } as Parameters<typeof read>[1]).catch(() => null), authority.id);
      return { data: { authorityId: authority.id, pages: counts[authority.id] ?? null } };
    },
    bookPdf: async (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> => {
      const { current, filename, bytes, keep } = await standalonePdfInput(input);
      const slot = AUTHORITIES_BOOK_SLOTS.find(value => value === input?.slot)
        ?? reject(400, "Book-part slot is invalid");
      return { data: await attachBookFile(current, { slot, filename, bytes, keep }) };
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
        const role = roleNames[index], bytes = sourceBytes(file);
        const expectedHash = bindingExpectedSha256(state.bindings[role]);
        const sourceSha256 = expectedHash && sha256(bytes) === expectedHash ? expectedHash
          : reject(409, "An attached PDF changed. Add the current file before continuing.");
        return { role, filename: file.filename, bytes, sourceSha256 };
      });
      const { built } = await buildAuthoritiesDraft(state, { title, workProduct: { id, revision }, files: buildFiles,
        signal: context.signal, progress: context.progress, sources: services });
      return { data: { receipt: built.receipt }, files: Object.values(built.artifacts).filter((artifact) => artifact !== undefined) };
    },
  });
  return {
    ...shared,
    ...bookOps,
    "pdf": (input: AuthoritiesOperationInput): Promise<AuthoritiesRuntimeResult> =>
      input?.authority_id !== undefined ? shared.pdf(input) : bookPdf(input),
  };
}
