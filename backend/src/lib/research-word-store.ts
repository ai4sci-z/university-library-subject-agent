import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  auditLogs,
  manuscriptProposalSections,
  manuscriptProposals,
  manuscriptRevisions,
  manuscriptSections,
  projectMembers,
  researchManuscripts,
  researchProjects,
  researchWordArtifacts,
  researchWordArtifactVersions,
  researchWordJobs,
  users
} from "../db/schema.js";
import { buildAuditRecord, type AuditInput } from "./audit.js";
import { safeWordFailureCode } from "./research-word-errors.js";
import { manuscriptContentHash, normalizeManuscriptSections } from "./manuscript-sections.js";
import { researchObjectKey, type StoredResearchObject } from "./research-object-store.js";
import {
  ACADEMIC_WORD_STYLE_TOKENS,
  RESEARCH_WORD_EQUATION_POLICY,
  RESEARCH_WORD_EXPORT_GENERATOR_VERSION,
  RESEARCH_WORD_EXPORT_SCHEMA_VERSION
} from "./research-word-export.js";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const HASH = /^[0-9a-f]{64}$/;
const SAFE_KEY = /^[A-Za-z0-9._:-]{8,64}$/;

export type ResearchWordJobRow = typeof researchWordJobs.$inferSelect;
export type ResearchWordArtifactRow = typeof researchWordArtifacts.$inferSelect;
export type ResearchWordVersionRow = typeof researchWordArtifactVersions.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type WordAuditContext = AuditInput["context"];

async function recordWordExportAudit(tx: Transaction, job: ResearchWordJobRow, input: {
  event: "requested" | "completed" | "failed" | "retry_scheduled" | "retried" | "cancelled";
  actorId?: number;
  context?: WordAuditContext;
  reason?: string;
  after?: Record<string, number | string>;
}) {
  if (job.direction !== "export") return;
  const [actor] = input.actorId === undefined ? [] : await tx.select({ id: users.id, name: users.name, role: users.role })
    .from(users).where(eq(users.id, input.actorId)).limit(1);
  if (input.actorId !== undefined && !actor) throw new ResearchWordStoreError("not_found", "操作者不存在");
  await tx.insert(auditLogs).values(buildAuditRecord({
    actor: actor ?? null, actorRole: "system", context: input.context,
    action: `research_word.export_${input.event}`, targetType: "research_word_job", targetId: job.id,
    outcome: ["failed", "retry_scheduled"].includes(input.event) ? "failure" : "success",
    reason: input.reason,
    after: { projectId: job.projectId, manuscriptId: job.manuscriptId, revisionId: job.revisionId,
      requestedBy: job.createdBy, attempt: job.attempt, ...input.after }
  }));
}

export class ResearchWordStoreError extends Error {
  constructor(
    public readonly category: "not_found" | "forbidden" | "conflict" | "invalid" | "stale" | "configuration" | "toolchain_changed",
    message: string
  ) {
    super(message);
    this.name = "ResearchWordStoreError";
  }
}

export interface ResearchWordToolchainConfig {
  generatorVersion: string;
  presetVersion: string;
  schemaVersion: string;
  equationPolicy: string;
  toolchainVersion: string;
  maxAttempts: number;
}

export interface ResearchWordGateResult {
  package: { status: "passed"; resultHash: string };
  reopen: { status: "passed"; resultHash: string };
  render: { status: "passed"; resultHash: string; pageCount: number; warningCount: number };
}

function clean(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function affectedRows(result: unknown): number {
  const value = Array.isArray(result) ? result[0] : result;
  return Number((value as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function stable(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, normalize(child)]));
    return item;
  };
  return JSON.stringify(normalize(value));
}

function safeFilename(value: string): string {
  const filename = clean(value, 255);
  if (!filename || filename === "." || filename === ".." || filename.includes("/")
    || filename.includes("\\") || filename.includes("\0") || !filename.toLowerCase().endsWith(".docx")) {
    throw new ResearchWordStoreError("invalid", "Word 文件名不合法");
  }
  return filename;
}

function assertHash(value: string, label: string): string {
  if (!HASH.test(value)) throw new ResearchWordStoreError("invalid", `${label}摘要不合法`);
  return value;
}

function validateGates(gates: ResearchWordGateResult): void {
  for (const [name, gate] of Object.entries(gates)) {
    if (gate.status !== "passed" || !HASH.test(gate.resultHash)) {
      throw new ResearchWordStoreError("invalid", `${name} 验收门未通过`);
    }
  }
  if (!Number.isInteger(gates.render.pageCount) || gates.render.pageCount <= 0 || gates.render.pageCount > 100_000
    || !Number.isInteger(gates.render.warningCount) || gates.render.warningCount < 0 || gates.render.warningCount > 100_000) {
    throw new ResearchWordStoreError("invalid", "Word 渲染验收指标不合法");
  }
}

export function loadResearchWordConfig(environment: NodeJS.ProcessEnv = process.env): ResearchWordToolchainConfig {
  const config = {
    generatorVersion: clean(environment.RESEARCH_WORD_GENERATOR_VERSION || RESEARCH_WORD_EXPORT_GENERATOR_VERSION, 80),
    presetVersion: clean(environment.RESEARCH_WORD_PRESET_VERSION || ACADEMIC_WORD_STYLE_TOKENS.version, 80),
    schemaVersion: clean(environment.RESEARCH_WORD_SCHEMA_VERSION || RESEARCH_WORD_EXPORT_SCHEMA_VERSION, 80),
    equationPolicy: clean(environment.RESEARCH_WORD_EQUATION_POLICY || RESEARCH_WORD_EQUATION_POLICY, 80),
    toolchainVersion: clean(environment.RESEARCH_WORD_TOOLCHAIN_VERSION || "docx+libreoffice-v1", 191),
    maxAttempts: Number(environment.RESEARCH_WORD_MAX_ATTEMPTS || 2)
  };
  if (!config.generatorVersion || !config.presetVersion || !config.schemaVersion || !config.equationPolicy || !config.toolchainVersion
    || !Number.isInteger(config.maxAttempts) || config.maxAttempts < 1 || config.maxAttempts > 5) {
    throw new ResearchWordStoreError("configuration", "Word 工具链配置不合法");
  }
  if (config.generatorVersion !== RESEARCH_WORD_EXPORT_GENERATOR_VERSION
    || config.presetVersion !== ACADEMIC_WORD_STYLE_TOKENS.version
    || config.schemaVersion !== RESEARCH_WORD_EXPORT_SCHEMA_VERSION
    || config.equationPolicy !== RESEARCH_WORD_EQUATION_POLICY) {
    throw new ResearchWordStoreError("configuration", "Word 工具链版本必须与当前镜像内生成器完全一致");
  }
  return config;
}

export const WORD_TOOLCHAIN_CHANGED_MESSAGE = "导出功能已更新，请重新导出此文稿版本。";

