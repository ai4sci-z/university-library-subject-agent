import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  auditLogs,
  projectMembers,
  researchChunkEmbeddings,
  researchCorpora,
  researchCorpusSourceHeads,
  researchCorpusSources,
  researchIngestionJobs,
  researchParsedBlocks,
  researchParserVersions,
  researchProjects,
  researchSources,
  researchSourceChunks,
  researchSourceObjects,
  sourceSnapshots
} from "../db/schema.js";
import type { Context, SessionUser } from "../trpc.js";
import { buildAuditRecord } from "./audit.js";
import {
  RESEARCH_CHUNK_TARGET_CHARS,
  RESEARCH_TEXT_PARSER_VERSION,
  type ParsedResearchSource
} from "./research-ingestion-parser.js";
import { LocalResearchObjectStore, researchObjectKey, type StoredResearchObject } from "./research-object-store.js";
import { RESEARCH_INGESTION_PUBLICATION_PROTOCOL_VERSION } from "./research-ingestion-publication-protocol.js";

export type ResearchIngestionJobRow = typeof researchIngestionJobs.$inferSelect;

export interface ResearchIngestionCheckpoint {
  schemaVersion: 1;
  publication?: { schemaVersion: typeof RESEARCH_INGESTION_PUBLICATION_PROTOCOL_VERSION; status: "pending" | "ready"; objectSha256: string; inputHash: string }
    | { schemaVersion: typeof RESEARCH_INGESTION_PUBLICATION_PROTOCOL_VERSION; status: "invalid" };
  verified?: boolean;
  normalizedTextHash?: string;
  normalizedCharCount?: number;
  processedBlocks?: number;
  processedChunks?: number;
  embeddingDeferred?: boolean;
  embeddingReason?: "not_configured" | "pending" | "upstream_unavailable";
  embeddedChunks?: number;
  failedEmbeddings?: number;
  embeddingModel?: string;
  embeddingModelVersion?: string;
  lastPhase?: string;
}

export interface ClaimedResearchIngestion {
  job: ResearchIngestionJobRow;
  checkpoint: ResearchIngestionCheckpoint;
}

export interface ResearchIngestionInput {
  object: typeof researchSourceObjects.$inferSelect;
  parser: typeof researchParserVersions.$inferSelect;
}

export type ResearchCheckpointResult =
  | { state: "running"; checkpointVersion: number }
  | { state: "paused" | "cancelled" | "lease_lost"; checkpointVersion: number };

export class ResearchIngestionRegistrationError extends Error {
  constructor(
    public readonly category: "not_found" | "forbidden" | "archived" | "revoked" | "idempotency_conflict" | "format_conflict" | "publication_conflict",
    message: string
  ) {
    super(message);
    this.name = "ResearchIngestionRegistrationError";
  }
}

