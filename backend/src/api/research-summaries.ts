import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, count, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  researchCorpusSourceHeads,
  researchCorpusSources,
  researchSourceObjects,
  researchSourceChunks,
  researchSummaryEvidenceAnchors,
  researchSummaryInputs,
  researchSummaryNodes
} from "../db/schema.js";
import {
  cancelResearchSummaryJob,
  createOrReuseResearchSummaryJob,
  findResearchSummaryJobByPublicId,
  listResearchSummaryJobs,
  loadResearchSummaryOutboundPolicy,
  type ResearchSummaryJobRow,
  retryResearchSummaryJob
} from "../lib/research-summary-store.js";
import { loadResearchSummaryConfig } from "../lib/research-summary-model.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import { authedProcedure, router } from "../trpc.js";

const projectId = z.number().int().positive();
const corpusSourceId = z.number().int().positive();
const summaryJobId = z.string().uuid();
const requestKey = z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9._:-]+$/);
const expectedVersion = z.number().int().positive();
const SUMMARY_LEVEL_RANK = { chunk: 0, section: 1, document: 2 } as const;

const listInput = z.object({
  projectId,
  corpusSourceId: corpusSourceId.optional(),
  status: z.enum(["queued", "running", "completed", "failed", "cancelled"]).optional(),
  limit: z.number().int().min(1).max(100).default(30)
}).strict();

const byIdInput = z.object({ projectId, summaryJobId }).strict();
const transitionInput = z.object({ projectId, summaryJobId, expectedVersion }).strict();
const retryInput = z.object({
  projectId,
  summaryJobId,
  expectedVersion,
  confirmExternalProcessing: z.literal(true)
}).strict();

function jobDto(row: ResearchSummaryJobRow) {
  // requestKey/inputHash/checkpoint/lease/error/provider configuration and internal numeric
  // identifiers are worker control-plane data and must never reach the browser.
  return {
    publicId: row.publicId,
    projectId: row.projectId,
    corpusSourceId: row.corpusSourceId,
    status: row.status,
    phase: row.phase,
    version: row.version,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function processingDto() {
  const policy = loadResearchSummaryOutboundPolicy();
  try {
    return {
      enabled: policy !== "disabled",
      confirmationRequired: policy === "require_confirmation",
      modelAlias: loadResearchSummaryConfig().modelId
    };
  } catch {
    return { enabled: false, confirmationRequired: true, modelAlias: null };
  }
}

function safeStoreError(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  const code = typeof error === "object" && error !== null
    ? String((error as { code?: unknown; category?: unknown }).category
      ?? (error as { code?: unknown }).code ?? "")
    : "";
  if (code.includes("not_found") || code.includes("not_ready") || code.includes("revoked")
    || code.includes("missing") || code.includes("not_current")) {
    throw new TRPCError({ code: "NOT_FOUND", message: "摘要任务不存在" });
  }
  if (code.includes("approval") || code.includes("confirmation")) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "需要明确确认文献内容将由外部模型处理" });
  }
  if (code.includes("conflict") || code.includes("archived") || code.includes("state") || code.includes("version")) {
    throw new TRPCError({ code: "CONFLICT", message: "摘要任务已经变化，请刷新后重试" });
  }
  // Store errors can contain lineage hashes, worker state or provider diagnostics. The API
  // deliberately does not reflect error.message to an authenticated browser.
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "摘要任务暂时不可用，请稍后重试" });
}

async function requireJob(projectIdValue: number, publicId: string) {
  const row = await findResearchSummaryJobByPublicId(projectIdValue, publicId);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "摘要任务不存在" });
  return row;
}