export function wordExportNeedsRegeneration(job: Pick<ResearchWordJobRow,
  "direction" | "generatorVersion" | "presetVersion" | "schemaVersion" | "equationPolicy">): boolean {
  return job.direction === "export" && (job.generatorVersion !== RESEARCH_WORD_EXPORT_GENERATOR_VERSION
    || job.presetVersion !== ACADEMIC_WORD_STYLE_TOKENS.version
    || job.schemaVersion !== RESEARCH_WORD_EXPORT_SCHEMA_VERSION
    || job.equationPolicy !== RESEARCH_WORD_EQUATION_POLICY);
}

async function lockWriter(tx: Transaction, projectId: number, userId: number): Promise<"owner" | "editor" | null> {
  // Match project-member administration without relying on the optimizer's JOIN order.
  const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
    .where(eq(researchProjects.id, projectId)).for("update").limit(1);
  if (project?.status !== "active") return null;
  const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
    .for("update").limit(1);
  return member?.role === "owner" || member?.role === "editor" ? member.role : null;
}

/**
 * 上传正文写入内容寻址对象库之前的只读强血缘门。
 *
 * createOrReuseWordJob 仍会在事务和行锁下再次验证同一组不变量；这里不是用来
 * 代替最终 CAS，而是确保 project A + manuscript/revision B 之类的拒绝请求不会
 * 先把用户 DOCX 永久写进对象存储。并发撤权仍由后续事务复核负责关闭。
 */
export async function assertWordImportLineage(input: {
  projectId: number;
  manuscriptId: number;
  revisionId: number;
  userId: number;
}): Promise<void> {
  const [row] = await db.select({
    projectStatus: researchProjects.status,
    role: projectMembers.role,
    manuscriptStatus: researchManuscripts.status,
    manuscriptArchivedAt: researchManuscripts.archivedAt,
    revisionId: manuscriptRevisions.id
  }).from(researchProjects).innerJoin(projectMembers, and(
    eq(projectMembers.projectId, researchProjects.id),
    eq(projectMembers.userId, input.userId)
  )).innerJoin(researchManuscripts, and(
    eq(researchManuscripts.projectId, researchProjects.id),
    eq(researchManuscripts.id, input.manuscriptId)
  )).innerJoin(manuscriptRevisions, and(
    eq(manuscriptRevisions.projectId, researchProjects.id),
    eq(manuscriptRevisions.manuscriptId, researchManuscripts.id),
    eq(manuscriptRevisions.id, input.revisionId)
  )).where(eq(researchProjects.id, input.projectId)).limit(1);
  if (!row || row.projectStatus !== "active"
    || (row.role !== "owner" && row.role !== "editor")
    || row.manuscriptStatus !== "active" || row.manuscriptArchivedAt || !row.revisionId) {
    throw new ResearchWordStoreError("not_found", "文稿版本不存在");
  }
}

async function jobWriterAndLineageAreCurrent(job: ResearchWordJobRow): Promise<boolean> {
  const [row] = await db.select({ role: projectMembers.role }).from(researchWordJobs)
    .innerJoin(researchProjects, eq(researchProjects.id, researchWordJobs.projectId))
    .innerJoin(projectMembers, and(
      eq(projectMembers.projectId, researchWordJobs.projectId),
      eq(projectMembers.userId, researchWordJobs.createdBy)
    )).innerJoin(researchManuscripts, and(
      eq(researchManuscripts.projectId, researchWordJobs.projectId),
      eq(researchManuscripts.id, researchWordJobs.manuscriptId)
    )).innerJoin(manuscriptRevisions, and(
      eq(manuscriptRevisions.projectId, researchWordJobs.projectId),
      eq(manuscriptRevisions.manuscriptId, researchWordJobs.manuscriptId),
      eq(manuscriptRevisions.id, researchWordJobs.revisionId),
      eq(manuscriptRevisions.contentHash, researchWordJobs.revisionContentHash)
    )).where(and(
      eq(researchWordJobs.id, job.id), eq(researchProjects.status, "active"),
      isNull(researchManuscripts.archivedAt)
    )).limit(1);
  return row?.role === "owner" || row?.role === "editor";
}

async function lockJobLineage(tx: Transaction, jobId: number, owner?: string) {
  // The unlocked read only locates the project; authorization and job state use current locked reads.
  const [candidate] = await tx.select({ projectId: researchWordJobs.projectId, createdBy: researchWordJobs.createdBy })
    .from(researchWordJobs).where(eq(researchWordJobs.id, jobId)).limit(1);
  if (!candidate || !await lockWriter(tx, candidate.projectId, candidate.createdBy)) return null;
  const [job] = await tx.select().from(researchWordJobs).where(eq(researchWordJobs.id, jobId)).for("update").limit(1);
  if (!job || job.projectId !== candidate.projectId || job.createdBy !== candidate.createdBy
    || (owner !== undefined && job.leaseOwner !== clean(owner, 191))) return null;
  const [revision] = await tx.select({ contentHash: manuscriptRevisions.contentHash })
    .from(manuscriptRevisions).innerJoin(researchManuscripts, and(
      eq(researchManuscripts.projectId, manuscriptRevisions.projectId),
      eq(researchManuscripts.id, manuscriptRevisions.manuscriptId)
    )).where(and(
      eq(manuscriptRevisions.projectId, job.projectId),
      eq(manuscriptRevisions.manuscriptId, job.manuscriptId),
      eq(manuscriptRevisions.id, job.revisionId),
      eq(manuscriptRevisions.contentHash, job.revisionContentHash),
      isNull(researchManuscripts.archivedAt)
    )).for("update").limit(1);
  return revision ? job : null;
}

async function ensureArtifact(tx: Transaction, input: {
  projectId: number; manuscriptId: number; title: string; createdBy: number;
}): Promise<ResearchWordArtifactRow> {
  const [existing] = await tx.select().from(researchWordArtifacts).where(and(
    eq(researchWordArtifacts.projectId, input.projectId),
    eq(researchWordArtifacts.manuscriptId, input.manuscriptId)
  )).for("update").limit(1);
  if (existing) {
    if (existing.status !== "active") throw new ResearchWordStoreError("conflict", "Word Artifact 已归档");
    return existing;
  }
  const publicId = randomUUID();
  const [created] = await tx.insert(researchWordArtifacts).values({
    publicId, projectId: input.projectId, manuscriptId: input.manuscriptId,
    title: clean(input.title, 255) || "论文 Word 文档", createdBy: input.createdBy
  });
  const [artifact] = await tx.select().from(researchWordArtifacts)
    .where(eq(researchWordArtifacts.id, Number(created.insertId))).limit(1);
  if (!artifact) throw new Error("WORD_ARTIFACT_CREATE_FAILED");
  return artifact;
}

