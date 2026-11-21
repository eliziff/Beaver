import { Router, type Response } from "express";
import { z } from "mike/shared/runtime/schema.mjs";
import { textField } from "mike/shared/runtime/textField.mjs";
import { requireAuth } from "../middleware/auth";
import { applicationScope, reject } from "../lib/applicationError";
import { asyncRoute } from "../lib/asyncRoute";
import { pageRequest, pageResponse } from "../lib/pagination";
import { requestAbortController } from "../lib/httpStreaming";
import { proposalRoute } from "../lib/proposalRoute";
import { researchFileActionSchema } from "../lib/researchFile";
import { researchCaptureRuleSchema } from "../lib/researchFileQuery";
import { researchSelectionSchema } from "../lib/researchSelection";
import { researchFindingReferenceSchema } from "mike/shared/runtime/researchFindingReference.mjs";
import { researchMemoFindingsSchema } from "../lib/researchMemo";
import type { SourceWorkspaceApplication } from "../lib/sourceWorkspaceApplication";

import { researchImportDesignSchema } from "../lib/tabular/researchImport";
import { researchLabelDesignSchema, type ProposalProgress } from "../lib/researchLabelDesign";

const id = textField(200), revision = z.number().int().nonnegative();
const page = { offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50) };
const placement = { title: textField(200).optional(),
  projectId: id.nullish(), folderId: id.nullish() };
const query = z.object({ version_id: id, working_revision: revision,
  text: textField(10_000).optional(),
  syntax: z.enum(["literal", "terms"]), target: z.enum(["sources", "passages"]),
  sourceIds: z.array(id).max(10_000).optional(), labelIds: z.array(id).max(1_000).optional(),
  evidenceIds: researchSelectionSchema.shape.evidenceIds, members: researchSelectionSchema.shape.members,
  findingRefs: researchSelectionSchema.shape.findingRefs,
  unlabelled: z.boolean().optional(), rules: z.array(researchCaptureRuleSchema).max(50).optional(),
  conflict: z.enum(["prompt", "first", "longer", "shorter", "append"]).optional(),
  after: z.string().max(4096).optional(), limit: z.number().int().min(1).max(5_000).optional(),
}).strict().refine((input) => Boolean(input.text) !== Boolean(input.rules?.length),
  "Supply either text or capture rules");