export interface ResearchIngestionRegistrationResult {
  corpusSourceId: number;
  job: { id: number; publicId: string; status: ResearchIngestionJobRow["status"]; version: number };
  idempotent: boolean;
  deduplicated: boolean;
  reused: { object: boolean; source: boolean; snapshot: boolean; corpusSource: boolean; job: boolean };
}

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function clean(value: unknown, max: number): string {
  return String(value ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

export function researchIngestionInputHash(input: {
  objectSha256: string;
  parserVersionId: number;
  parserVersion: string;
  parserConfigHash: string;
}): string {
  return createHash("sha256").update(JSON.stringify({
    objectSha256: input.objectSha256,
    parserVersionId: input.parserVersionId,
    parserVersion: input.parserVersion,
    parserConfigHash: input.parserConfigHash
  })).digest("hex");
}

function uploadParserIdentity() {
  const formats = [
    "text/plain",
    "text/markdown",
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ];
  const configHash = createHash("sha256").update(JSON.stringify({
    parser: RESEARCH_TEXT_PARSER_VERSION,
    chunkTargetChars: RESEARCH_CHUNK_TARGET_CHARS,
    formats
  })).digest("hex");
  return {
    formats,
    parserName: "research-source-parser",
    parserVersion: RESEARCH_TEXT_PARSER_VERSION,
    artifactDigest: `sha256:${createHash("sha256").update(`artifact:${RESEARCH_TEXT_PARSER_VERSION}`).digest("hex")}`,
    configHash
  };
}

function detectedFormat(mimeType: StoredResearchObject["mimeType"]): string {
  if (mimeType === "text/plain") return "text";
  if (mimeType === "text/markdown") return "markdown";
  if (mimeType === "application/pdf") return "pdf";
  return "docx";
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function lockResearchIngestionWriter(tx: Transaction, projectId: number, actorId: number) {
  const [project] = await tx.select({ id: researchProjects.id, status: researchProjects.status })
    .from(researchProjects).where(eq(researchProjects.id, projectId)).for("update").limit(1);
  const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers).where(and(
    eq(projectMembers.projectId, projectId), eq(projectMembers.userId, actorId)
  )).for("update").limit(1);
  if (!project || !member) throw new ResearchIngestionRegistrationError("not_found", "科研项目不存在或无权访问");
  if (member.role !== "owner" && member.role !== "editor") {
    throw new ResearchIngestionRegistrationError("forbidden", "当前项目角色没有写入权限");
  }
  if (project.status !== "active") throw new ResearchIngestionRegistrationError("archived", "项目已归档，请先恢复后再上传");
}

export function researchIngestionPublicationStatus(value: unknown): "legacy" | "pending" | "ready" | "invalid" {
  if (value === null || value === undefined) return "legacy";
  if (typeof value !== "object" || Array.isArray(value)) return "invalid";
  if (!Object.hasOwn(value, "publication")) return "legacy";
  const marker = (value as Record<string, unknown>).publication;
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return "invalid";
  const candidate = marker as Record<string, unknown>;
  if (candidate.schemaVersion !== RESEARCH_INGESTION_PUBLICATION_PROTOCOL_VERSION || (candidate.status !== "pending" && candidate.status !== "ready")
    || typeof candidate.objectSha256 !== "string" || !/^[0-9a-f]{64}$/.test(candidate.objectSha256)
    || typeof candidate.inputHash !== "string" || !/^[0-9a-f]{64}$/.test(candidate.inputHash)) return "invalid";
  return candidate.status as "pending" | "ready";
}

// Filter before LIMIT as well as inside the claim CAS: pending uploads must not
// consume parsing attempts or starve later ready jobs. Explicit malformed JSON
// markers never fall back to legacy behavior.
function publicationAllowsClaim() {
  const checkpoint = researchIngestionJobs.checkpoint;
  return sql`(${checkpoint} is null or (JSON_TYPE(${checkpoint}) = 'OBJECT' and (
    JSON_CONTAINS_PATH(${checkpoint}, 'one', '$.publication') = 0 or (
      JSON_TYPE(JSON_EXTRACT(${checkpoint}, '$.publication')) = 'OBJECT'
      and JSON_TYPE(JSON_EXTRACT(${checkpoint}, '$.publication.schemaVersion')) = 'INTEGER'
      and JSON_EXTRACT(${checkpoint}, '$.publication.schemaVersion') = ${RESEARCH_INGESTION_PUBLICATION_PROTOCOL_VERSION}
      and JSON_TYPE(JSON_EXTRACT(${checkpoint}, '$.publication.status')) = 'STRING'
      and JSON_UNQUOTE(JSON_EXTRACT(${checkpoint}, '$.publication.status')) = 'ready'
      and JSON_TYPE(JSON_EXTRACT(${checkpoint}, '$.publication.inputHash')) = 'STRING'
      and REGEXP_LIKE(JSON_UNQUOTE(JSON_EXTRACT(${checkpoint}, '$.publication.inputHash')), '^[0-9a-f]{64}$', 'c')
      and JSON_UNQUOTE(JSON_EXTRACT(${checkpoint}, '$.publication.inputHash')) = ${researchIngestionJobs.inputHash}
      and JSON_TYPE(JSON_EXTRACT(${checkpoint}, '$.publication.objectSha256')) = 'STRING'
      and REGEXP_LIKE(JSON_UNQUOTE(JSON_EXTRACT(${checkpoint}, '$.publication.objectSha256')), '^[0-9a-f]{64}$', 'c')
      and exists (select 1 from ${researchCorpusSources}
        inner join ${researchSourceObjects} on ${researchSourceObjects.id} = ${researchCorpusSources.objectId}
          and ${researchSourceObjects.projectId} = ${researchCorpusSources.projectId}
        where ${researchCorpusSources.id} = ${researchIngestionJobs.corpusSourceId}
          and ${researchCorpusSources.projectId} = ${researchIngestionJobs.projectId}
          and ${researchSourceObjects.sha256} = JSON_UNQUOTE(JSON_EXTRACT(${checkpoint}, '$.publication.objectSha256')))
    )
  )))`;
}

/**
 * 注册私有对象及其不可变科研血缘，并创建唯一的可恢复摄取作业。
 * corpus 行锁同时承担同一 corpus 内 requestKey 的幂等串行化，防止响应丢失重放产生双作业。
 */
export async function createOrReuseResearchIngestion(input: {
  projectId: number;
  corpusId: number;
  requestKey: string;
  license: string;
  stored: StoredResearchObject;
  deferPublication?: boolean;
  actor: SessionUser;
  auditContext?: Pick<Context, "clientAddressHash" | "requestId">;
}): Promise<ResearchIngestionRegistrationResult> {
  return db.transaction(async (tx) => {
    await lockResearchIngestionWriter(tx, input.projectId, input.actor.id);
    const [corpus] = await tx.select({ id: researchCorpora.id, status: researchCorpora.status })
      .from(researchCorpora).where(and(
        eq(researchCorpora.projectId, input.projectId),
        eq(researchCorpora.id, input.corpusId)
      )).for("update").limit(1);
    if (!corpus) throw new ResearchIngestionRegistrationError("not_found", "科研语料库不存在");
    if (corpus.status !== "active") throw new ResearchIngestionRegistrationError("archived", "科研语料库已归档");

    const [beforeObject] = await tx.select().from(researchSourceObjects).where(and(
      eq(researchSourceObjects.projectId, input.projectId),
      eq(researchSourceObjects.sha256, input.stored.sha256)
    )).limit(1);
    if (beforeObject?.revokedAt || beforeObject?.deletedAt) {
      throw new ResearchIngestionRegistrationError("revoked", "相同内容的来源对象已经撤权或删除，不能重新上传");
    }
    // Identical UTF-8 bytes can be either TXT or Markdown, with different parse semantics.
    // A content-addressed object's validated format must remain immutable on reuse.
    if (beforeObject && beforeObject.mediaType !== input.stored.mimeType) {
      throw new ResearchIngestionRegistrationError("format_conflict", "相同内容已按其他文件格式保存，请使用原格式上传");
    }
    await tx.insert(researchSourceObjects).values({
      publicId: randomUUID(),
      projectId: input.projectId,
      sha256: input.stored.sha256,
      byteSize: input.stored.byteSize,
      storageProvider: "local",
      storageBucket: "research-objects",
      storageKey: input.stored.objectKey,
      originalFilename: input.stored.originalFilename,
      mediaType: input.stored.mimeType,
      detectedFormat: detectedFormat(input.stored.mimeType),
      license: input.license,
      metadata: { immutable: true, contentAddressed: true },
      createdBy: input.actor.id
    }).onDuplicateKeyUpdate({ set: { sha256: input.stored.sha256 } });
    const [object] = await tx.select().from(researchSourceObjects).where(and(
      eq(researchSourceObjects.projectId, input.projectId),
      eq(researchSourceObjects.sha256, input.stored.sha256)
    )).limit(1);
    if (!object) throw new Error("RESEARCH_SOURCE_OBJECT_REGISTRATION_FAILED");

    const parserIdentity = uploadParserIdentity();
    await tx.insert(researchParserVersions).values({
      publicId: randomUUID(),
      projectId: input.projectId,
      parserName: parserIdentity.parserName,
      parserVersion: parserIdentity.parserVersion,
      artifactDigest: parserIdentity.artifactDigest,
      configHash: parserIdentity.configHash,
      supportedFormats: parserIdentity.formats,
      capabilities: {
        text: ["heading", "paragraph", "stable_locator"],
        pdf: ["multi_page_text", "page_locator", "encrypted_rejection", "scan_detection"],
        docx: ["heading", "paragraph", "stable_locator", "macro_rejection", "zip_bomb_limits"],
        unsupportedFormatsFailVisibly: true
      },
      createdBy: input.actor.id
    }).onDuplicateKeyUpdate({ set: { configHash: parserIdentity.configHash } });
    const [parser] = await tx.select().from(researchParserVersions).where(and(
      eq(researchParserVersions.projectId, input.projectId),
      eq(researchParserVersions.parserName, parserIdentity.parserName),
      eq(researchParserVersions.parserVersion, parserIdentity.parserVersion),
      eq(researchParserVersions.configHash, parserIdentity.configHash)
    )).limit(1);
    if (!parser) throw new Error("RESEARCH_PARSER_REGISTRATION_FAILED");
    const inputHash = researchIngestionInputHash({
      objectSha256: object.sha256,
      parserVersionId: parser.id,
      parserVersion: parser.parserVersion,
      parserConfigHash: parser.configHash
    });

    const [requestReplay] = await tx.select().from(researchIngestionJobs).where(and(
      eq(researchIngestionJobs.projectId, input.projectId),
      eq(researchIngestionJobs.corpusId, input.corpusId),
      eq(researchIngestionJobs.requestKey, input.requestKey)
    )).orderBy(desc(researchIngestionJobs.createdAt)).limit(1);
    if (requestReplay) {
      if (requestReplay.inputHash !== inputHash) {
        throw new ResearchIngestionRegistrationError("idempotency_conflict", "同一上传请求号不能用于不同文件或解析配置");
      }
      return {
        corpusSourceId: requestReplay.corpusSourceId,
        job: { id: requestReplay.id, publicId: requestReplay.publicId, status: requestReplay.status, version: requestReplay.version },
        idempotent: true,
        deduplicated: true,
        reused: { object: true, source: true, snapshot: true, corpusSource: true, job: true }
      };
    }

    const canonicalKey = `upload:${object.sha256}`;
    const [beforeSource] = await tx.select({ id: researchSources.id }).from(researchSources).where(and(
      eq(researchSources.projectId, input.projectId),
      eq(researchSources.canonicalKey, canonicalKey)
    )).limit(1);
    await tx.insert(researchSources).values({
      projectId: input.projectId,
      canonicalType: "upload",
      canonicalKey,
      title: input.stored.originalFilename,
      sourceType: object.detectedFormat === "pdf" || object.detectedFormat === "docx" ? "document" : "text",
      provider: "private_upload",
      license: input.license,
      metadata: { objectPublicId: object.publicId, mediaType: object.mediaType, byteSize: object.byteSize },
      createdBy: input.actor.id
    }).onDuplicateKeyUpdate({ set: { canonicalKey } });
    const [source] = await tx.select().from(researchSources).where(and(
      eq(researchSources.projectId, input.projectId),
      eq(researchSources.canonicalKey, canonicalKey)
    )).limit(1);
    if (!source) throw new Error("RESEARCH_SOURCE_REGISTRATION_FAILED");

    const [beforeSnapshot] = await tx.select({ id: sourceSnapshots.id }).from(sourceSnapshots).where(and(
      eq(sourceSnapshots.sourceId, source.id),
      eq(sourceSnapshots.contentHash, object.sha256)
    )).limit(1);
    await tx.insert(sourceSnapshots).values({
      projectId: input.projectId,
      sourceId: source.id,
      objectId: object.id,
      contentHash: object.sha256,
      snapshotType: "fulltext",
      provider: "private_upload",
      license: input.license,
      rawPayload: { objectPublicId: object.publicId, mediaType: object.mediaType, byteSize: object.byteSize },
      retrievedAt: new Date(),
      parserVersion: "private-upload-v1"
    }).onDuplicateKeyUpdate({ set: { contentHash: object.sha256 } });
    const [snapshot] = await tx.select().from(sourceSnapshots).where(and(
      eq(sourceSnapshots.sourceId, source.id),
      eq(sourceSnapshots.contentHash, object.sha256)
    )).limit(1);
    if (!snapshot || snapshot.objectId !== object.id) throw new Error("RESEARCH_SOURCE_SNAPSHOT_REGISTRATION_FAILED");

    const [beforeCorpusSource] = await tx.select().from(researchCorpusSources).where(and(
      eq(researchCorpusSources.corpusId, input.corpusId),
      eq(researchCorpusSources.objectId, object.id)
    )).limit(1);
    if (beforeCorpusSource?.status === "revoked") {
      throw new ResearchIngestionRegistrationError("revoked", "该语料来源已经撤权，不能重新加入");
    }
    await tx.insert(researchCorpusSources).values({
      publicId: randomUUID(),
      projectId: input.projectId,
      corpusId: input.corpusId,
      sourceId: source.id,
      snapshotId: snapshot.id,
      objectId: object.id,
      status: "pending",
      createdBy: input.actor.id
    }).onDuplicateKeyUpdate({ set: { objectId: object.id } });
    const [corpusSource] = await tx.select().from(researchCorpusSources).where(and(
      eq(researchCorpusSources.corpusId, input.corpusId),
      eq(researchCorpusSources.objectId, object.id)
    )).limit(1);
    if (!corpusSource) throw new Error("RESEARCH_CORPUS_SOURCE_REGISTRATION_FAILED");

    const [reusableJob] = await tx.select().from(researchIngestionJobs).where(and(
      eq(researchIngestionJobs.projectId, input.projectId),
      eq(researchIngestionJobs.corpusSourceId, corpusSource.id),
      eq(researchIngestionJobs.inputHash, inputHash),
      inArray(researchIngestionJobs.status, ["queued", "running", "paused", "completed"])
    )).orderBy(desc(researchIngestionJobs.createdAt)).limit(1);
    if (reusableJob) {
      return {
        corpusSourceId: corpusSource.id,
        job: { id: reusableJob.id, publicId: reusableJob.publicId, status: reusableJob.status, version: reusableJob.version },
        idempotent: false,
        deduplicated: true,
        reused: { object: true, source: true, snapshot: true, corpusSource: true, job: true }
      };
    }

    if (corpusSource.status === "failed") {
      await tx.update(researchCorpusSources).set({
        status: "pending",
        version: sql`${researchCorpusSources.version} + 1`
      }).where(and(eq(researchCorpusSources.id, corpusSource.id), eq(researchCorpusSources.status, "failed")));
    }
    const publicId = randomUUID();
    const [insertedJob] = await tx.insert(researchIngestionJobs).values({
      publicId,
      projectId: input.projectId,
      corpusId: input.corpusId,
      corpusSourceId: corpusSource.id,
      snapshotId: snapshot.id,
      parserVersionId: parser.id,
      requestKey: input.requestKey,
      inputHash,
      ...(input.deferPublication ? {
        checkpoint: { schemaVersion: 1, publication: {
          schemaVersion: RESEARCH_INGESTION_PUBLICATION_PROTOCOL_VERSION, status: "pending", objectSha256: object.sha256, inputHash
        } } satisfies ResearchIngestionCheckpoint
      } : {}),
      createdBy: input.actor.id
    });
    const jobId = Number(insertedJob.insertId);
    await tx.insert(auditLogs).values(buildAuditRecord({
      actor: input.actor,
      context: input.auditContext,
      action: "research_ingestion.upload",
      targetType: "research_ingestion_job",
      targetId: publicId,
      after: {
        projectId: input.projectId,
        corpusId: input.corpusId,
        corpusSourceId: corpusSource.id,
        snapshotId: snapshot.id,
        objectSha256: object.sha256,
        byteSize: object.byteSize,
        mediaType: object.mediaType,
        parserVersionId: parser.id,
        status: "queued"
      }
    }));
    return {
      corpusSourceId: corpusSource.id,
      job: { id: jobId, publicId, status: "queued", version: 1 },
      idempotent: false,
      deduplicated: false,
      reused: {
        object: Boolean(beforeObject),
        source: Boolean(beforeSource),
        snapshot: Boolean(beforeSnapshot),
        corpusSource: Boolean(beforeCorpusSource),
        job: false
      }
    };
  });
}

export function parseResearchIngestionCheckpoint(value: unknown): ResearchIngestionCheckpoint {
  const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const nonnegative = (item: unknown) => Math.max(0, Number.isFinite(Number(item)) ? Math.floor(Number(item)) : 0);
  return {
    schemaVersion: 1,
    ...(researchIngestionPublicationStatus(value) === "invalid"
      ? { publication: { schemaVersion: RESEARCH_INGESTION_PUBLICATION_PROTOCOL_VERSION, status: "invalid" as const } }
      : researchIngestionPublicationStatus(value) !== "legacy"
        ? { publication: source.publication as ResearchIngestionCheckpoint["publication"] } : {}),
    ...(source.verified === true ? { verified: true } : {}),
    ...(typeof source.normalizedTextHash === "string" && /^[0-9a-f]{64}$/.test(source.normalizedTextHash)
      ? { normalizedTextHash: source.normalizedTextHash } : {}),
    ...(source.normalizedCharCount !== undefined ? { normalizedCharCount: nonnegative(source.normalizedCharCount) } : {}),
    ...(source.processedBlocks !== undefined ? { processedBlocks: nonnegative(source.processedBlocks) } : {}),
    ...(source.processedChunks !== undefined ? { processedChunks: nonnegative(source.processedChunks) } : {}),
    ...(source.embeddingDeferred === true ? { embeddingDeferred: true } : {}),
    ...(["not_configured", "pending", "upstream_unavailable"].includes(String(source.embeddingReason))
      ? { embeddingReason: source.embeddingReason as ResearchIngestionCheckpoint["embeddingReason"] } : {}),
    ...(source.embeddedChunks !== undefined ? { embeddedChunks: nonnegative(source.embeddedChunks) } : {}),
    ...(source.failedEmbeddings !== undefined ? { failedEmbeddings: nonnegative(source.failedEmbeddings) } : {}),
    ...(typeof source.embeddingModel === "string" ? { embeddingModel: clean(source.embeddingModel, 191) } : {}),
    ...(typeof source.embeddingModelVersion === "string" ? { embeddingModelVersion: clean(source.embeddingModelVersion, 80) } : {}),
    ...(typeof source.lastPhase === "string" ? { lastPhase: clean(source.lastPhase, 40) } : {})
  };
}

function mergeCheckpoint(current: unknown, patch: Partial<ResearchIngestionCheckpoint>): ResearchIngestionCheckpoint {
  const existing = parseResearchIngestionCheckpoint(current);
  const { publication: _publication, ...progress } = patch;
  return { ...existing, ...progress, schemaVersion: 1 };
}

export async function findResearchIngestionJob(id: number): Promise<ResearchIngestionJobRow | null> {
  const [row] = await db.select().from(researchIngestionJobs).where(eq(researchIngestionJobs.id, id)).limit(1);
  return row ?? null;
}

export async function activateResearchIngestionAfterPublication(input: {
  jobId: number;
  projectId: number;
  corpusId: number;
  actorId: number;
  expectedVersion: number;
  objectKey: string;
  objectSha256: string;
  byteSize: number;
  mediaType: string;
  publish: () => Promise<StoredResearchObject>;
}): Promise<ResearchIngestionRegistrationResult["job"]> {
  return db.transaction(async (tx) => {
    await lockResearchIngestionWriter(tx, input.projectId, input.actorId);
    const [corpus] = await tx.select().from(researchCorpora).where(and(
      eq(researchCorpora.projectId, input.projectId), eq(researchCorpora.id, input.corpusId)
    )).for("update").limit(1);
    if (!corpus) throw new ResearchIngestionRegistrationError("not_found", "科研语料库不存在");
    if (corpus.status !== "active") throw new ResearchIngestionRegistrationError("archived", "科研语料库已归档");
    const [job] = await tx.select().from(researchIngestionJobs).where(and(
      eq(researchIngestionJobs.id, input.jobId), eq(researchIngestionJobs.projectId, input.projectId),
      eq(researchIngestionJobs.corpusId, input.corpusId)
    )).for("update").limit(1);
    if (!job) throw new ResearchIngestionRegistrationError("not_found", "摄取任务不存在");
    if (job.status === "cancelled" || job.cancelRequestedAt) {
      throw new ResearchIngestionRegistrationError("publication_conflict", "上传任务已取消，不能重新发布");
    }
    const [source] = await tx.select().from(researchCorpusSources).where(and(
      eq(researchCorpusSources.id, job.corpusSourceId), eq(researchCorpusSources.projectId, input.projectId),
      eq(researchCorpusSources.corpusId, input.corpusId), eq(researchCorpusSources.snapshotId, job.snapshotId)
    )).for("update").limit(1);
    if (!source || source.status === "revoked" || source.revokedAt) {
      throw new ResearchIngestionRegistrationError("revoked", "语料来源已经撤销或不可用");
    }
    const [object] = await tx.select().from(researchSourceObjects).where(and(
      eq(researchSourceObjects.id, source.objectId), eq(researchSourceObjects.projectId, input.projectId)
    )).for("update").limit(1);
    if (!object || object.revokedAt || object.deletedAt) {
      throw new ResearchIngestionRegistrationError("revoked", "来源对象已经撤权或删除");
    }
    const [snapshot] = await tx.select().from(sourceSnapshots).where(and(
      eq(sourceSnapshots.id, job.snapshotId), eq(sourceSnapshots.projectId, input.projectId),
      eq(sourceSnapshots.sourceId, source.sourceId), eq(sourceSnapshots.objectId, object.id)
    )).limit(1);
    const [parser] = await tx.select().from(researchParserVersions).where(and(
      eq(researchParserVersions.id, job.parserVersionId), eq(researchParserVersions.projectId, input.projectId),
      eq(researchParserVersions.status, "active")
    )).for("update").limit(1);
    if (!snapshot || snapshot.contentHash !== object.sha256 || !parser
      || object.storageProvider !== "local" || object.storageKey !== input.objectKey
      || object.sha256 !== input.objectSha256 || object.storageKey !== researchObjectKey(object.sha256)
      || object.byteSize !== input.byteSize || object.mediaType !== input.mediaType
      || job.inputHash !== researchIngestionInputHash({ objectSha256: object.sha256,
        parserVersionId: parser.id, parserVersion: parser.parserVersion, parserConfigHash: parser.configHash })) {
      throw new ResearchIngestionRegistrationError("publication_conflict", "上传内容、格式或解析配置与登记记录不一致");
    }
    const publicationStatus = researchIngestionPublicationStatus(job.checkpoint);
    const checkpoint = parseResearchIngestionCheckpoint(job.checkpoint);
    const marker = checkpoint.publication;
    if (publicationStatus === "invalid" || (marker && marker.status !== "invalid"
      && (marker.objectSha256 !== object.sha256 || marker.inputHash !== job.inputHash))) {
      throw new ResearchIngestionRegistrationError("publication_conflict", "上传发布记录无效，请联系管理员");
    }
    // A lost HTTP response is a replay, not a new publication or parser attempt.
    if (publicationStatus === "ready" || publicationStatus === "legacy") {
      return { id: job.id, publicId: job.publicId, status: job.status, version: job.version };
    }
    if (job.status !== "queued" || job.version !== input.expectedVersion || job.pauseRequestedAt) {
      throw new ResearchIngestionRegistrationError("publication_conflict", "上传任务状态已经变化，请刷新后重试");
    }
    // The committed pending row already owns this content address. Cancellation,
    // revocation and membership changes share these locks. Rollback/crash keeps
    // the row recoverable; never compensate by unlinking a shared hash object.
    const published = await input.publish();
    if (published.objectKey !== object.storageKey || published.sha256 !== object.sha256
      || published.byteSize !== object.byteSize || published.mimeType !== object.mediaType) {
      throw new ResearchIngestionRegistrationError("publication_conflict", "上传发布结果与登记记录不一致");
    }
    const result = await tx.update(researchIngestionJobs).set({
      checkpoint: { ...checkpoint, publication: {
        schemaVersion: RESEARCH_INGESTION_PUBLICATION_PROTOCOL_VERSION, status: "ready", objectSha256: object.sha256, inputHash: job.inputHash
      } },
      checkpointVersion: sql`${researchIngestionJobs.checkpointVersion} + 1`,
      nextAttemptAt: null, errorCode: null, errorMessage: null,
      version: sql`${researchIngestionJobs.version} + 1`
    }).where(and(eq(researchIngestionJobs.id, job.id), eq(researchIngestionJobs.version, input.expectedVersion),
      eq(researchIngestionJobs.status, "queued"), isNull(researchIngestionJobs.cancelRequestedAt)));
    if (affectedRows(result) !== 1) throw new ResearchIngestionRegistrationError("publication_conflict", "上传激活失败，请重新上传同一文件");
    return { id: job.id, publicId: job.publicId, status: job.status, version: job.version + 1 };
  });
}

export async function recoverPendingResearchIngestionPublications(input: {
  store?: LocalResearchObjectStore;
  limit?: number;
  now?: Date;
} = {}): Promise<{ scanned: number; activated: number; deferred: number }> {
  const now = input.now ?? new Date();
  const store = input.store ?? new LocalResearchObjectStore();
  const candidates = await db.select().from(researchIngestionJobs).where(and(
    eq(researchIngestionJobs.status, "queued"), isNull(researchIngestionJobs.cancelRequestedAt),
    isNull(researchIngestionJobs.pauseRequestedAt),
    sql`JSON_UNQUOTE(JSON_EXTRACT(${researchIngestionJobs.checkpoint}, '$.publication.status')) = 'pending'`,
    or(isNull(researchIngestionJobs.nextAttemptAt), lte(researchIngestionJobs.nextAttemptAt, now))
  )).orderBy(asc(researchIngestionJobs.updatedAt), asc(researchIngestionJobs.id))
    .limit(Math.min(20, Math.max(1, Math.floor(input.limit ?? 5))));
  const result = { scanned: candidates.length, activated: 0, deferred: 0 };
  for (const job of candidates) {
    // Reserve the retry window, not the business version: a missing-file probe
    // must not invalidate the original HTTP publisher's activation CAS.
    const reserved = await db.update(researchIngestionJobs).set({
      nextAttemptAt: new Date(now.getTime() + 30_000)
    }).where(and(eq(researchIngestionJobs.id, job.id), eq(researchIngestionJobs.version, job.version),
      eq(researchIngestionJobs.status, "queued"), isNull(researchIngestionJobs.cancelRequestedAt),
      or(isNull(researchIngestionJobs.nextAttemptAt), lte(researchIngestionJobs.nextAttemptAt, now))));
    if (affectedRows(reserved) !== 1) continue;
    try {
      if (researchIngestionPublicationStatus(job.checkpoint) !== "pending") throw new Error("INVALID_PUBLICATION");
      const { object } = await loadResearchIngestionInput(job);
      await activateResearchIngestionAfterPublication({
        jobId: job.id, projectId: job.projectId, corpusId: job.corpusId, actorId: job.createdBy,
        expectedVersion: job.version, objectKey: object.storageKey, objectSha256: object.sha256,
        byteSize: object.byteSize, mediaType: object.mediaType,
        publish: async () => {
          const bytes = await store.read(object.storageKey);
          if (bytes.length !== object.byteSize || createHash("sha256").update(bytes).digest("hex") !== object.sha256) {
            throw new Error("INVALID_PUBLICATION_BYTES");
          }
          return { objectKey: object.storageKey, sha256: object.sha256, byteSize: object.byteSize,
            mimeType: object.mediaType as StoredResearchObject["mimeType"],
            detectedFormat: object.detectedFormat as StoredResearchObject["detectedFormat"],
            originalFilename: object.originalFilename ?? "", created: false };
        }
      });
      result.activated += 1;
    } catch {
      // Absent bytes need a re-upload. Raw filesystem/DB errors never enter the
      // public task DTO. Durable pending state remains cancellable and retryable
      // by re-upload, including after a crash immediately after publication.
      result.deferred += 1;
    }
  }
  return result;
}

async function tryClaimJob(row: ResearchIngestionJobRow, owner: string, leaseMs: number, now: Date): Promise<boolean> {
  const result = await db.update(researchIngestionJobs).set({
    status: "running",
    leaseOwner: clean(owner, 191),
    leaseExpiresAt: new Date(now.getTime() + leaseMs),
    heartbeatAt: now,
    startedAt: row.startedAt ?? now,
    attempt: sql`${researchIngestionJobs.attempt} + 1`,
    version: sql`${researchIngestionJobs.version} + 1`
  }).where(and(
    eq(researchIngestionJobs.id, row.id),
    publicationAllowsClaim(),
    eq(researchIngestionJobs.version, row.version),
    lt(researchIngestionJobs.attempt, researchIngestionJobs.maxAttempts),
    or(
      and(
        eq(researchIngestionJobs.status, "queued"),
        isNull(researchIngestionJobs.pauseRequestedAt),
        isNull(researchIngestionJobs.cancelRequestedAt),
        or(isNull(researchIngestionJobs.nextAttemptAt), lte(researchIngestionJobs.nextAttemptAt, now))
      ),
      and(
        eq(researchIngestionJobs.status, "running"),
        isNull(researchIngestionJobs.cancelRequestedAt),
        or(isNull(researchIngestionJobs.leaseExpiresAt), lt(researchIngestionJobs.leaseExpiresAt, now))
      )
    )
  ));
  if (affectedRows(result) !== 1) return false;
  await db.update(researchCorpusSources).set({ status: "ingesting" }).where(and(
    eq(researchCorpusSources.id, row.corpusSourceId),
    inArray(researchCorpusSources.status, ["pending", "ingesting"])
  ));
  return true;
}

async function deadLetterExhaustedJobs(now: Date): Promise<void> {
  const exhausted = await db.select().from(researchIngestionJobs).where(and(
    publicationAllowsClaim(),
    or(
      eq(researchIngestionJobs.status, "queued"),
      and(eq(researchIngestionJobs.status, "running"), isNull(researchIngestionJobs.cancelRequestedAt), or(
        isNull(researchIngestionJobs.leaseExpiresAt), lt(researchIngestionJobs.leaseExpiresAt, now)
      ))
    ),
    sql`${researchIngestionJobs.attempt} >= ${researchIngestionJobs.maxAttempts}`
  )).orderBy(asc(researchIngestionJobs.createdAt)).limit(20);
  for (const job of exhausted) {
    await db.transaction(async (tx) => {
      const result = await tx.update(researchIngestionJobs).set({
        status: "failed", errorCode: "max_attempts_exhausted",
        errorMessage: "摄取作业已达到最大尝试次数", deadLetteredAt: now, completedAt: now,
        leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now,
        version: sql`${researchIngestionJobs.version} + 1`
      }).where(and(
        eq(researchIngestionJobs.id, job.id), eq(researchIngestionJobs.version, job.version),
        inArray(researchIngestionJobs.status, ["queued", "running"])
      ));
      if (affectedRows(result) === 1) {
        await tx.update(researchCorpusSources).set({
          status: "failed", version: sql`${researchCorpusSources.version} + 1`
        }).where(and(eq(researchCorpusSources.id, job.corpusSourceId), inArray(researchCorpusSources.status, ["pending", "ingesting"])));
      }
    });
  }
}

async function cancelAbandonedResearchIngestionJobs(now: Date): Promise<void> {
  const abandoned = await db.select().from(researchIngestionJobs).where(and(
    eq(researchIngestionJobs.status, "running"),
    sql`${researchIngestionJobs.cancelRequestedAt} is not null`,
    or(isNull(researchIngestionJobs.leaseExpiresAt), lt(researchIngestionJobs.leaseExpiresAt, now))
  )).orderBy(asc(researchIngestionJobs.updatedAt)).limit(20);
  for (const job of abandoned) {
    await db.transaction(async (tx) => {
      const [live] = await tx.select().from(researchIngestionJobs)
        .where(eq(researchIngestionJobs.id, job.id)).for("update").limit(1);
      if (!live || live.status !== "running" || !live.cancelRequestedAt
        || (live.leaseExpiresAt && live.leaseExpiresAt >= now)) return;
      await tx.delete(researchChunkEmbeddings).where(eq(researchChunkEmbeddings.ingestionJobId, live.id));
      await tx.delete(researchSourceChunks).where(eq(researchSourceChunks.ingestionJobId, live.id));
      await tx.update(researchParsedBlocks).set({ parentBlockId: null })
        .where(eq(researchParsedBlocks.ingestionJobId, live.id));
      await tx.delete(researchParsedBlocks).where(eq(researchParsedBlocks.ingestionJobId, live.id));
      await tx.update(researchIngestionJobs).set({
        status: "cancelled",
        completedAt: now,
        leaseOwner: null,
        leaseExpiresAt: null,
        heartbeatAt: now,
        version: sql`${researchIngestionJobs.version} + 1`
      }).where(and(
        eq(researchIngestionJobs.id, live.id),
        eq(researchIngestionJobs.version, live.version),
        eq(researchIngestionJobs.status, "running")
      ));
      await tx.update(researchCorpusSources).set({ status: "pending" }).where(and(
        eq(researchCorpusSources.id, live.corpusSourceId),
        eq(researchCorpusSources.status, "ingesting")
      ));
    });
  }
}

export async function claimNextResearchIngestionJob(
  owner: string,
  leaseMs = 30_000,
  now = new Date()
): Promise<ClaimedResearchIngestion | null> {
  await cancelAbandonedResearchIngestionJobs(now);
  await deadLetterExhaustedJobs(now);
  const candidates = await db.select().from(researchIngestionJobs).where(and(
    publicationAllowsClaim(),
    lt(researchIngestionJobs.attempt, researchIngestionJobs.maxAttempts),
    or(
      and(
        eq(researchIngestionJobs.status, "queued"),
        isNull(researchIngestionJobs.pauseRequestedAt),
        isNull(researchIngestionJobs.cancelRequestedAt),
        or(isNull(researchIngestionJobs.nextAttemptAt), lte(researchIngestionJobs.nextAttemptAt, now))
      ),
      and(
        eq(researchIngestionJobs.status, "running"),
        isNull(researchIngestionJobs.cancelRequestedAt),
        or(isNull(researchIngestionJobs.leaseExpiresAt), lt(researchIngestionJobs.leaseExpiresAt, now))
      )
    )
  )).orderBy(desc(researchIngestionJobs.priority), asc(researchIngestionJobs.createdAt)).limit(20);
  for (const candidate of candidates) {
    if (!await tryClaimJob(candidate, owner, leaseMs, now)) continue;
    const job = await findResearchIngestionJob(candidate.id);
    if (!job) throw new Error("INGESTION_JOB_DISAPPEARED");
    return { job, checkpoint: parseResearchIngestionCheckpoint(job.checkpoint) };
  }
  return null;
}

export async function loadResearchIngestionInput(job: ResearchIngestionJobRow): Promise<ResearchIngestionInput> {
  const [corpusSource] = await db.select({ objectId: researchCorpusSources.objectId }).from(researchCorpusSources).where(and(
    eq(researchCorpusSources.id, job.corpusSourceId),
    eq(researchCorpusSources.projectId, job.projectId),
    eq(researchCorpusSources.snapshotId, job.snapshotId)
  )).limit(1);
  if (!corpusSource) throw new Error("INGESTION_LINEAGE_MISSING");
  const [[object], [parser]] = await Promise.all([
    db.select().from(researchSourceObjects).where(and(
      eq(researchSourceObjects.id, corpusSource.objectId), eq(researchSourceObjects.projectId, job.projectId),
      isNull(researchSourceObjects.revokedAt), isNull(researchSourceObjects.deletedAt)
    )).limit(1),
    db.select().from(researchParserVersions).where(and(
      eq(researchParserVersions.id, job.parserVersionId), eq(researchParserVersions.projectId, job.projectId),
      eq(researchParserVersions.status, "active")
    )).limit(1)
  ]);
  if (!object) throw new Error("INGESTION_OBJECT_UNAVAILABLE");
  if (!parser) throw new Error("INGESTION_PARSER_UNAVAILABLE");
  return { object, parser };
}

export async function renewResearchIngestionLease(jobId: number, owner: string, leaseMs = 30_000): Promise<boolean> {
  const now = new Date();
  const result = await db.update(researchIngestionJobs).set({
    heartbeatAt: now,
    leaseExpiresAt: new Date(now.getTime() + leaseMs),
    version: sql`${researchIngestionJobs.version} + 1`
  }).where(and(
    eq(researchIngestionJobs.id, jobId), eq(researchIngestionJobs.status, "running"),
    eq(researchIngestionJobs.leaseOwner, clean(owner, 191))
  ));
  return affectedRows(result) === 1;
}

export async function checkpointResearchIngestion(input: {
  jobId: number;
  owner: string;
  expectedCheckpointVersion: number;
  phase: ResearchIngestionJobRow["phase"];
  checkpoint: ResearchIngestionCheckpoint;
  processedBytes?: number;
  processedBlocks?: number;
  processedChunks?: number;
  leaseMs?: number;
}): Promise<ResearchCheckpointResult> {
  return db.transaction(async (tx) => {
    const [live] = await tx.select().from(researchIngestionJobs)
      .where(eq(researchIngestionJobs.id, input.jobId)).for("update").limit(1);
    if (!live || live.status !== "running" || live.leaseOwner !== clean(input.owner, 191)
      || live.checkpointVersion !== input.expectedCheckpointVersion
      || ["pending", "invalid"].includes(researchIngestionPublicationStatus(live.checkpoint))) {
      return { state: "lease_lost", checkpointVersion: live?.checkpointVersion ?? input.expectedCheckpointVersion };
    }
    const nextCheckpointVersion = live.checkpointVersion + 1;
    const checkpoint = mergeCheckpoint(live.checkpoint, input.checkpoint);
    const now = new Date();
    if (live.cancelRequestedAt) {
      await tx.delete(researchChunkEmbeddings).where(eq(researchChunkEmbeddings.ingestionJobId, live.id));
      await tx.delete(researchSourceChunks).where(eq(researchSourceChunks.ingestionJobId, live.id));
      await tx.update(researchParsedBlocks).set({ parentBlockId: null })
        .where(eq(researchParsedBlocks.ingestionJobId, live.id));
      await tx.delete(researchParsedBlocks).where(eq(researchParsedBlocks.ingestionJobId, live.id));
      await tx.update(researchIngestionJobs).set({
        status: "cancelled", checkpoint, checkpointVersion: nextCheckpointVersion,
        leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now, completedAt: now,
        version: sql`${researchIngestionJobs.version} + 1`
      }).where(eq(researchIngestionJobs.id, live.id));
      await tx.update(researchCorpusSources).set({ status: "pending" }).where(and(
        eq(researchCorpusSources.id, live.corpusSourceId), eq(researchCorpusSources.status, "ingesting")
      ));
      return { state: "cancelled", checkpointVersion: nextCheckpointVersion };
    }
    if (live.pauseRequestedAt) {
      await tx.update(researchIngestionJobs).set({
        status: "paused", checkpoint, checkpointVersion: nextCheckpointVersion,
        leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now,
        version: sql`${researchIngestionJobs.version} + 1`
      }).where(eq(researchIngestionJobs.id, live.id));
      return { state: "paused", checkpointVersion: nextCheckpointVersion };
    }
    await tx.update(researchIngestionJobs).set({
      phase: input.phase,
      checkpoint,
      checkpointVersion: nextCheckpointVersion,
      processedBytes: input.processedBytes ?? live.processedBytes,
      processedBlocks: input.processedBlocks ?? live.processedBlocks,
      processedChunks: input.processedChunks ?? live.processedChunks,
      heartbeatAt: now,
      leaseExpiresAt: new Date(now.getTime() + (input.leaseMs ?? 30_000)),
      version: sql`${researchIngestionJobs.version} + 1`
    }).where(eq(researchIngestionJobs.id, live.id));
    return { state: "running", checkpointVersion: nextCheckpointVersion };
  });
}

export async function requestResearchIngestionPause(jobId: number, requestedBy: number, reason?: string): Promise<boolean> {
  const result = await db.update(researchIngestionJobs).set({
    pauseRequestedAt: new Date(), pauseRequestedBy: requestedBy,
    pauseReason: reason ? clean(reason, 500) : null,
    version: sql`${researchIngestionJobs.version} + 1`
  }).where(and(eq(researchIngestionJobs.id, jobId), publicationAllowsClaim(), inArray(researchIngestionJobs.status, ["queued", "running"])));
  if (affectedRows(result) !== 1) return false;
  // A queued job has no worker to acknowledge the request, so pause it immediately.
  await db.update(researchIngestionJobs).set({ status: "paused" }).where(and(
    eq(researchIngestionJobs.id, jobId), eq(researchIngestionJobs.status, "queued")
  ));
  return true;
}

export async function resumeResearchIngestion(jobId: number): Promise<boolean> {
  const result = await db.update(researchIngestionJobs).set({
    status: "queued", pauseRequestedAt: null, pauseRequestedBy: null, pauseReason: null,
    leaseOwner: null, leaseExpiresAt: null, nextAttemptAt: null,
    version: sql`${researchIngestionJobs.version} + 1`
  }).where(and(eq(researchIngestionJobs.id, jobId), publicationAllowsClaim(), eq(researchIngestionJobs.status, "paused"), isNull(researchIngestionJobs.cancelRequestedAt)));
  return affectedRows(result) === 1;
}

export async function requestResearchIngestionCancel(jobId: number, requestedBy: number, reason?: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(researchIngestionJobs)
      .where(eq(researchIngestionJobs.id, jobId)).for("update").limit(1);
    if (!job || !(["queued", "running", "paused"] as string[]).includes(job.status)) return false;
    const now = new Date();
    const immediatelyCancelled = job.status === "queued" || job.status === "paused";
    await tx.update(researchIngestionJobs).set({
      cancelRequestedAt: now, cancelRequestedBy: requestedBy, cancelReason: reason ? clean(reason, 500) : null,
      ...(immediatelyCancelled ? {
        status: "cancelled" as const, completedAt: now, leaseOwner: null, leaseExpiresAt: null
      } : {}),
      version: sql`${researchIngestionJobs.version} + 1`
    }).where(eq(researchIngestionJobs.id, jobId));
    if (immediatelyCancelled) {
      await tx.delete(researchChunkEmbeddings).where(eq(researchChunkEmbeddings.ingestionJobId, job.id));
      await tx.delete(researchSourceChunks).where(eq(researchSourceChunks.ingestionJobId, job.id));
      await tx.update(researchParsedBlocks).set({ parentBlockId: null })
        .where(eq(researchParsedBlocks.ingestionJobId, job.id));
      await tx.delete(researchParsedBlocks).where(eq(researchParsedBlocks.ingestionJobId, job.id));
      await tx.update(researchCorpusSources).set({ status: "pending" }).where(and(
        eq(researchCorpusSources.id, job.corpusSourceId), eq(researchCorpusSources.status, "ingesting")
      ));
    }
    return true;
  });
}