function safeSectionPath(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((part): part is string => typeof part === "string")
    .slice(0, 16)
    .map((part) => part.slice(0, 200));
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

async function loadCurrentCompletedSummary(job: ResearchSummaryJobRow) {
  if (job.status !== "completed") return null;
  const [lineage] = await db.select({
    snapshotId: researchCorpusSourceHeads.snapshotId,
    ingestionJobId: researchCorpusSourceHeads.ingestionJobId,
    sourceStatus: researchCorpusSources.status,
    sourceRevokedAt: researchCorpusSources.revokedAt,
    objectRevokedAt: researchSourceObjects.revokedAt,
    objectDeletedAt: researchSourceObjects.deletedAt
  }).from(researchCorpusSourceHeads).innerJoin(
    researchCorpusSources,
    and(
      eq(researchCorpusSources.projectId, researchCorpusSourceHeads.projectId),
      eq(researchCorpusSources.id, researchCorpusSourceHeads.corpusSourceId)
    )
  ).innerJoin(
    researchSourceObjects,
    and(
      eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
      eq(researchSourceObjects.id, researchCorpusSources.objectId)
    )
  ).where(and(
    eq(researchCorpusSourceHeads.projectId, job.projectId),
    eq(researchCorpusSourceHeads.corpusSourceId, job.corpusSourceId)
  )).limit(1);
  if (!lineage || lineage.sourceStatus !== "ready" || lineage.sourceRevokedAt
    || lineage.objectRevokedAt || lineage.objectDeletedAt
    || lineage.snapshotId !== job.snapshotId || lineage.ingestionJobId !== job.ingestionJobId) return null;

  const nodeScope = and(
    eq(researchSummaryNodes.projectId, job.projectId),
    eq(researchSummaryNodes.corpusSourceId, job.corpusSourceId),
    eq(researchSummaryNodes.snapshotId, job.snapshotId),
    eq(researchSummaryNodes.ingestionJobId, job.ingestionJobId),
    eq(researchSummaryNodes.summaryJobId, job.id)
  );
  const [[totalRow], [nonReadyRow]] = await Promise.all([
    db.select({ value: count() }).from(researchSummaryNodes).where(nodeScope),
    db.select({ value: count() }).from(researchSummaryNodes).where(and(nodeScope, ne(researchSummaryNodes.status, "ready")))
  ]);
  const totalNodeCount = totalRow?.value ?? 0;
  const nodesTruncated = totalNodeCount > 1_000;
  if (totalNodeCount === 0 || (nonReadyRow?.value ?? 0) > 0) return null;
  const nodes = await db.select({
    id: researchSummaryNodes.id,
    publicId: researchSummaryNodes.publicId,
    status: researchSummaryNodes.status,
    level: researchSummaryNodes.level,
    ordinal: researchSummaryNodes.ordinal,
    outputHash: researchSummaryNodes.outputHash,
    summaryText: researchSummaryNodes.summaryText,
    sectionPath: researchSummaryNodes.sectionPath,
    coverage: researchSummaryNodes.coverage,
    createdAt: researchSummaryNodes.createdAt
  }).from(researchSummaryNodes).where(and(
    nodeScope,
    nodesTruncated ? inArray(researchSummaryNodes.level, ["section", "document"]) : undefined
  )).orderBy(asc(researchSummaryNodes.ordinal)).limit(1_001);

  // A completed marker must never make a partially built or invalidated tree readable.
  if (nodes.length === 0 || nodes.length > 1_000 || nodes.some((node) => node.status !== "ready"
    || typeof node.summaryText !== "string" || node.summaryText.length === 0 || node.summaryText.length > 20_000
    || typeof node.outputHash !== "string" || !/^[a-f0-9]{64}$/.test(node.outputHash))) return null;
  const requiredLevels = nodesTruncated ? ["section", "document"] : ["chunk", "section", "document"];
  if (!requiredLevels.every((level) => nodes.some((node) => node.level === level))) return null;
  const nodeIds = nodes.map((node) => node.id);
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const inputRows = await db.select({
    summaryNodeId: researchSummaryInputs.summaryNodeId,
    childSummaryNodeId: researchSummaryInputs.childSummaryNodeId
  }).from(researchSummaryInputs).where(and(
    eq(researchSummaryInputs.projectId, job.projectId),
    eq(researchSummaryInputs.corpusSourceId, job.corpusSourceId),
    eq(researchSummaryInputs.snapshotId, job.snapshotId),
    eq(researchSummaryInputs.ingestionJobId, job.ingestionJobId),
    eq(researchSummaryInputs.inputKind, "summary"),
    inArray(researchSummaryInputs.summaryNodeId, nodeIds),
    nodesTruncated ? inArray(researchSummaryInputs.childSummaryNodeId, nodeIds) : undefined
  )).orderBy(asc(researchSummaryInputs.ordinal)).limit(2_001);
  if (inputRows.length > 2_000 || inputRows.some((input) => input.childSummaryNodeId === null
    || !nodeById.has(input.summaryNodeId) || !nodeById.has(input.childSummaryNodeId))) return null;
  const childrenByNode = new Map<number, string[]>();
  const childIdsByNode = new Map<number, number[]>();
  const parentCount = new Map<number, number>();
  for (const input of inputRows) {
    const parent = nodeById.get(input.summaryNodeId)!;
    const child = nodeById.get(input.childSummaryNodeId!)!;
    if (SUMMARY_LEVEL_RANK[parent.level] < SUMMARY_LEVEL_RANK[child.level]) return null;
    const children = childrenByNode.get(input.summaryNodeId) ?? [];
    children.push(child.publicId);
    childrenByNode.set(input.summaryNodeId, children);
    const childIds = childIdsByNode.get(input.summaryNodeId) ?? [];
    childIds.push(child.id);
    childIdsByNode.set(input.summaryNodeId, childIds);
    parentCount.set(child.id, (parentCount.get(child.id) ?? 0) + 1);
  }
  const roots = nodes.filter((node) => (parentCount.get(node.id) ?? 0) === 0);
  if (!roots.length || roots.some((node) => node.level !== "document")
    || nodes.some((node) => (parentCount.get(node.id) ?? 0) > 1)) return null;
  const visited = new Set<number>();
  const visiting = new Set<number>();
  const visit = (nodeId: number): boolean => {
    if (visiting.has(nodeId)) return false;
    if (visited.has(nodeId)) return true;
    visiting.add(nodeId);
    for (const childId of childIdsByNode.get(nodeId) ?? []) if (!visit(childId)) return false;
    visiting.delete(nodeId);
    visited.add(nodeId);
    return true;
  };
  if (roots.some((root) => !visit(root.id)) || visited.size !== nodes.length) return null;

  const anchorRows = await db.select({
      summaryNodeId: researchSummaryEvidenceAnchors.summaryNodeId,
      anchorKey: researchSummaryEvidenceAnchors.anchorKey,
      ordinal: researchSummaryEvidenceAnchors.ordinal,
      quoteStart: researchSummaryEvidenceAnchors.quoteStart,
      quoteEnd: researchSummaryEvidenceAnchors.quoteEnd,
      quoteHash: researchSummaryEvidenceAnchors.quoteHash,
      claimHint: researchSummaryEvidenceAnchors.claimHint,
      chunkPublicId: researchSourceChunks.publicId,
      chunkContent: researchSourceChunks.content,
      pageStart: researchSourceChunks.pageStart,
      pageEnd: researchSourceChunks.pageEnd,
      sectionPath: researchSourceChunks.sectionPath
    }).from(researchSummaryEvidenceAnchors).innerJoin(
      researchSourceChunks,
      and(
        eq(researchSourceChunks.projectId, researchSummaryEvidenceAnchors.projectId),
        eq(researchSourceChunks.corpusSourceId, researchSummaryEvidenceAnchors.corpusSourceId),
        eq(researchSourceChunks.snapshotId, researchSummaryEvidenceAnchors.snapshotId),
        eq(researchSourceChunks.ingestionJobId, researchSummaryEvidenceAnchors.ingestionJobId),
        eq(researchSourceChunks.id, researchSummaryEvidenceAnchors.chunkId)
      )
    ).where(and(
      eq(researchSummaryEvidenceAnchors.projectId, job.projectId),
      eq(researchSummaryEvidenceAnchors.corpusSourceId, job.corpusSourceId),
      eq(researchSummaryEvidenceAnchors.snapshotId, job.snapshotId),
      eq(researchSummaryEvidenceAnchors.ingestionJobId, job.ingestionJobId),
      inArray(researchSummaryEvidenceAnchors.summaryNodeId, nodeIds)
    )).orderBy(asc(researchSummaryEvidenceAnchors.summaryNodeId), asc(researchSummaryEvidenceAnchors.ordinal)).limit(10_001);
  if (anchorRows.length > 10_000) return null;
  const anchorsByNode = new Map<number, Array<{
    anchorKey: string;
    chunkPublicId: string;
    quote: string;
    truncated: boolean;
    locator: { pageStart: number | null; pageEnd: number | null; sectionPath: string[] };
    claimHint: string | null;
  }>>();
  for (const anchor of anchorRows) {
      if (anchor.quoteStart < 0 || anchor.quoteEnd <= anchor.quoteStart || anchor.quoteEnd > anchor.chunkContent.length) return null;
      const exactQuote = anchor.chunkContent.slice(anchor.quoteStart, anchor.quoteEnd);
      if (!exactQuote || sha256(exactQuote) !== anchor.quoteHash) return null;
      const truncated = exactQuote.length > 500;
      const values = anchorsByNode.get(anchor.summaryNodeId) ?? [];
      if (values.length >= 100) return null;
      values.push({
        anchorKey: anchor.anchorKey,
        chunkPublicId: anchor.chunkPublicId,
        quote: exactQuote.slice(0, 500),
        truncated,
        locator: {
          pageStart: anchor.pageStart,
          pageEnd: anchor.pageEnd,
          sectionPath: safeSectionPath(anchor.sectionPath)
        },
        claimHint: anchor.claimHint?.slice(0, 500) ?? null
      });
      anchorsByNode.set(anchor.summaryNodeId, values);
  }
  // Every generated node must retain at least one locally verified verbatim anchor.
  if (nodes.some((node) => !(anchorsByNode.get(node.id)?.length))) return null;
  const visibleNodes = nodes.map((node) => ({
      publicId: node.publicId,
      level: node.level,
      ordinal: node.ordinal,
      summaryText: node.summaryText,
      outputHash: node.outputHash,
      modelAlias: job.modelAlias,
      sectionPath: safeSectionPath(node.sectionPath),
      coverage: node.coverage,
      createdAt: node.createdAt,
      childNodePublicIds: childrenByNode.get(node.id) ?? [],
      anchors: anchorsByNode.get(node.id)!
    })).sort((left, right) => SUMMARY_LEVEL_RANK[left.level] - SUMMARY_LEVEL_RANK[right.level] || left.ordinal - right.ordinal);
  const documents = visibleNodes.filter((node) => node.level === "document");
  return { nodes: visibleNodes, documents, nodesTruncated, totalNodeCount };
}

export const researchSummariesRouter = router({
  create: authedProcedure.input(z.object({
    projectId,
    corpusSourceId,
    requestKey,
    confirmExternalProcessing: z.literal(true)
  }).strict()).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    try {
      const outboundPolicy = loadResearchSummaryOutboundPolicy();
      if (outboundPolicy === "disabled") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "当前部署未启用外部模型摘要" });
      }
      const modelAlias = loadResearchSummaryConfig().modelId;
      const result = await createOrReuseResearchSummaryJob({
        projectId: input.projectId,
        corpusSourceId: input.corpusSourceId,
        requestKey: input.requestKey,
        createdBy: ctx.user.id,
        externalApproval: {
          policy: outboundPolicy,
          confirmationVersion: "research-summary-external-processing-v1",
          confirmedBy: ctx.user.id,
          confirmedAt: new Date(),
          modelAlias
        }
      });
      const job = await requireJob(input.projectId, result.job.publicId);
      return { item: jobDto(job), idempotent: result.idempotent, reused: result.reused };
    } catch (error) {
      safeStoreError(error);
    }
  }),

  list: authedProcedure.input(listInput).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    const rows = await listResearchSummaryJobs(input);
    return { items: rows.map((row) => jobDto(row)), processing: processingDto() };
  }),

  bySource: authedProcedure.input(z.object({ projectId, corpusSourceId }).strict()).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    const rows = await listResearchSummaryJobs({ ...input, limit: 30 });
    return { items: rows.map((row) => jobDto(row)), processing: processingDto() };
  }),

  byId: authedProcedure.input(byIdInput).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    const job = await requireJob(input.projectId, input.summaryJobId);
    return { item: jobDto(job), summary: await loadCurrentCompletedSummary(job) };
  }),

  cancel: authedProcedure.input(transitionInput).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const job = await requireJob(input.projectId, input.summaryJobId);
    try {
      const changed = await cancelResearchSummaryJob({
        projectId: input.projectId,
        jobId: job.id,
        expectedVersion: input.expectedVersion,
        requestedBy: ctx.user.id
      });
      if (!changed) throw new TRPCError({ code: "CONFLICT", message: "摘要任务已经变化，请刷新后重试" });
      return { item: jobDto(await requireJob(input.projectId, input.summaryJobId)) };
    } catch (error) {
      safeStoreError(error);
    }
  }),

  retry: authedProcedure.input(retryInput).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const job = await requireJob(input.projectId, input.summaryJobId);
    try {
      const outboundPolicy = loadResearchSummaryOutboundPolicy();
      if (outboundPolicy === "disabled") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "当前部署未启用外部模型摘要" });
      }
      const modelAlias = loadResearchSummaryConfig().modelId;
      const changed = await retryResearchSummaryJob({
        projectId: input.projectId,
        jobId: job.id,
        expectedVersion: input.expectedVersion,
        requestedBy: ctx.user.id,
        externalApproval: {
          policy: outboundPolicy,
          confirmationVersion: "research-summary-external-processing-v1",
          confirmedBy: ctx.user.id,
          confirmedAt: new Date(),
          modelAlias
        }
      });
      if (!changed) throw new TRPCError({ code: "CONFLICT", message: "摘要任务已经变化，请刷新后重试" });
      return { item: jobDto(await requireJob(input.projectId, input.summaryJobId)) };
    } catch (error) {
      safeStoreError(error);
    }
  })
});