async function createOrReuseWordJob(input: {
  projectId: number;
  manuscriptId: number;
  revisionId: number;
  requestKey: string;
  createdBy: number;
  direction: "export" | "import";
  stored?: StoredResearchObject;
  deferPublication?: boolean;
  environment?: NodeJS.ProcessEnv;
  auditContext?: WordAuditContext;
}) {
  const requestKey = clean(input.requestKey, 64);
  if (!SAFE_KEY.test(requestKey)) throw new ResearchWordStoreError("invalid", "Word 作业 requestKey 不合法");
  const config = loadResearchWordConfig(input.environment);
  const stored = input.stored;
  if (input.direction === "import") {
    if (!stored || stored.mimeType !== DOCX_MIME || stored.detectedFormat !== "docx"
      || stored.objectKey !== researchObjectKey(stored.sha256) || stored.byteSize <= 0) {
      throw new ResearchWordStoreError("invalid", "导入对象不是经服务端验证的 DOCX");
    }
    safeFilename(stored.originalFilename);
  } else if (stored) {
    throw new ResearchWordStoreError("invalid", "导出作业不能携带输入对象路径");
  }
  return db.transaction(async (tx) => {
    if (!await lockWriter(tx, input.projectId, input.createdBy)) {
      throw new ResearchWordStoreError("not_found", "论文项目不存在");
    }
    const [revision] = await tx.select({
      contentHash: manuscriptRevisions.contentHash,
      title: researchManuscripts.title,
      manuscriptStatus: researchManuscripts.status,
      archivedAt: researchManuscripts.archivedAt
    }).from(manuscriptRevisions).innerJoin(researchManuscripts, and(
      eq(researchManuscripts.projectId, manuscriptRevisions.projectId),
      eq(researchManuscripts.id, manuscriptRevisions.manuscriptId)
    )).where(and(
      eq(manuscriptRevisions.projectId, input.projectId),
      eq(manuscriptRevisions.manuscriptId, input.manuscriptId),
      eq(manuscriptRevisions.id, input.revisionId)
    )).for("update").limit(1);
    if (!revision || revision.archivedAt || revision.manuscriptStatus !== "active") {
      throw new ResearchWordStoreError("not_found", "文稿版本不存在");
    }
    const artifact = await ensureArtifact(tx, {
      projectId: input.projectId, manuscriptId: input.manuscriptId,
      title: revision.title, createdBy: input.createdBy
    });
    const inputHash = sha256(stable({
      schemaVersion: 1, direction: input.direction, projectId: input.projectId,
      manuscriptId: input.manuscriptId, revisionId: input.revisionId,
      revisionContentHash: revision.contentHash,
      ...(stored ? { objectSha256: stored.sha256, byteSize: stored.byteSize } : {}),
      config
    }));
    const [replay] = await tx.select().from(researchWordJobs).where(and(
      eq(researchWordJobs.projectId, input.projectId),
      eq(researchWordJobs.manuscriptId, input.manuscriptId),
      eq(researchWordJobs.createdBy, input.createdBy),
      eq(researchWordJobs.requestKey, requestKey)
    )).limit(1);
    if (replay) {
      if (replay.inputHash !== inputHash) throw new ResearchWordStoreError("conflict", "requestKey 已绑定其他 Word 输入");
      return { job: replay, artifact, idempotent: true, reused: true };
    }
    const [reusable] = await tx.select().from(researchWordJobs).where(and(
      eq(researchWordJobs.projectId, input.projectId),
      eq(researchWordJobs.manuscriptId, input.manuscriptId),
      eq(researchWordJobs.artifactId, artifact.id),
      eq(researchWordJobs.inputHash, inputHash),
      eq(researchWordJobs.direction, input.direction)
    )).orderBy(desc(researchWordJobs.createdAt)).limit(1);
    if (reusable) return { job: reusable, artifact, idempotent: false, reused: true };
    const publicId = randomUUID();
    const [created] = await tx.insert(researchWordJobs).values({
      publicId, projectId: input.projectId, manuscriptId: input.manuscriptId,
      revisionId: input.revisionId, revisionContentHash: revision.contentHash,
      artifactId: artifact.id, direction: input.direction,
      sourceKind: input.direction === "export" ? "manuscript_revision" : "uploaded_docx",
      requestKey, inputHash, maxAttempts: config.maxAttempts,
      generatorVersion: config.generatorVersion, presetVersion: config.presetVersion,
      schemaVersion: config.schemaVersion, equationPolicy: config.equationPolicy, toolchainVersion: config.toolchainVersion,
      ...(input.direction === "import" && input.deferPublication
        ? { status: "packaging" as const, phase: "persist" as const }
        : {}),
      ...(stored ? {
        inputStorageProvider: "local", inputStorageBucket: "research-objects",
        inputStorageKey: stored.objectKey, inputObjectSha256: stored.sha256,
        inputByteSize: stored.byteSize, inputMimeType: stored.mimeType,
        inputFilename: safeFilename(stored.originalFilename)
      } : {}),
      createdBy: input.createdBy
    });
    const [job] = await tx.select().from(researchWordJobs).where(eq(researchWordJobs.id, Number(created.insertId))).limit(1);
    if (!job) throw new Error("WORD_JOB_CREATE_FAILED");
    await recordWordExportAudit(tx, job, { event: "requested", actorId: input.createdBy, context: input.auditContext,
      after: { status: job.status } });
    return { job, artifact, idempotent: false, reused: false };
  });
}

export function createOrReuseWordExportJob(input: Omit<Parameters<typeof createOrReuseWordJob>[0], "direction" | "stored">) {
  return createOrReuseWordJob({ ...input, direction: "export" });
}

export function createOrReuseWordImportJob(input: Omit<Parameters<typeof createOrReuseWordJob>[0], "direction"> & {
  stored: StoredResearchObject;
}) {
  return createOrReuseWordJob({ ...input, direction: "import" });
}

/**
 * Activates an import only after its bound immutable object is readable. Jobs
 * in packaging/persist are deliberately outside both worker claim queries.
 */