function parentOrdinalFor(parsed: ParsedResearchSource, ordinal: number): number | null {
  const block = parsed.blocks[ordinal];
  if (!block) return null;
  if (block.kind === "heading") {
    for (let index = ordinal - 1; index >= 0; index -= 1) {
      const candidate = parsed.blocks[index]!;
      if (candidate.kind === "heading" && (candidate.headingLevel ?? 7) < (block.headingLevel ?? 7)) return index;
    }
    return null;
  }
  for (let index = ordinal - 1; index >= 0; index -= 1) {
    if (parsed.blocks[index]!.kind === "heading") return index;
  }
  return null;
}

export async function persistResearchParsedBlocks(input: {
  job: ResearchIngestionJobRow;
  parsed: ParsedResearchSource;
  startOrdinal?: number;
  onProgress?: (processed: number) => Promise<void>;
}): Promise<Map<number, number>> {
  const idByOrdinal = new Map<number, number>();
  const existing = await db.select({
    id: researchParsedBlocks.id, ordinal: researchParsedBlocks.ordinal, contentHash: researchParsedBlocks.contentHash
  }).from(researchParsedBlocks).where(eq(researchParsedBlocks.ingestionJobId, input.job.id));
  const existingByOrdinal = new Map(existing.map((row) => [row.ordinal, row]));
  for (const row of existing) idByOrdinal.set(row.ordinal, row.id);
  for (let ordinal = 0; ordinal < input.parsed.blocks.length; ordinal += 1) {
    const block = input.parsed.blocks[ordinal]!;
    const existingRow = existingByOrdinal.get(ordinal);
    if (existingRow && existingRow.contentHash !== block.contentHash) throw new Error("INGESTION_DERIVATION_CONFLICT");
    if (!existingRow) {
      const parentOrdinal = parentOrdinalFor(input.parsed, ordinal);
      await db.insert(researchParsedBlocks).ignore().values({
        publicId: randomUUID(), projectId: input.job.projectId, corpusSourceId: input.job.corpusSourceId,
        snapshotId: input.job.snapshotId, ingestionJobId: input.job.id, parserVersionId: input.job.parserVersionId,
        parentBlockId: parentOrdinal === null ? null : idByOrdinal.get(parentOrdinal) ?? null,
        blockKind: block.kind, ordinal: block.ordinal, sectionPath: block.locator.headingPath,
        pageStart: block.locator.pageStart ?? null, pageEnd: block.locator.pageEnd ?? null,
        relations: { locator: block.locator, charStart: block.charStart, charEnd: block.charEnd },
        content: block.text, contentHash: block.contentHash, confidence: "1.00000"
      });
      const [created] = await db.select({ id: researchParsedBlocks.id, contentHash: researchParsedBlocks.contentHash })
        .from(researchParsedBlocks).where(and(
          eq(researchParsedBlocks.ingestionJobId, input.job.id), eq(researchParsedBlocks.ordinal, ordinal)
        )).limit(1);
      if (!created || created.contentHash !== block.contentHash) throw new Error("INGESTION_DERIVATION_CONFLICT");
      idByOrdinal.set(ordinal, created.id);
    }
    if (ordinal + 1 >= (input.startOrdinal ?? 0)) await input.onProgress?.(ordinal + 1);
  }
  return idByOrdinal;
}

