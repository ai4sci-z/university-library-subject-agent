import { createHash, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  auditLogs,
  projectMembers,
  researchContextPacketItems,
  researchContextPackets,
  researchCorpora,
  researchCorpusSourceHeads,
  researchCorpusSources,
  researchPlanVersions,
  researchPlans,
  researchProjects,
  researchSourceChunks,
  researchSourceObjects,
  researchSources,
  researchSummaryNodes
} from "../db/schema.js";
import { buildAuditRecord } from "../lib/audit.js";
import {
  buildResearchContextPacket,
  type ResearchContextCandidate,
  type ResearchContextDropReason
} from "../lib/research-context-packet.js";
import { searchResearchCorpus } from "../lib/research-embedding.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import { authedProcedure, router } from "../trpc.js";

const POLICY_VERSION = "research-context-evidence-v1";
const TOKENIZER_VERSION = "deterministic-mixed-v1";
const uuid = z.string().uuid();
const sha256Value = z.string().regex(/^[a-f0-9]{64}$/);
const projectInput = z.object({ projectId: z.number().int().positive() }).strict();
const packetIdentity = projectInput.extend({ packetId: uuid }).strict();
const createPacketInput = z.object({
  projectId: z.number().int().positive(),
  planId: uuid,
  planVersionId: uuid,
  planContentHash: sha256Value,
  corpusIds: z.array(z.number().int().positive()).min(1).max(8),
  query: z.string().trim().min(1).max(4_000),
  maxTokens: z.number().int().min(512).max(100_000).default(16_000),
  maxItemsPerSource: z.number().int().min(1).max(10).default(4),
  requestKey: uuid
}).strict();

type PacketRow = typeof researchContextPackets.$inferSelect;
type PacketItemInsert = typeof researchContextPacketItems.$inferInsert;

interface EvidenceCandidate {
  candidate: ResearchContextCandidate;
  itemKind: "chunk" | "summary";
  projectId: number;
  corpusSourceId: number;
  snapshotId: number;
  ingestionJobId: number;
  chunkId: number | null;
  summaryNodeId: number | null;
  itemHash: string;
  keywordScore: number | null;
  vectorScore: number | null;
  rrfScore: number | null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function isDuplicateEntry(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const record = current as { code?: unknown; cause?: unknown };
    if (record.code === "ER_DUP_ENTRY") return true;
    current = record.cause;
  }
  return false;
}

function publicPacket(row: PacketRow) {
  return {
    id: row.publicId,
    projectId: row.projectId,
    status: row.status,
    version: row.version,
    planContentHash: row.planContentHash,
    query: row.queryText,
    policyVersion: row.policyVersion,
    tokenizerVersion: row.tokenizerVersion,
    maxTokens: row.maxTokens,
    usedTokens: row.usedTokens,
    candidateCount: row.candidateCount,
    selectedCount: row.selectedCount,
    eligibleSourceCount: row.eligibleSourceCount,
    selectedSourceCount: row.selectedSourceCount,
    packetHash: row.packetHash,
    completedAt: row.completedAt,
    createdAt: row.createdAt
  };
}

function normalizedScope(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is number => Number.isInteger(item) && item > 0))]
    .sort((left, right) => left - right);
}

function assertReplay(
  row: PacketRow,
  input: z.infer<typeof createPacketInput>,
  queryHash: string,
  exactPlan: { planId: number; planVersionId: number }
) {
  const scope = [...new Set(input.corpusIds)].sort((left, right) => left - right);
  if (row.planId !== exactPlan.planId || row.planVersionId !== exactPlan.planVersionId
    || row.planContentHash !== input.planContentHash || row.queryHash !== queryHash
    || row.maxTokens !== input.maxTokens || row.policyVersion !== POLICY_VERSION
    || row.tokenizerVersion !== TOKENIZER_VERSION
    || stableJson(normalizedScope(row.corpusScope)) !== stableJson(scope)) {
    throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同的上下文包" });
  }
}

async function getExistingPacket(projectId: number, userId: number, requestKey: string) {
  const [row] = await db.select().from(researchContextPackets).where(and(
    eq(researchContextPackets.projectId, projectId),
    eq(researchContextPackets.createdBy, userId),
    eq(researchContextPackets.requestKey, requestKey)
  )).limit(1);
  return row ?? null;
}