export async function activateWordImportAfterPublication(input: {
  jobId: number;
  createdBy: number;
  expectedVersion: number;
  objectKey: string;
  objectSha256: string;
  publish: () => Promise<unknown>;
}): Promise<ResearchWordJobRow> {
  return db.transaction(async (tx) => {
    const [candidate] = await tx.select({ projectId: researchWordJobs.projectId }).from(researchWordJobs)
      .where(eq(researchWordJobs.id, input.jobId)).limit(1);
    if (!candidate || !await lockWriter(tx, candidate.projectId, input.createdBy)) {
      throw new ResearchWordStoreError("not_found", "Word 产物不存在");
    }
    const [job] = await tx.select().from(researchWordJobs)
      .where(eq(researchWordJobs.id, input.jobId)).for("update").limit(1);
    if (!job || job.direction !== "import"
      || job.inputStorageKey !== input.objectKey || job.inputObjectSha256 !== input.objectSha256) {
      throw new ResearchWordStoreError("stale", "Word 导入发布绑定已经变化");
    }
    if (job.status !== "packaging") {
      // Idempotent request replay after a successful activation/completion.
      if (["queued", "running", "completed", "failed", "cancelled"].includes(job.status)) {
        await input.publish();
        return job;
      }
      throw new ResearchWordStoreError("stale", "Word 导入发布状态已经变化");
    }
    if (job.phase !== "persist" || job.version !== input.expectedVersion) {
      throw new ResearchWordStoreError("stale", "Word 导入发布 CAS 失败");
    }
    // Publish while the writer/project/job locks are held. A concurrent revoke
    // cannot pass between the final ACL decision and publication. If publish or
    // commit fails, the already committed packaging row still owns the content
    // address and remains outside worker claim queries.
    await input.publish();
    const updated = await tx.update(researchWordJobs).set({
      status: "queued", phase: "prepare", nextAttemptAt: null,
      version: sql`${researchWordJobs.version} + 1`
    }).where(and(
      eq(researchWordJobs.id, job.id), eq(researchWordJobs.status, "packaging"),
      eq(researchWordJobs.version, input.expectedVersion)
    ));
    if (affectedRows(updated) !== 1) throw new ResearchWordStoreError("stale", "Word 导入发布 CAS 失败");
    const [active] = await tx.select().from(researchWordJobs).where(eq(researchWordJobs.id, job.id)).limit(1);
    if (!active) throw new Error("WORD_IMPORT_ACTIVATE_FAILED");
    return active;
  });
}

export async function findWordJobByPublicId(projectId: number, publicId: string): Promise<ResearchWordJobRow | null> {
  const [row] = await db.select().from(researchWordJobs).where(and(
    eq(researchWordJobs.projectId, projectId), eq(researchWordJobs.publicId, clean(publicId, 36))
  )).limit(1);
  return row ?? null;
}

export async function listWordJobs(input: { projectId: number; manuscriptId?: number; limit?: number }) {
  return db.select().from(researchWordJobs).where(and(
    eq(researchWordJobs.projectId, input.projectId),
    input.manuscriptId ? eq(researchWordJobs.manuscriptId, input.manuscriptId) : undefined
  )).orderBy(desc(researchWordJobs.createdAt)).limit(Math.max(1, Math.min(100, input.limit ?? 30)));
}

export async function listWordArtifactVersions(input: { projectId: number; manuscriptId: number; limit?: number }) {
  return db.select().from(researchWordArtifactVersions).where(and(
    eq(researchWordArtifactVersions.projectId, input.projectId),
    eq(researchWordArtifactVersions.manuscriptId, input.manuscriptId),
    eq(researchWordArtifactVersions.status, "ready")
  )).orderBy(desc(researchWordArtifactVersions.versionNo)).limit(Math.max(1, Math.min(100, input.limit ?? 30)));
}

async function tryClaim(job: ResearchWordJobRow, owner: string, leaseMs: number, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    const live = await lockJobLineage(tx, job.id);
    if (!live || live.version !== job.version) return false;
    const eligible = and(
      eq(researchWordJobs.id, live.id), eq(researchWordJobs.version, live.version),
      or(
        and(eq(researchWordJobs.status, "queued"), or(isNull(researchWordJobs.nextAttemptAt), lte(researchWordJobs.nextAttemptAt, now))),
        and(eq(researchWordJobs.status, "running"), or(isNull(researchWordJobs.leaseExpiresAt), lt(researchWordJobs.leaseExpiresAt, now)))
      )
    );
    const changed = wordExportNeedsRegeneration(live);
    if (changed || live.attempt >= live.maxAttempts) {
      // Keep the old input/provenance immutable; a fresh export binds the current generator.
      const terminal = await tx.update(researchWordJobs).set({
        status: "failed", phase: "prepare", leaseOwner: null, leaseExpiresAt: null,
        heartbeatAt: now, nextAttemptAt: null, completedAt: now,
        errorCode: changed ? "word_toolchain_changed" : "max_attempts",
        errorMessage: changed ? WORD_TOOLCHAIN_CHANGED_MESSAGE : "Word 作业多次中断，请重试。",
        version: sql`${researchWordJobs.version} + 1`
      }).where(eligible);
      if (affectedRows(terminal) === 1) await recordWordExportAudit(tx, live, { event: "failed",
        reason: changed ? "word_toolchain_changed" : "max_attempts", after: { status: "failed" } });
      return false;
    }
    const result = await tx.update(researchWordJobs).set({
      status: "running", phase: "prepare", leaseOwner: clean(owner, 191),
      leaseExpiresAt: new Date(now.getTime() + leaseMs), heartbeatAt: now,
      startedAt: live.startedAt ?? now, attempt: sql`${researchWordJobs.attempt} + 1`,
      version: sql`${researchWordJobs.version} + 1`
    }).where(eligible);
    return affectedRows(result) === 1;
  });
}

export async function claimNextWordExportJob(owner: string, leaseMs = 60_000, now = new Date()) {
  const candidates = await db.select().from(researchWordJobs).where(and(
    eq(researchWordJobs.direction, "export"),
    or(
      and(eq(researchWordJobs.status, "queued"), or(isNull(researchWordJobs.nextAttemptAt), lte(researchWordJobs.nextAttemptAt, now))),
      and(eq(researchWordJobs.status, "running"), or(isNull(researchWordJobs.leaseExpiresAt), lt(researchWordJobs.leaseExpiresAt, now)))
    )
  )).orderBy(asc(researchWordJobs.createdAt)).limit(20);
  for (const candidate of candidates) {
    if (!await tryClaim(candidate, owner, leaseMs, now)) continue;
    const [job] = await db.select().from(researchWordJobs).where(eq(researchWordJobs.id, candidate.id)).limit(1);
    return job ?? null;
  }
  return null;
}

export async function claimNextWordImportJob(owner: string, leaseMs = 60_000, now = new Date()) {
  const candidates = await db.select().from(researchWordJobs).where(and(
    eq(researchWordJobs.direction, "import"),
    or(
      and(eq(researchWordJobs.status, "queued"), or(isNull(researchWordJobs.nextAttemptAt), lte(researchWordJobs.nextAttemptAt, now))),
      and(eq(researchWordJobs.status, "running"), or(isNull(researchWordJobs.leaseExpiresAt), lt(researchWordJobs.leaseExpiresAt, now)))
    )
  )).orderBy(asc(researchWordJobs.createdAt)).limit(20);
  for (const candidate of candidates) {
    if (!await tryClaim(candidate, owner, leaseMs, now)) continue;
    const [job] = await db.select().from(researchWordJobs).where(eq(researchWordJobs.id, candidate.id)).limit(1);
    return job ?? null;
  }
  return null;
}

export async function renewWordJobLease(jobId: number, owner: string, leaseMs = 60_000): Promise<boolean> {
  return db.transaction(async (tx) => {
    const job = await lockJobLineage(tx, jobId, owner);
    if (!job || job.status !== "running") return false;
    const now = new Date();
    const result = await tx.update(researchWordJobs).set({
      // heartbeat 不是用户可见的状态转换，不能推进 semantic CAS version；否则
      // worker 每次续租都会让自己持有的 expectedVersion 立即陈旧。
      heartbeatAt: now, leaseExpiresAt: new Date(now.getTime() + leaseMs)
    }).where(and(eq(researchWordJobs.id, job.id), eq(researchWordJobs.status, "running"), eq(researchWordJobs.leaseOwner, clean(owner, 191))));
    return affectedRows(result) === 1;
  });
}