function chunkKey(job: ResearchIngestionJobRow, chunk: ParsedResearchSource["chunks"][number]): string {
  return createHash("sha256").update(`${job.parserVersionId}:${chunk.ordinal}:${chunk.charStart}:${chunk.charEnd}:${chunk.contentHash}`).digest("hex");
}

export async function persistResearchSourceChunks(input: {
  job: ResearchIngestionJobRow;
  parsed: ParsedResearchSource;
  blockIds: Map<number, number>;
  startOrdinal?: number;
  onProgress?: (processed: number) => Promise<void>;
}): Promise<void> {
  const existing = await db.select({ ordinal: researchSourceChunks.ordinal, contentHash: researchSourceChunks.contentHash })
    .from(researchSourceChunks).where(eq(researchSourceChunks.ingestionJobId, input.job.id));
  const existingByOrdinal = new Map(existing.map((row) => [row.ordinal, row]));
  for (let ordinal = 0; ordinal < input.parsed.chunks.length; ordinal += 1) {
    const chunk = input.parsed.chunks[ordinal]!;
    const existingRow = existingByOrdinal.get(ordinal);
    if (existingRow && existingRow.contentHash !== chunk.contentHash) throw new Error("INGESTION_DERIVATION_CONFLICT");
    if (!existingRow) {
      await db.insert(researchSourceChunks).ignore().values({
        publicId: randomUUID(), projectId: input.job.projectId, corpusSourceId: input.job.corpusSourceId,
        snapshotId: input.job.snapshotId, ingestionJobId: input.job.id, parserVersionId: input.job.parserVersionId,
        parsedBlockId: input.blockIds.get(chunk.blockStartOrdinal) ?? null,
        chunkKey: chunkKey(input.job, chunk), ordinal: chunk.ordinal,
        strategy: "character-block-aware", strategyVersion: "v1",
        startOffset: chunk.charStart, endOffset: chunk.charEnd, sectionPath: chunk.locator.headingPath,
        pageStart: chunk.locator.pageStart ?? null, pageEnd: chunk.locator.pageEnd ?? null,
        tokenCount: null, content: chunk.text, contentHash: chunk.contentHash
      });
      const [created] = await db.select({ contentHash: researchSourceChunks.contentHash }).from(researchSourceChunks).where(and(
        eq(researchSourceChunks.ingestionJobId, input.job.id), eq(researchSourceChunks.ordinal, ordinal)
      )).limit(1);
      if (!created || created.contentHash !== chunk.contentHash) throw new Error("INGESTION_DERIVATION_CONFLICT");
    }
    if (ordinal + 1 >= (input.startOrdinal ?? 0)) await input.onProgress?.(ordinal + 1);
  }
}