async function getPlanVersion(input: z.infer<typeof createPacketInput>) {
  const [row] = await db.select({ plan: researchPlans, version: researchPlanVersions })
    .from(researchPlans)
    .innerJoin(researchPlanVersions, and(
      eq(researchPlanVersions.projectId, researchPlans.projectId),
      eq(researchPlanVersions.planId, researchPlans.id)
    ))
    .where(and(
      eq(researchPlans.projectId, input.projectId),
      eq(researchPlans.publicId, input.planId),
      eq(researchPlanVersions.publicId, input.planVersionId),
      eq(researchPlanVersions.contentHash, input.planContentHash)
    )).limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "研究计划版本不存在" });
  if (row.plan.currentVersionId !== row.version.id) {
    throw new TRPCError({ code: "CONFLICT", message: "只能为当前研究计划版本构建上下文包" });
  }
  return row;
}

async function assertCorpora(projectId: number, corpusIds: number[]) {
  const ids = [...new Set(corpusIds)].sort((left, right) => left - right);
  const rows = await db.select({ id: researchCorpora.id }).from(researchCorpora).where(and(
    eq(researchCorpora.projectId, projectId),
    inArray(researchCorpora.id, ids),
    eq(researchCorpora.status, "active")
  ));
  if (rows.length !== ids.length) throw new TRPCError({ code: "NOT_FOUND", message: "部分科研语料库不存在" });
  return ids;
}