export async function loadWordExportPayload(jobId: number, owner: string) {
  const [job] = await db.select().from(researchWordJobs).where(and(
    eq(researchWordJobs.id, jobId), eq(researchWordJobs.direction, "export"),
    eq(researchWordJobs.status, "running"), eq(researchWordJobs.leaseOwner, clean(owner, 191))
  )).limit(1);
  if (!job || !await jobWriterAndLineageAreCurrent(job)) throw new ResearchWordStoreError("stale", "Word 导出租约已失效");
  const [manuscript] = await db.select().from(researchManuscripts).where(and(
    eq(researchManuscripts.projectId, job.projectId), eq(researchManuscripts.id, job.manuscriptId),
    isNull(researchManuscripts.archivedAt)
  )).limit(1);
  const [revision] = await db.select().from(manuscriptRevisions).where(and(
    eq(manuscriptRevisions.projectId, job.projectId), eq(manuscriptRevisions.manuscriptId, job.manuscriptId),
    eq(manuscriptRevisions.id, job.revisionId), eq(manuscriptRevisions.contentHash, job.revisionContentHash)
  )).limit(1);
  if (!manuscript || !revision) throw new ResearchWordStoreError("stale", "导出文稿版本已失效");
  const sections = await db.select().from(manuscriptSections).where(and(
    eq(manuscriptSections.projectId, job.projectId), eq(manuscriptSections.manuscriptId, job.manuscriptId),
    eq(manuscriptSections.revisionId, job.revisionId)
  )).orderBy(asc(manuscriptSections.sortOrder));
  if (!sections.length) throw new ResearchWordStoreError("stale", "导出文稿没有可用章节");
  return { job, manuscript, revision, sections };
}

export async function loadWordImportPayload(jobId: number, owner: string) {
  const [job] = await db.select().from(researchWordJobs).where(and(
    eq(researchWordJobs.id, jobId), eq(researchWordJobs.direction, "import"),
    eq(researchWordJobs.status, "running"), eq(researchWordJobs.leaseOwner, clean(owner, 191))
  )).limit(1);
  if (!job || !await jobWriterAndLineageAreCurrent(job)
    || !job.inputStorageKey || !job.inputObjectSha256 || !job.inputByteSize || !job.inputFilename) {
    throw new ResearchWordStoreError("stale", "Word 导入租约或对象已经失效");
  }
  if (job.inputStorageKey !== researchObjectKey(job.inputObjectSha256) || job.inputMimeType !== DOCX_MIME) {
    throw new ResearchWordStoreError("stale", "Word 导入对象血缘不合法");
  }
  return {
    job,
    object: {
      objectKey: job.inputStorageKey, sha256: job.inputObjectSha256,
      byteSize: job.inputByteSize, mimeType: DOCX_MIME, filename: job.inputFilename
    }
  };
}

export async function completeWordExportJob(input: {
  jobId: number; owner: string; expectedVersion: number;
  stored: StoredResearchObject;
  manifest: {
    semanticContentHash: string;
    packageSha256: string;
    generatorVersion: string;
    styleTokenVersion: string;
    schemaVersion: string;
    equationPolicy: string;
  };
  gates: ResearchWordGateResult;
  objectVersion?: string; etag?: string;
}): Promise<ResearchWordVersionRow> {
  validateGates(input.gates);
  if (input.stored.mimeType !== DOCX_MIME || input.stored.detectedFormat !== "docx"
    || input.stored.objectKey !== researchObjectKey(input.stored.sha256) || input.stored.byteSize <= 0) {
    throw new ResearchWordStoreError("invalid", "导出对象不是经服务端验证的 DOCX");
  }
  assertHash(input.manifest.semanticContentHash, "语义内容");
  if (input.manifest.packageSha256 !== input.stored.sha256) {
    throw new ResearchWordStoreError("invalid", "Word manifest 与对象摘要不一致");
  }
  const filename = safeFilename(input.stored.originalFilename);
  return db.transaction(async (tx) => {
    const job = await lockJobLineage(tx, input.jobId, input.owner);
    if (!job || job.direction !== "export" || job.status !== "running" || job.version !== input.expectedVersion) {
      throw new ResearchWordStoreError("stale", "Word 导出作业已经变化");
    }
    if (input.manifest.generatorVersion !== job.generatorVersion
      || input.manifest.styleTokenVersion !== job.presetVersion
      || input.manifest.schemaVersion !== job.schemaVersion
      || input.manifest.equationPolicy !== job.equationPolicy) {
      throw new ResearchWordStoreError("invalid", "Word manifest 与服务端工具链契约不一致");
    }
    const [artifact] = await tx.select().from(researchWordArtifacts).where(and(
      eq(researchWordArtifacts.projectId, job.projectId), eq(researchWordArtifacts.manuscriptId, job.manuscriptId),
      eq(researchWordArtifacts.id, job.artifactId), eq(researchWordArtifacts.status, "active")
    )).for("update").limit(1);
    if (!artifact) throw new ResearchWordStoreError("stale", "Word Artifact 已失效");
    // The locator read may predate a competing publisher; allocate from the current locked version.
    const [latest] = await tx.select({ versionNo: researchWordArtifactVersions.versionNo })
      .from(researchWordArtifactVersions).where(eq(researchWordArtifactVersions.artifactId, artifact.id))
      .orderBy(desc(researchWordArtifactVersions.versionNo)).for("update").limit(1);
    const publicId = randomUUID();
    const [created] = await tx.insert(researchWordArtifactVersions).values({
      publicId, projectId: job.projectId, manuscriptId: job.manuscriptId,
      revisionId: job.revisionId, revisionContentHash: job.revisionContentHash,
      artifactId: job.artifactId, exportJobId: job.id, versionNo: (latest?.versionNo ?? 0) + 1,
      objectSha256: input.stored.sha256, byteSize: input.stored.byteSize, mimeType: DOCX_MIME,
      storageProvider: "local", storageBucket: "research-objects", storageKey: input.stored.objectKey,
      objectVersion: clean(input.objectVersion, 191) || null, etag: clean(input.etag, 191) || null,
      filename, generatorVersion: job.generatorVersion, presetVersion: job.presetVersion,
      schemaVersion: job.schemaVersion, equationPolicy: job.equationPolicy, toolchainVersion: job.toolchainVersion,
      packageGateStatus: "passed", packageGateResultHash: input.gates.package.resultHash,
      reopenGateStatus: "passed", reopenGateResultHash: input.gates.reopen.resultHash,
      renderGateStatus: "passed", renderGateResultHash: input.gates.render.resultHash,
      pageCount: input.gates.render.pageCount, warningCount: input.gates.render.warningCount,
      createdBy: job.createdBy
    });
    const now = new Date();
    const result = await tx.update(researchWordJobs).set({
      status: "completed", phase: "persist", packageGateStatus: "passed",
      packageGateResultHash: input.gates.package.resultHash, reopenGateStatus: "passed",
      reopenGateResultHash: input.gates.reopen.resultHash, renderGateStatus: "passed",
      renderGateResultHash: input.gates.render.resultHash, leaseOwner: null, leaseExpiresAt: null,
      heartbeatAt: now, completedAt: now, errorCode: null, errorMessage: null,
      version: sql`${researchWordJobs.version} + 1`
    }).where(and(eq(researchWordJobs.id, job.id), eq(researchWordJobs.version, input.expectedVersion)));
    if (affectedRows(result) !== 1) throw new ResearchWordStoreError("stale", "Word 导出完成 CAS 失败");
    await tx.update(researchWordArtifacts).set({ version: sql`${researchWordArtifacts.version} + 1` })
      .where(eq(researchWordArtifacts.id, artifact.id));
    const [version] = await tx.select().from(researchWordArtifactVersions).where(eq(researchWordArtifactVersions.id, Number(created.insertId))).limit(1);
    if (!version) throw new Error("WORD_VERSION_CREATE_FAILED");
    await recordWordExportAudit(tx, job, { event: "completed", after: {
      status: "completed", versionNo: version.versionNo, pageCount: version.pageCount!, byteSize: version.byteSize
    } });
    return version;
  });
}