export async function completeResearchIngestion(input: {
  jobId: number; owner: string; expectedCheckpointVersion: number; checkpoint: ResearchIngestionCheckpoint;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(researchIngestionJobs).where(eq(researchIngestionJobs.id, input.jobId)).for("update").limit(1);
    if (!job || job.status !== "running" || job.leaseOwner !== clean(input.owner, 191)
      || job.checkpointVersion !== input.expectedCheckpointVersion
      || ["pending", "invalid"].includes(researchIngestionPublicationStatus(job.checkpoint))) return false;
    if (job.cancelRequestedAt || job.pauseRequestedAt) return false;
    const now = new Date();
    // Different parser jobs have different job rows, so locking only the job cannot serialize a
    // head switch. The parent source row is the stable lock even before the first head exists.
    const [corpusSource] = await tx.select({ id: researchCorpusSources.id })
      .from(researchCorpusSources).where(and(
        eq(researchCorpusSources.projectId, job.projectId),
        eq(researchCorpusSources.id, job.corpusSourceId)
      )).for("update").limit(1);
    if (!corpusSource) return false;
    const [currentHead] = await tx.select().from(researchCorpusSourceHeads).where(and(
      eq(researchCorpusSourceHeads.projectId, job.projectId),
      eq(researchCorpusSourceHeads.corpusSourceId, job.corpusSourceId)
    )).for("update").limit(1);

    await tx.update(researchIngestionJobs).set({
      status: "completed", phase: "finalize",
      checkpoint: mergeCheckpoint(job.checkpoint, { ...input.checkpoint, lastPhase: "finalize" }),
      checkpointVersion: job.checkpointVersion + 1,
      leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now,
      completedAt: now, errorCode: null, errorMessage: null, nextAttemptAt: null,
      version: sql`${researchIngestionJobs.version} + 1`
    }).where(eq(researchIngestionJobs.id, job.id));
    await tx.update(researchCorpusSources).set({ status: "ready", version: sql`${researchCorpusSources.version} + 1` })
      .where(and(eq(researchCorpusSources.id, job.corpusSourceId), eq(researchCorpusSources.status, "ingesting")));
    if (currentHead) {
      await tx.update(researchCorpusSourceHeads).set({
        snapshotId: job.snapshotId,
        ingestionJobId: job.id,
        generation: currentHead.generation + 1,
        activatedAt: now
      }).where(and(
        eq(researchCorpusSourceHeads.projectId, job.projectId),
        eq(researchCorpusSourceHeads.corpusSourceId, job.corpusSourceId),
        eq(researchCorpusSourceHeads.generation, currentHead.generation)
      ));
    } else {
      await tx.insert(researchCorpusSourceHeads).values({
        projectId: job.projectId,
        corpusSourceId: job.corpusSourceId,
        snapshotId: job.snapshotId,
        ingestionJobId: job.id,
        generation: 1,
        activatedAt: now
      });
    }
    return true;
  });
}