async function buildEvidenceCandidates(input: z.infer<typeof createPacketInput>): Promise<EvidenceCandidate[]> {
  const searchSets = await Promise.all(input.corpusIds.map((corpusId) => searchResearchCorpus({
    projectId: input.projectId,
    corpusId,
    query: input.query,
    limit: 30
  })));
  const scoreByChunk = new Map<number, { score: number; keywordRank: number | null; vectorRank: number | null }>();
  for (const result of searchSets) {
    for (const item of result.items) {
      const before = scoreByChunk.get(item.chunkId);
      if (!before || item.score > before.score) {
        scoreByChunk.set(item.chunkId, {
          score: item.score,
          keywordRank: item.keywordRank,
          vectorRank: item.vectorRank
        });
      }
    }
  }
  const chunkIds = [...scoreByChunk.keys()].slice(0, 80);
  if (!chunkIds.length) return [];
  const chunks = await db.select({
    id: researchSourceChunks.id,
    projectId: researchSourceChunks.projectId,
    corpusSourceId: researchSourceChunks.corpusSourceId,
    snapshotId: researchSourceChunks.snapshotId,
    ingestionJobId: researchSourceChunks.ingestionJobId,
    chunkKey: researchSourceChunks.chunkKey,
    content: researchSourceChunks.content,
    contentHash: researchSourceChunks.contentHash
  }).from(researchSourceChunks)
    .innerJoin(researchCorpusSourceHeads, and(
      eq(researchCorpusSourceHeads.projectId, researchSourceChunks.projectId),
      eq(researchCorpusSourceHeads.corpusSourceId, researchSourceChunks.corpusSourceId),
      eq(researchCorpusSourceHeads.snapshotId, researchSourceChunks.snapshotId),
      eq(researchCorpusSourceHeads.ingestionJobId, researchSourceChunks.ingestionJobId)
    ))
    .innerJoin(researchCorpusSources, and(
      eq(researchCorpusSources.projectId, researchSourceChunks.projectId),
      eq(researchCorpusSources.id, researchSourceChunks.corpusSourceId),
      eq(researchCorpusSources.status, "ready")
    ))
    .innerJoin(researchSourceObjects, and(
      eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
      eq(researchSourceObjects.id, researchCorpusSources.objectId)
    ))
    .where(and(
      eq(researchSourceChunks.projectId, input.projectId),
      inArray(researchSourceChunks.id, chunkIds),
      eq(researchSourceChunks.status, "active"),
      isNull(researchCorpusSources.revokedAt),
      isNull(researchSourceObjects.revokedAt),
      isNull(researchSourceObjects.deletedAt)
    ));
  const maximumScore = Math.max(...chunks.map((chunk) => scoreByChunk.get(chunk.id)?.score ?? 0), 0.000001);
  const direct: EvidenceCandidate[] = chunks.map((chunk) => {
    const score = scoreByChunk.get(chunk.id)!;
    return {
      candidate: {
        key: `chunk:${chunk.id}`,
        sourceKey: `source:${chunk.corpusSourceId}`,
        kind: "summary_retrieval",
        text: chunk.content,
        priority: 100,
        relevance: Math.max(0, Math.min(1, score.score / maximumScore)),
        mandatory: false,
        referenceHash: chunk.contentHash
      },
      itemKind: "chunk",
      projectId: chunk.projectId,
      corpusSourceId: chunk.corpusSourceId,
      snapshotId: chunk.snapshotId,
      ingestionJobId: chunk.ingestionJobId,
      chunkId: chunk.id,
      summaryNodeId: null,
      itemHash: chunk.contentHash,
      keywordScore: score.keywordRank === null ? null : 1 / score.keywordRank,
      vectorScore: score.vectorRank === null ? null : 1 / score.vectorRank,
      rrfScore: score.score
    };
  });
  const sourceIds = [...new Set(chunks.map((chunk) => chunk.corpusSourceId))];
  const summaries = sourceIds.length ? await db.select({
    id: researchSummaryNodes.id,
    projectId: researchSummaryNodes.projectId,
    corpusSourceId: researchSummaryNodes.corpusSourceId,
    snapshotId: researchSummaryNodes.snapshotId,
    ingestionJobId: researchSummaryNodes.ingestionJobId,
    level: researchSummaryNodes.level,
    ordinal: researchSummaryNodes.ordinal,
    summaryText: researchSummaryNodes.summaryText,
    outputHash: researchSummaryNodes.outputHash
  }).from(researchSummaryNodes)
    .innerJoin(researchCorpusSourceHeads, and(
      eq(researchCorpusSourceHeads.projectId, researchSummaryNodes.projectId),
      eq(researchCorpusSourceHeads.corpusSourceId, researchSummaryNodes.corpusSourceId),
      eq(researchCorpusSourceHeads.snapshotId, researchSummaryNodes.snapshotId),
      eq(researchCorpusSourceHeads.ingestionJobId, researchSummaryNodes.ingestionJobId)
    ))
    .where(and(
      eq(researchSummaryNodes.projectId, input.projectId),
      inArray(researchSummaryNodes.corpusSourceId, sourceIds),
      eq(researchSummaryNodes.status, "ready")
    )).orderBy(asc(researchSummaryNodes.corpusSourceId), desc(researchSummaryNodes.level), asc(researchSummaryNodes.ordinal)) : [];
  const perSource = new Map<number, number>();
  const ancestors: EvidenceCandidate[] = [];
  for (const summary of summaries) {
    if (!summary.summaryText || !summary.outputHash) continue;
    const count = perSource.get(summary.corpusSourceId) ?? 0;
    if (count >= 3) continue;
    perSource.set(summary.corpusSourceId, count + 1);
    const sourceBest = Math.max(...direct.filter((item) => item.corpusSourceId === summary.corpusSourceId)
      .map((item) => item.candidate.relevance), 0.1);
    ancestors.push({
      candidate: {
        key: `summary:${summary.id}`,
        sourceKey: `source:${summary.corpusSourceId}`,
        kind: "summary_retrieval",
        text: summary.summaryText,
        priority: summary.level === "document" ? 80 : 70,
        relevance: Math.min(1, sourceBest * (summary.level === "document" ? 0.9 : 0.8)),
        mandatory: false,
        referenceHash: summary.outputHash
      },
      itemKind: "summary",
      projectId: summary.projectId,
      corpusSourceId: summary.corpusSourceId,
      snapshotId: summary.snapshotId,
      ingestionJobId: summary.ingestionJobId,
      chunkId: null,
      summaryNodeId: summary.id,
      itemHash: summary.outputHash,
      keywordScore: null,
      vectorScore: null,
      rrfScore: null
    });
  }
  return [...direct, ...ancestors].slice(0, 100);
}

function databaseReason(reason: ResearchContextDropReason | "selected", kind: "chunk" | "summary"):
  PacketItemInsert["reason"] {
  if (reason === "selected") return kind === "chunk" ? "selected_direct" : "selected_ancestor";
  if (reason === "duplicate") return "rejected_duplicate";
  if (reason === "source_cap") return "rejected_source_cap";
  if (reason === "budget_exceeded") return "rejected_budget";
  return "rejected_low_score";
}

function decimal(value: number | null): string | null {
  return value === null ? null : value.toFixed(10);
}