const WORD_OBJECT_PUBLICATION_PENDING = "object_publication_pending";

/**
 * Binds an export content address to an invisible version row before the
 * object store is mutated. A crashed/stale worker therefore leaves a durable,
 * retryable reference rather than an unowned content-addressed object.
 */
export async function reserveWordExportObject(
  input: Parameters<typeof completeWordExportJob>[0]
): Promise<ResearchWordVersionRow> {
  validateGates(input.gates);
  if (input.stored.mimeType !== DOCX_MIME || input.stored.detectedFormat !== "docx"
    || input.stored.objectKey !== researchObjectKey(input.stored.sha256) || input.stored.byteSize <= 0) {
    throw new ResearchWordStoreError("invalid", "导出对象不是经服务端验证的 DOCX");
  }
  assertHash(input.manifest.semanticContentHash, "语义内容");
  if (input.manifest.packageSha256 !== input.stored.sha256) {
    throw new ResearchWordStoreError("invalid", "Word manifest 与对象摘要不一致");
  }
  const filename = safeFilename(input.stored.originalFilename);
  return db.transaction(async (tx) => {
    const job = await lockJobLineage(tx, input.jobId, input.owner);
    if (!job || job.direction !== "export" || job.status !== "running" || job.version !== input.expectedVersion) {
      throw new ResearchWordStoreError("stale", "Word 导出作业已经变化");
    }
    if (input.manifest.generatorVersion !== job.generatorVersion
      || input.manifest.styleTokenVersion !== job.presetVersion
      || input.manifest.schemaVersion !== job.schemaVersion
      || input.manifest.equationPolicy !== job.equationPolicy) {
      throw new ResearchWordStoreError("invalid", "Word manifest 与服务端工具链契约不一致");
    }
    const [artifact] = await tx.select().from(researchWordArtifacts).where(and(
      eq(researchWordArtifacts.projectId, job.projectId), eq(researchWordArtifacts.manuscriptId, job.manuscriptId),
      eq(researchWordArtifacts.id, job.artifactId), eq(researchWordArtifacts.status, "active")
    )).for("update").limit(1);
    if (!artifact) throw new ResearchWordStoreError("stale", "Word Artifact 已失效");

    const [existing] = await tx.select().from(researchWordArtifactVersions)
      .where(eq(researchWordArtifactVersions.exportJobId, job.id)).for("update").limit(1);
    if (existing) {
      const exact = existing.status === "invalidated"
        && existing.invalidationReason === WORD_OBJECT_PUBLICATION_PENDING
        && existing.objectSha256 === input.stored.sha256
        && existing.byteSize === input.stored.byteSize
        && existing.storageKey === input.stored.objectKey
        && existing.filename === filename
        && existing.packageGateResultHash === input.gates.package.resultHash
        && existing.reopenGateResultHash === input.gates.reopen.resultHash
        && existing.renderGateResultHash === input.gates.render.resultHash;
      if (!exact) throw new ResearchWordStoreError("conflict", "Word 导出发布预留与当前对象不一致");
      return existing;
    }

    // Ignore the locator's older snapshot when a different job published while we waited.
    const [latest] = await tx.select({ versionNo: researchWordArtifactVersions.versionNo })
      .from(researchWordArtifactVersions).where(eq(researchWordArtifactVersions.artifactId, artifact.id))
      .orderBy(desc(researchWordArtifactVersions.versionNo)).for("update").limit(1);
    const [created] = await tx.insert(researchWordArtifactVersions).values({
      publicId: randomUUID(), projectId: job.projectId, manuscriptId: job.manuscriptId,
      revisionId: job.revisionId, revisionContentHash: job.revisionContentHash,
      artifactId: job.artifactId, exportJobId: job.id, versionNo: (latest?.versionNo ?? 0) + 1,
      objectSha256: input.stored.sha256, byteSize: input.stored.byteSize, mimeType: DOCX_MIME,
      storageProvider: "local", storageBucket: "research-objects", storageKey: input.stored.objectKey,
      objectVersion: clean(input.objectVersion, 191) || null, etag: clean(input.etag, 191) || null,
      filename, generatorVersion: job.generatorVersion, presetVersion: job.presetVersion,
      schemaVersion: job.schemaVersion, equationPolicy: job.equationPolicy, toolchainVersion: job.toolchainVersion,
      packageGateStatus: "passed", packageGateResultHash: input.gates.package.resultHash,
      reopenGateStatus: "passed", reopenGateResultHash: input.gates.reopen.resultHash,
      renderGateStatus: "passed", renderGateResultHash: input.gates.render.resultHash,
      pageCount: input.gates.render.pageCount, warningCount: input.gates.render.warningCount,
      status: "invalidated", invalidatedAt: new Date(), invalidationReason: WORD_OBJECT_PUBLICATION_PENDING,
      createdBy: job.createdBy
    });
    const [version] = await tx.select().from(researchWordArtifactVersions)
      .where(eq(researchWordArtifactVersions.id, Number(created.insertId))).limit(1);
    if (!version) throw new Error("WORD_VERSION_RESERVE_FAILED");
    return version;
  });
}