export async function recordResearchEmbeddingOutcome(input: {
  jobId: number;
  deferred: boolean;
  reason?: ResearchIngestionCheckpoint["embeddingReason"];
  embeddedChunks: number;
  failedEmbeddings: number;
  model?: string;
  modelVersion?: string;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(researchIngestionJobs)
      .where(eq(researchIngestionJobs.id, input.jobId)).for("update").limit(1);
    if (!job || job.status !== "completed") return false;
    const checkpoint: ResearchIngestionCheckpoint = {
      ...parseResearchIngestionCheckpoint(job.checkpoint),
      embeddingDeferred: input.deferred,
      embeddedChunks: Math.max(0, input.embeddedChunks),
      failedEmbeddings: Math.max(0, input.failedEmbeddings),
      ...(input.reason ? { embeddingReason: input.reason } : {}),
      ...(input.model ? { embeddingModel: clean(input.model, 191) } : {}),
      ...(input.modelVersion ? { embeddingModelVersion: clean(input.modelVersion, 80) } : {}),
      lastPhase: "finalize"
    };
    if (!input.deferred) delete checkpoint.embeddingReason;
    await tx.update(researchIngestionJobs).set({
      checkpoint,
      checkpointVersion: sql`${researchIngestionJobs.checkpointVersion} + 1`,
      version: sql`${researchIngestionJobs.version} + 1`
    }).where(and(eq(researchIngestionJobs.id, job.id), eq(researchIngestionJobs.status, "completed")));
    return true;
  });
}