async function loadPacket(projectId: number, packetId: string) {
  const [row] = await db.select({ packet: researchContextPackets, planPublicId: researchPlans.publicId,
    versionPublicId: researchPlanVersions.publicId })
    .from(researchContextPackets)
    .innerJoin(researchPlans, and(
      eq(researchPlans.projectId, researchContextPackets.projectId),
      eq(researchPlans.id, researchContextPackets.planId)
    ))
    .innerJoin(researchPlanVersions, and(
      eq(researchPlanVersions.projectId, researchContextPackets.projectId),
      eq(researchPlanVersions.id, researchContextPackets.planVersionId)
    ))
    .where(and(eq(researchContextPackets.projectId, projectId), eq(researchContextPackets.publicId, packetId)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "科研上下文包不存在" });
  return row;
}

export const researchContextPacketsRouter = router({
  create: authedProcedure.input(createPacketInput).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "write");
    const queryHash = sha256(input.query.normalize("NFKC").trim());
    const plan = await getPlanVersion(input);
    const exactPlan = { planId: plan.plan.id, planVersionId: plan.version.id };
    const replay = await getExistingPacket(input.projectId, ctx.user.id, input.requestKey);
    if (replay) {
      assertReplay(replay, input, queryHash, exactPlan);
      return { packet: publicPacket(replay), idempotent: true };
    }
    const corpusScope = await assertCorpora(input.projectId, input.corpusIds);
    const candidates = await buildEvidenceCandidates(input);
    if (!candidates.length) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "当前语料没有可用于计划的有效检索分片" });
    }
    const built = buildResearchContextPacket(candidates.map((item) => item.candidate), {
      maxTokens: input.maxTokens,
      maxItemsPerSource: input.maxItemsPerSource,
      redundancyWeight: 0.35,
      minimumMmrScore: -0.25
    });
    if (!built.selected.length) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "上下文预算未能选中任何有效证据" });
    }
    const packetHash = sha256(stableJson({
      schemaVersion: 1,
      planContentHash: input.planContentHash,
      queryHash,
      corpusScope,
      policyVersion: POLICY_VERSION,
      tokenizerVersion: TOKENIZER_VERSION,
      selection: built
    }));
    const byKey = new Map(candidates.map((item) => [item.candidate.key, item]));
    const ordered = [...built.selected, ...built.dropped];
    const now = new Date();
    let createdId: number | null = null;
    try {
      await db.transaction(async (tx) => {
        const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
          .where(eq(researchProjects.id, input.projectId)).for("update").limit(1);
        const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers).where(and(
          eq(projectMembers.projectId, input.projectId), eq(projectMembers.userId, ctx.user.id)
        )).for("update").limit(1);
        if (!project || !member) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
        if (project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档" });
        if (member.role !== "owner" && member.role !== "editor") {
          throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权构建上下文包" });
        }
        const [lockedVersion] = await tx.select({
          id: researchPlanVersions.id,
          planId: researchPlanVersions.planId,
          contentHash: researchPlanVersions.contentHash,
          currentVersionId: researchPlans.currentVersionId
        }).from(researchPlanVersions).innerJoin(researchPlans, and(
          eq(researchPlans.projectId, researchPlanVersions.projectId),
          eq(researchPlans.id, researchPlanVersions.planId)
        )).where(and(
          eq(researchPlanVersions.id, plan.version.id),
          eq(researchPlanVersions.projectId, input.projectId)
        )).for("update").limit(1);
        if (!lockedVersion || lockedVersion.contentHash !== input.planContentHash
          || lockedVersion.currentVersionId !== lockedVersion.id) {
          throw new TRPCError({ code: "CONFLICT", message: "研究计划版本已变化，请重新构建上下文包" });
        }
        const sourceIds = [...new Set(candidates.map((item) => item.corpusSourceId))];
        const heads = await tx.select().from(researchCorpusSourceHeads).where(and(
          eq(researchCorpusSourceHeads.projectId, input.projectId),
          inArray(researchCorpusSourceHeads.corpusSourceId, sourceIds)
        )).for("update");
        const headBySource = new Map(heads.map((head) => [head.corpusSourceId, head]));
        for (const candidate of candidates) {
          const head = headBySource.get(candidate.corpusSourceId);
          if (!head || head.snapshotId !== candidate.snapshotId || head.ingestionJobId !== candidate.ingestionJobId) {
            throw new TRPCError({ code: "CONFLICT", message: "语料解析代已变化，请重新构建上下文包" });
          }
        }
        const publicId = randomUUID();
        const [inserted] = await tx.insert(researchContextPackets).values({
          publicId,
          projectId: input.projectId,
          planId: plan.plan.id,
          planVersionId: plan.version.id,
          planContentHash: input.planContentHash,
          requestKey: input.requestKey,
          corpusScope,
          queryText: input.query,
          queryHash,
          policyVersion: POLICY_VERSION,
          tokenizerVersion: TOKENIZER_VERSION,
          maxTokens: input.maxTokens,
          usedTokens: built.usedTokens,
          candidateCount: built.coverage.candidateCount,
          selectedCount: built.coverage.selectedCount,
          eligibleSourceCount: built.coverage.candidateSourceCount,
          selectedSourceCount: built.coverage.selectedSourceCount,
          packetHash,
          status: "ready",
          createdBy: ctx.user.id,
          completedAt: now
        });
        const packetId = Number(inserted.insertId);
        createdId = packetId;
        await tx.insert(researchContextPacketItems).values(ordered.map((item, ordinal) => {
          const lineage = byKey.get(item.key);
          if (!lineage) throw new Error("RESEARCH_CONTEXT_PACKET_LINEAGE_MISSING");
          const decision = item.reason === "selected" ? "selected" as const : "rejected" as const;
          return {
            projectId: input.projectId,
            packetId,
            corpusSourceId: lineage.corpusSourceId,
            snapshotId: lineage.snapshotId,
            ingestionJobId: lineage.ingestionJobId,
            ordinal,
            itemKind: lineage.itemKind,
            chunkId: lineage.chunkId,
            summaryNodeId: lineage.summaryNodeId,
            decision,
            reason: databaseReason(item.reason, lineage.itemKind),
            keywordScore: decimal(lineage.keywordScore),
            vectorScore: decimal(lineage.vectorScore),
            rrfScore: decimal(lineage.rrfScore),
            mmrScore: decimal(item.mmrScore),
            estimatedTokens: item.tokenCost,
            itemHash: lineage.itemHash
          };
        }));
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user,
          context: ctx,
          action: "research_context_packet.create",
          targetType: "research_context_packet",
          targetId: publicId,
          after: {
            projectId: input.projectId,
            planVersionId: input.planVersionId,
            status: "ready",
            packetHash,
            selectedCount: built.selected.length,
            usedTokens: built.usedTokens
          }
        }));
      });
    } catch (error) {
      if (!isDuplicateEntry(error)) throw error;
      const winner = await getExistingPacket(input.projectId, ctx.user.id, input.requestKey);
      if (!winner) throw error;
      assertReplay(winner, input, queryHash, exactPlan);
      return { packet: publicPacket(winner), idempotent: true };
    }
    if (!createdId) throw new Error("RESEARCH_CONTEXT_PACKET_CREATE_FAILED");
    const [created] = await db.select().from(researchContextPackets).where(eq(researchContextPackets.id, createdId)).limit(1);
    if (!created) throw new Error("RESEARCH_CONTEXT_PACKET_CREATE_FAILED");
    return { packet: publicPacket(created), idempotent: false };
  }),

  list: authedProcedure.input(projectInput.extend({
    planId: uuid.optional(),
    limit: z.number().int().min(1).max(100).default(30)
  }).strict()).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    const rows = await db.select({ packet: researchContextPackets, planPublicId: researchPlans.publicId,
      versionPublicId: researchPlanVersions.publicId })
      .from(researchContextPackets)
      .innerJoin(researchPlans, and(
        eq(researchPlans.projectId, researchContextPackets.projectId),
        eq(researchPlans.id, researchContextPackets.planId)
      ))
      .innerJoin(researchPlanVersions, and(
        eq(researchPlanVersions.projectId, researchContextPackets.projectId),
        eq(researchPlanVersions.id, researchContextPackets.planVersionId)
      ))
      .where(and(
        eq(researchContextPackets.projectId, input.projectId),
        input.planId === undefined ? undefined : eq(researchPlans.publicId, input.planId)
      )).orderBy(desc(researchContextPackets.createdAt)).limit(input.limit);
    return { items: rows.map((row) => ({
      ...publicPacket(row.packet), planId: row.planPublicId, planVersionId: row.versionPublicId
    })) };
  }),

  byId: authedProcedure.input(packetIdentity).query(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "read", { allowArchived: true });
    const row = await loadPacket(input.projectId, input.packetId);
    const items = await db.select({
      ordinal: researchContextPacketItems.ordinal,
      itemKind: researchContextPacketItems.itemKind,
      decision: researchContextPacketItems.decision,
      reason: researchContextPacketItems.reason,
      estimatedTokens: researchContextPacketItems.estimatedTokens,
      itemHash: researchContextPacketItems.itemHash,
      corpusSourceId: researchContextPacketItems.corpusSourceId,
      snapshotId: researchContextPacketItems.snapshotId,
      ingestionJobId: researchContextPacketItems.ingestionJobId,
      sourceTitle: researchSources.title,
      sourceStatus: researchCorpusSources.status,
      sourceRevokedAt: researchCorpusSources.revokedAt,
      objectRevokedAt: researchSourceObjects.revokedAt,
      objectDeletedAt: researchSourceObjects.deletedAt,
      headSnapshotId: researchCorpusSourceHeads.snapshotId,
      headIngestionJobId: researchCorpusSourceHeads.ingestionJobId,
      chunkContent: researchSourceChunks.content,
      chunkHash: researchSourceChunks.contentHash,
      summaryText: researchSummaryNodes.summaryText,
      summaryHash: researchSummaryNodes.outputHash,
      summaryStatus: researchSummaryNodes.status,
      summaryLevel: researchSummaryNodes.level
    }).from(researchContextPacketItems)
      .innerJoin(researchContextPackets, and(
        eq(researchContextPackets.projectId, researchContextPacketItems.projectId),
        eq(researchContextPackets.id, researchContextPacketItems.packetId)
      ))
      .innerJoin(researchCorpusSources, and(
        eq(researchCorpusSources.projectId, researchContextPacketItems.projectId),
        eq(researchCorpusSources.id, researchContextPacketItems.corpusSourceId)
      ))
      .innerJoin(researchSources, and(
        eq(researchSources.projectId, researchCorpusSources.projectId),
        eq(researchSources.id, researchCorpusSources.sourceId)
      ))
      .innerJoin(researchSourceObjects, and(
        eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
        eq(researchSourceObjects.id, researchCorpusSources.objectId)
      ))
      .leftJoin(researchCorpusSourceHeads, and(
        eq(researchCorpusSourceHeads.projectId, researchContextPacketItems.projectId),
        eq(researchCorpusSourceHeads.corpusSourceId, researchContextPacketItems.corpusSourceId)
      ))
      .leftJoin(researchSourceChunks, and(
        eq(researchSourceChunks.projectId, researchContextPacketItems.projectId),
        eq(researchSourceChunks.id, researchContextPacketItems.chunkId),
        eq(researchSourceChunks.status, "active")
      ))
      .leftJoin(researchSummaryNodes, and(
        eq(researchSummaryNodes.projectId, researchContextPacketItems.projectId),
        eq(researchSummaryNodes.id, researchContextPacketItems.summaryNodeId)
      ))
      .where(and(
        eq(researchContextPacketItems.projectId, input.projectId),
        eq(researchContextPacketItems.packetId, row.packet.id)
      )).orderBy(asc(researchContextPacketItems.ordinal));
    const selectedItems = items.filter((item) => item.decision === "selected");
    const packetCurrent = row.packet.status === "ready" && selectedItems.length === row.packet.selectedCount
      && selectedItems.every((item) => {
      const exactHead = item.sourceStatus === "ready" && !item.sourceRevokedAt
        && !item.objectRevokedAt && !item.objectDeletedAt && item.headSnapshotId === item.snapshotId
        && item.headIngestionJobId === item.ingestionJobId;
      const exactContent = item.itemKind === "chunk"
        ? item.chunkHash === item.itemHash && item.chunkContent !== null
        : item.summaryStatus === "ready" && item.summaryHash === item.itemHash && item.summaryText !== null;
      return exactHead && exactContent;
    });
    return {
      packet: {
        ...publicPacket(row.packet),
        planId: row.planPublicId,
        planVersionId: row.versionPublicId,
        effectiveStatus: packetCurrent ? row.packet.status : "invalidated",
        contentAvailable: packetCurrent
      },
      items: items.map((item) => ({
        ordinal: item.ordinal,
        itemKind: item.itemKind,
        decision: item.decision,
        reason: item.reason,
        estimatedTokens: item.estimatedTokens,
        sourceTitle: item.sourceTitle,
        level: item.itemKind === "summary" ? item.summaryLevel : null,
        itemHash: item.itemHash,
        contentAvailable: packetCurrent && item.decision === "selected",
        excerpt: packetCurrent && item.decision === "selected"
          ? (item.itemKind === "chunk" ? item.chunkContent : item.summaryText)?.slice(0, 8_000) ?? null
          : null
      }))
    };
  })
});