/** Makes a previously bound and now published object visible, using the same lease CAS. */
export async function finalizeReservedWordExport(input: {
  jobId: number;
  owner: string;
  expectedVersion: number;
  versionId: number;
}): Promise<ResearchWordVersionRow> {
  return db.transaction(async (tx) => {
    const job = await lockJobLineage(tx, input.jobId, input.owner);
    if (!job || job.direction !== "export" || job.status !== "running" || job.version !== input.expectedVersion) {
      throw new ResearchWordStoreError("stale", "Word 导出作业已经变化");
    }
    const [version] = await tx.select().from(researchWordArtifactVersions).where(and(
      eq(researchWordArtifactVersions.id, input.versionId),
      eq(researchWordArtifactVersions.exportJobId, job.id),
      eq(researchWordArtifactVersions.status, "invalidated"),
      eq(researchWordArtifactVersions.invalidationReason, WORD_OBJECT_PUBLICATION_PENDING)
    )).for("update").limit(1);
    if (!version) throw new ResearchWordStoreError("stale", "Word 导出发布预留已经变化");
    const [artifact] = await tx.select().from(researchWordArtifacts).where(and(
      eq(researchWordArtifacts.id, job.artifactId), eq(researchWordArtifacts.status, "active")
    )).for("update").limit(1);
    if (!artifact) throw new ResearchWordStoreError("stale", "Word Artifact 已失效");

    const visible = await tx.update(researchWordArtifactVersions).set({
      status: "ready", invalidatedAt: null, invalidationReason: null
    }).where(and(
      eq(researchWordArtifactVersions.id, version.id),
      eq(researchWordArtifactVersions.status, "invalidated")
    ));
    if (affectedRows(visible) !== 1) throw new ResearchWordStoreError("stale", "Word 导出发布 CAS 失败");
    const now = new Date();
    const completed = await tx.update(researchWordJobs).set({
      status: "completed", phase: "persist", packageGateStatus: "passed",
      packageGateResultHash: version.packageGateResultHash, reopenGateStatus: "passed",
      reopenGateResultHash: version.reopenGateResultHash, renderGateStatus: "passed",
      renderGateResultHash: version.renderGateResultHash, leaseOwner: null, leaseExpiresAt: null,
      heartbeatAt: now, completedAt: now, errorCode: null, errorMessage: null,
      version: sql`${researchWordJobs.version} + 1`
    }).where(and(eq(researchWordJobs.id, job.id), eq(researchWordJobs.version, input.expectedVersion)));
    if (affectedRows(completed) !== 1) throw new ResearchWordStoreError("stale", "Word 导出完成 CAS 失败");
    await tx.update(researchWordArtifacts).set({ version: sql`${researchWordArtifacts.version} + 1` })
      .where(eq(researchWordArtifacts.id, artifact.id));
    const [ready] = await tx.select().from(researchWordArtifactVersions)
      .where(eq(researchWordArtifactVersions.id, version.id)).limit(1);
    if (!ready) throw new Error("WORD_VERSION_FINALIZE_FAILED");
    await recordWordExportAudit(tx, job, { event: "completed", after: {
      status: "completed", versionNo: ready.versionNo, pageCount: ready.pageCount!, byteSize: ready.byteSize
    } });
    return ready;
  });
}

export async function completeWordImportJob(input: {
  jobId: number; owner: string; expectedVersion: number;
  proposal: {
    title: string; summary?: string;
    sections: Array<{ sectionKey?: string; heading: string; level: number; sortOrder?: number; content: string }>;
    contentHash: string;
  };
  gates: ResearchWordGateResult;
}): Promise<{ proposalId: number; proposalPublicId: string | null }> {
  validateGates(input.gates);
  const sections = normalizeManuscriptSections(input.proposal.sections);
  const contentHash = manuscriptContentHash(sections);
  if (contentHash !== assertHash(input.proposal.contentHash, "导入提案")) {
    throw new ResearchWordStoreError("invalid", "导入提案内容摘要不一致");
  }
  return db.transaction(async (tx) => {
    const job = await lockJobLineage(tx, input.jobId, input.owner);
    if (!job || job.direction !== "import" || job.status !== "running" || job.version !== input.expectedVersion) {
      throw new ResearchWordStoreError("stale", "Word 导入作业已经变化");
    }
    const requestKey = `word-import:${job.publicId}`;
    const [proposalInsert] = await tx.insert(manuscriptProposals).values({
      projectId: job.projectId, manuscriptId: job.manuscriptId, baseRevisionId: job.revisionId,
      sourceRevisionId: job.revisionId, proposalKind: "word_import", status: "pending",
      contentHash, requestKey, requestHash: job.inputHash,
      title: clean(input.proposal.title, 255) || "Word 导入提案",
      summary: clean(input.proposal.summary, 500) || "从 DOCX 导入，等待人工确认",
      createdBy: job.createdBy
    });
    const proposalId = Number(proposalInsert.insertId);
    await tx.insert(manuscriptProposalSections).values(sections.map((section) => ({
      ...section, projectId: job.projectId, manuscriptId: job.manuscriptId, proposalId
    })));
    const now = new Date();
    const result = await tx.update(researchWordJobs).set({
      status: "completed", phase: "proposal", outputProposalId: proposalId,
      packageGateStatus: "passed", packageGateResultHash: input.gates.package.resultHash,
      reopenGateStatus: "passed", reopenGateResultHash: input.gates.reopen.resultHash,
      renderGateStatus: "passed", renderGateResultHash: input.gates.render.resultHash,
      leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now, completedAt: now,
      errorCode: null, errorMessage: null, version: sql`${researchWordJobs.version} + 1`
    }).where(and(eq(researchWordJobs.id, job.id), eq(researchWordJobs.version, input.expectedVersion)));
    if (affectedRows(result) !== 1) throw new ResearchWordStoreError("stale", "Word 导入完成 CAS 失败");
    return { proposalId, proposalPublicId: null };
  });
}

export async function cancelWordJob(input: {
  projectId: number; jobId: number; expectedVersion: number; requestedBy: number;
  auditContext?: WordAuditContext;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!await lockWriter(tx, input.projectId, input.requestedBy)) return false;
    const [job] = await tx.select().from(researchWordJobs).where(and(
      eq(researchWordJobs.projectId, input.projectId), eq(researchWordJobs.id, input.jobId)
    )).for("update").limit(1);
    if (!job || job.version !== input.expectedVersion || !["queued", "running", "failed"].includes(job.status)) return false;
    const now = new Date();
    const result = await tx.update(researchWordJobs).set({
      status: "cancelled", leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now,
      completedAt: now, errorCode: "cancelled_by_user", errorMessage: "Word 作业由项目成员取消",
      version: sql`${researchWordJobs.version} + 1`
    }).where(and(eq(researchWordJobs.id, job.id), eq(researchWordJobs.version, input.expectedVersion)));
    if (affectedRows(result) !== 1) return false;
    await recordWordExportAudit(tx, job, { event: "cancelled", actorId: input.requestedBy,
      context: input.auditContext, after: { status: "cancelled" } });
    return true;
  });
}