export async function failResearchIngestion(input: {
  jobId: number; owner: string; errorCode: string; errorMessage: string; retryable: boolean; now?: Date;
}): Promise<"retry_scheduled" | "failed" | "lease_lost"> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(researchIngestionJobs).where(eq(researchIngestionJobs.id, input.jobId)).for("update").limit(1);
    if (!job || job.status !== "running" || job.leaseOwner !== clean(input.owner, 191)) return "lease_lost";
    const now = input.now ?? new Date();
    const shouldRetry = input.retryable && job.attempt < job.maxAttempts;
    await tx.update(researchIngestionJobs).set({
      status: shouldRetry ? "queued" : "failed",
      leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now,
      nextAttemptAt: shouldRetry ? new Date(now.getTime() + Math.min(300_000, 1_000 * 2 ** Math.max(0, job.attempt - 1))) : null,
      errorCode: clean(input.errorCode, 80), errorMessage: clean(input.errorMessage, 4_000),
      deadLetteredAt: shouldRetry ? null : now,
      completedAt: shouldRetry ? null : now,
      version: sql`${researchIngestionJobs.version} + 1`
    }).where(eq(researchIngestionJobs.id, job.id));
    if (!shouldRetry) {
      await tx.update(researchCorpusSources).set({ status: "failed", version: sql`${researchCorpusSources.version} + 1` })
        .where(and(eq(researchCorpusSources.id, job.corpusSourceId), eq(researchCorpusSources.status, "ingesting")));
    }
    return shouldRetry ? "retry_scheduled" : "failed";
  });
}