const tableFields = z.object({ selection: researchSelectionSchema.optional(), tableId: id.optional(),
  columnIndex: z.number().int().min(0).max(10_000).optional(),
  chatId: id.optional(), messageIds: z.array(id).min(1).max(100).optional(),
  rows: z.enum(["sources", "passages"]).optional(), labelId: id.optional(),
  findingRefs: z.array(researchFindingReferenceSchema).min(1).max(10_000).optional(),
  design: researchImportDesignSchema.optional(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  request: textField(4_000).optional(), model: textField(200).optional(),
  reasoningEffort: textField(20).optional(),
  repropose: z.boolean().optional(),
}).strict();
const tableInput = tableFields.refine((input) => !input.messageIds || !!input.chatId, "Select a chat for the chosen messages");
const labelInput = tableFields.omit({ design: true })
  .extend({ design: researchLabelDesignSchema.optional(), currentDesign: researchLabelDesignSchema.optional(),
    proposalId: z.guid().optional(), conversationId: id.optional() }).strict()
  .refine((input) => !input.messageIds || !!input.chatId, "Select a chat for the chosen messages")
  .refine((input) => !(input.request && input.design), "Describe a label set or apply a proposed one");

export function createSourceWorkspacesRouter(app: SourceWorkspaceApplication) {
  const router = Router(), scope = applicationScope;
  router.use(requireAuth);
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "private, no-store"); next(); });
  router.post("/", asyncRoute(async (req, res) => {
    const input = z.object({ ...placement, title: placement.title.unwrap() }).strict().parse(req.body);
    res.status(201).json(await app.create(scope(res), input, { executor: "human" }));
  }));
  router.post("/ensure", asyncRoute(async (req, res) => {
    const input = z.object({ ...placement, chatId: id.optional(), tableId: id.optional() }).strict()
      .refine(({ chatId, tableId }) => Boolean(chatId) !== Boolean(tableId), "Choose a chat or table").parse(req.body);
    res.json(await app.ensure(scope(res), input, { executor: "human" }));
  }));
  router.get("/:id", asyncRoute(async (req, res) => {
    res.json(await app.get(scope(res), id.parse(req.params.id)) ?? reject(404, "Sources workspace not found"));
  }));
  router.get("/:id/items", asyncRoute(async (req, res) => {
    const documentId = id.parse(req.params.id), input = z.object({ kind: z.enum(["passages", "evidence", "queries", "history"]),
      source_id: id.optional() }).parse(req.query), first = await app.revision(scope(res), documentId,
      { kind: input.kind, sourceId: input.source_id }),
      filters = { document_id: documentId, content_revision: first.contentRevision,
        kind: input.kind, source_id: input.source_id ?? null },
      { after, limit } = pageRequest<[number]>(req.query as Record<string, unknown>, "research-items", filters, ["number"]),
      result = await app.items(scope(res), documentId, { kind: input.kind, sourceId: input.source_id,
        offset: after?.[0] ?? 0, limit });
    if (result.contentRevision !== first.contentRevision) reject(409, "The workspace changed. Reload its items.");
    res.json({ ...pageResponse("research-items", filters, { items: result.items,
      nextAfter: result.nextOffset === null ? null : [result.nextOffset] }), total: result.total });
  }));
  router.get("/:id/citation", asyncRoute(async (req, res) => {
    const input = z.object({ source_id: id, evidence_id: id.optional() }).strict().parse(req.query);
    res.json(await app.citation(scope(res), id.parse(req.params.id), input.source_id, input.evidence_id));
  }));
  router.post("/:id/actions", asyncRoute(async (req, res) => {
    const input = z.object({ version_id: id, working_revision: revision, action: researchFileActionSchema }).strict().parse(req.body),
      { file, ...result } = await app.update(scope(res), id.parse(req.params.id), {
        versionId: input.version_id, workingRevision: input.working_revision, action: input.action },
      { operation: { executor: "human" } });
    res.json({ ...file, ...result });
  }));
  router.post("/:id/query", asyncRoute(async (req, res) => {
    const { version_id, working_revision, ...input } = query.parse(req.body),
      result = await app.query(scope(res), id.parse(req.params.id), { ...input,
        versionId: version_id, workingRevision: working_revision },
      { signal: requestAbortController(req, res).signal, operation: { executor: "human" } });
    res.json({ file: result.file, receipt: result.receipt, coverage: result.coverage });
  }));
  router.get("/:id/views", asyncRoute(async (req, res) => {
    res.json(await app.views(scope(res), id.parse(req.params.id)));
  }));
  router.get("/:id/findings", asyncRoute(async (req, res) => {
    const { source_ids, message_id, ...input } = z.object({ ...page, chatId: id.optional(), message_id: id.optional(),
      source_ids: z.string().max(20_000).optional(), pattern: textField(256).optional() }).strict().parse(req.query);
    res.json(await app.findings(scope(res), id.parse(req.params.id), { ...input,
      ...(message_id ? { messageIds: [message_id] } : {}),
      ...(source_ids ? { sourceIds: source_ids.split(",") } : {}) }));
  }));
  router.post("/:id/memo", asyncRoute(async (req, res) => {
    const { version_id, working_revision, ...input } = researchMemoFindingsSchema.extend({
      version_id: id, working_revision: revision }).parse(req.body);
    res.json(await app.memo(scope(res), id.parse(req.params.id), { ...input,
      versionId: version_id, workingRevision: working_revision }, { operation: { executor: "human" } }));
  }));
  router.post("/:id/bind", asyncRoute(async (req, res) => {
    const input = z.object({ chatId: id.optional(), tableId: id.optional(), selection: researchSelectionSchema.optional() }).strict()
      .refine(({ chatId, tableId }) => Boolean(chatId) !== Boolean(tableId), "Choose a chat or table").parse(req.body);
    res.json(await app.bind(scope(res), id.parse(req.params.id), input, { executor: "human" }));
  }));
  const proposal = <I>(parse: (body: unknown) => I, run: (res: Response, documentId: string, input: I, signal: AbortSignal,
    progress: (event: ProposalProgress) => void) => Promise<unknown>) =>
    proposalRoute(parse, (req, res, input, signal, progress) => run(res, id.parse(req.params.id), input, signal, progress));
  router.post("/:id/table/preview", proposal((body) => tableInput.parse(body), (res, documentId, input, signal, progress) =>
    app.previewTable(scope(res), documentId, input, signal, progress)));
  router.post("/:id/table", asyncRoute(async (req, res) => {
    const input = tableInput.parse(req.body ?? {});
    if (input.request) reject(400, "Preview an assisted layout before creating it");
    res.json(await app.table(scope(res), id.parse(req.params.id), input, { executor: "human" }));
  }));
  router.post("/:id/labels/preview", proposal((body) => labelInput.parse(body), (res, documentId, input, signal, progress) =>
    app.previewLabels(scope(res), documentId, input, signal, progress)));
  router.post("/:id/labels", asyncRoute(async (req, res) => {
    const input = labelInput.parse(req.body ?? {});
    if (!input.design) reject(400, "Review a proposed label set before applying it");
    res.json(await app.applyLabels(scope(res), id.parse(req.params.id), input, { executor: "human" }));
  }));
  return router;
}