export async function retryWordJob(input: {
  projectId: number; jobId: number; expectedVersion: number; requestedBy: number;
  auditContext?: WordAuditContext;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!await lockWriter(tx, input.projectId, input.requestedBy)) return false;
    const [job] = await tx.select().from(researchWordJobs).where(and(
      eq(researchWordJobs.projectId, input.projectId), eq(researchWordJobs.id, input.jobId)
    )).for("update").limit(1);
    if (!job || job.version !== input.expectedVersion || job.status !== "failed") return false;
    if (wordExportNeedsRegeneration(job)) throw new ResearchWordStoreError("toolchain_changed", WORD_TOOLCHAIN_CHANGED_MESSAGE);
    const result = await tx.update(researchWordJobs).set({
      status: "queued", phase: "prepare", attempt: 0, leaseOwner: null, leaseExpiresAt: null,
      heartbeatAt: null, nextAttemptAt: new Date(), completedAt: null,
      packageGateStatus: null, packageGateResultHash: null,
      reopenGateStatus: null, reopenGateResultHash: null,
      renderGateStatus: null, renderGateResultHash: null,
      errorCode: null, errorMessage: null, version: sql`${researchWordJobs.version} + 1`
    }).where(and(eq(researchWordJobs.id, job.id), eq(researchWordJobs.version, input.expectedVersion)));
    if (affectedRows(result) !== 1) return false;
    await recordWordExportAudit(tx, job, { event: "retried", actorId: input.requestedBy,
      context: input.auditContext, after: { status: "queued", attempt: 0 } });
    return true;
  });
}

export async function failWordJob(input: {
  jobId: number; owner: string; errorCode: string; retryable: boolean; now?: Date;
}): Promise<"retry_scheduled" | "failed" | "lease_lost"> {
  return db.transaction(async (tx) => {
    const job = await lockJobLineage(tx, input.jobId, input.owner);
    if (!job || job.status !== "running") return "lease_lost";
    const now = input.now ?? new Date();
    const retry = input.retryable && job.attempt < job.maxAttempts;
    const errorCode = safeWordFailureCode(input.errorCode);
    await tx.update(researchWordJobs).set({
      status: retry ? "queued" : "failed", phase: "prepare", leaseOwner: null, leaseExpiresAt: null,
      heartbeatAt: now, nextAttemptAt: retry ? new Date(now.getTime() + Math.min(60_000, 2 ** job.attempt * 1_000)) : null,
      completedAt: retry ? null : now, errorCode,
      errorMessage: "Word 处理失败，未发布任何产物版本", version: sql`${researchWordJobs.version} + 1`
    }).where(eq(researchWordJobs.id, job.id));
    await recordWordExportAudit(tx, job, { event: retry ? "retry_scheduled" : "failed", reason: errorCode,
      after: { status: retry ? "queued" : "failed" } });
    return retry ? "retry_scheduled" : "failed";
  });
}

type WordDownloadRequest = {
  projectId: number; versionPublicId: string; userId: number;
};
export type ResearchWordDownloadObject = {
  objectKey: string; sha256: string; byteSize: number; mimeType: string; filename: string;
};

async function readAuthorizedWordDownload(reader: Pick<typeof db, "select">, input: WordDownloadRequest,
  lock = false): Promise<ResearchWordDownloadObject | null> {
  const query = reader.select({
    projectStatus: researchProjects.status, memberRole: projectMembers.role,
    artifactStatus: researchWordArtifacts.status, manuscriptStatus: researchManuscripts.status,
    manuscriptArchivedAt: researchManuscripts.archivedAt,
    versionStatus: researchWordArtifactVersions.status, objectKey: researchWordArtifactVersions.storageKey,
    sha256: researchWordArtifactVersions.objectSha256, byteSize: researchWordArtifactVersions.byteSize,
    mimeType: researchWordArtifactVersions.mimeType, filename: researchWordArtifactVersions.filename
  }).from(researchWordArtifactVersions)
    .innerJoin(researchWordArtifacts, and(
      eq(researchWordArtifacts.projectId, researchWordArtifactVersions.projectId),
      eq(researchWordArtifacts.id, researchWordArtifactVersions.artifactId)
    )).innerJoin(researchManuscripts, and(
      eq(researchManuscripts.projectId, researchWordArtifactVersions.projectId),
      eq(researchManuscripts.id, researchWordArtifactVersions.manuscriptId)
    )).innerJoin(researchProjects, eq(researchProjects.id, researchWordArtifactVersions.projectId))
    .innerJoin(projectMembers, and(
      eq(projectMembers.projectId, researchWordArtifactVersions.projectId),
      eq(projectMembers.userId, input.userId)
    )).where(and(
      eq(researchWordArtifactVersions.projectId, input.projectId),
      eq(researchWordArtifactVersions.publicId, clean(input.versionPublicId, 36))
    )).limit(1);
  const [row] = await (lock ? query.for("share") : query);
  if (!row || row.projectStatus !== "active" || row.artifactStatus !== "active" || row.manuscriptArchivedAt
    || row.manuscriptStatus !== "active"
    || row.versionStatus !== "ready" || !["owner", "editor", "reviewer", "viewer"].includes(row.memberRole)
    || row.mimeType !== DOCX_MIME || row.objectKey !== researchObjectKey(row.sha256)) return null;
  return { objectKey: row.objectKey, sha256: row.sha256, byteSize: row.byteSize, mimeType: row.mimeType, filename: row.filename };
}

export function resolveAuthorizedWordDownload(input: WordDownloadRequest): Promise<ResearchWordDownloadObject | null> {
  return readAuthorizedWordDownload(db, input);
}

export async function auditAuthorizedWordDownload(input: WordDownloadRequest & {
  expected: ResearchWordDownloadObject;
  actor: NonNullable<AuditInput["actor"]>;
  auditContext?: WordAuditContext;
  outcome?: "success" | "failure";
  reason?: "object_unavailable" | "integrity_mismatch";
}): Promise<boolean> {
  if (input.actor.id !== input.userId) return false;
  return db.transaction(async (tx) => {
    // Downloads and writers acquire the project first, before any artifact/version JOIN locks.
    const [project] = await tx.select({ status: researchProjects.status }).from(researchProjects)
      .where(eq(researchProjects.id, input.projectId)).for("share").limit(1);
    if (project?.status !== "active") return false;
    // Keep authorization and the download record in one locked transaction after disk I/O.
    const current = await readAuthorizedWordDownload(tx, input, true);
    const expected = input.expected;
    if (!current || current.objectKey !== expected.objectKey || current.sha256 !== expected.sha256
      || current.byteSize !== expected.byteSize || current.mimeType !== expected.mimeType
      || current.filename !== expected.filename) return false;
    await tx.insert(auditLogs).values(buildAuditRecord({ actor: input.actor, context: input.auditContext,
      action: "research_word.download", targetType: "research_word_version", targetId: input.versionPublicId,
      outcome: input.outcome ?? "success", reason: input.reason,
      after: { projectId: input.projectId, byteSize: current.byteSize }
    }));
    return true;
  });
}
