import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  projectMembers,
  researchCodeArtifactRevisions,
  researchCodeArtifacts,
  researchProjects
} from "../db/schema.js";
import {
  RESEARCH_PYTHON_CODE_VALIDATOR_VERSION,
  canonicalizeManualResearchPythonCodeArtifact,
  validateResearchPythonCodeArtifactAsync,
  type ResearchPythonCodeArtifact,
  type ResearchPythonCodeArtifactInput,
  type ResearchPythonCodeValidationResult
} from "./research-code-artifact.js";

export type ResearchCodeArtifactRow = typeof researchCodeArtifacts.$inferSelect;
export type ResearchCodeRevisionRow = typeof researchCodeArtifactRevisions.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class ResearchCodeArtifactStoreError extends Error {
  constructor(public readonly category: "invalid" | "not_found" | "forbidden" | "conflict", message: string) {
    super(message);
    this.name = "ResearchCodeArtifactStoreError";
  }
}

function stable(value: unknown): string {
  const normalize = (item: unknown): unknown => Array.isArray(item) ? item.map(normalize)
    : item && typeof item === "object" ? Object.fromEntries(Object.entries(item as Record<string, unknown>)
      .filter(([, child]) => child !== undefined).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, normalize(child)])) : item;
  return JSON.stringify(normalize(value));
}

function sha(value: unknown): string { return createHash("sha256").update(stable(value)).digest("hex"); }
function affected(result: unknown): number {
  const row = Array.isArray(result) ? result[0] : result;
  return Number((row as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

async function lockWriter(tx: Transaction, projectId: number, userId: number): Promise<void> {
  const [row] = await tx.select({ status: researchProjects.status, role: projectMembers.role })
    .from(researchProjects).innerJoin(projectMembers, and(
      eq(projectMembers.projectId, researchProjects.id), eq(projectMembers.userId, userId)
    )).where(eq(researchProjects.id, projectId)).for("update").limit(1);
  if (!row) throw new ResearchCodeArtifactStoreError("not_found", "代码产物不存在");
  if (row.status !== "active") throw new ResearchCodeArtifactStoreError("conflict", "项目已归档");
  if (row.role !== "owner" && row.role !== "editor") throw new ResearchCodeArtifactStoreError("forbidden", "当前角色不可写入代码产物");
}

async function validateForPersistence(input: ResearchPythonCodeArtifactInput): Promise<{
  artifact: ResearchPythonCodeArtifact;
  validation: ResearchPythonCodeValidationResult;
}> {
  const artifact = canonicalizeManualResearchPythonCodeArtifact(input);
  const validation = await validateResearchPythonCodeArtifactAsync(artifact);
  if (validation.status === "failed" || validation.riskLevel === "high" || validation.riskLevel === "critical") {
    throw new ResearchCodeArtifactStoreError("invalid", "代码未通过静态安全验证，未保存任何版本");
  }
  if (validation.executionPerformed || validation.executableClaimAllowed) {
    throw new ResearchCodeArtifactStoreError("invalid", "静态验证结果不得声明代码已经执行或可执行");
  }
  return { artifact, validation };
}

export interface CreateResearchCodeArtifactInput {
  projectId: number;
  title: string;
  requestKey: string;
  artifact: ResearchPythonCodeArtifactInput;
  createdBy: number;
}

export interface CreateResearchCodeRevisionInput {
  projectId: number;
  artifactPublicId: string;
  expectedCurrentRevisionPublicId: string;
  requestKey: string;
  artifact: ResearchPythonCodeArtifactInput;
  changeSummary?: string;
  createdBy: number;
}

export type ResearchCodeArtifactView = {
  artifact: ResearchCodeArtifactRow;
  currentRevision: ResearchCodeRevisionRow;
};

function revisionValues(input: {
  projectId: number; artifactId: number; revisionNo: number; parentRevisionId: number | null;
  requestKey: string; requestHash: string; artifact: ResearchPythonCodeArtifact;
  validation: ResearchPythonCodeValidationResult; changeSummary?: string; createdBy: number;
}) {
  return {
    publicId: randomUUID(), projectId: input.projectId, artifactId: input.artifactId,
    parentRevisionId: input.parentRevisionId, revisionNo: input.revisionNo, language: "python" as const,
    artifactSchemaVersion: input.artifact.schemaVersion,
    validationSchemaVersion: input.validation.schemaVersion,
    validatorVersion: RESEARCH_PYTHON_CODE_VALIDATOR_VERSION,
    artifactHash: input.validation.artifactHash, validationHash: input.validation.validationHash,
    artifactDocument: input.artifact, validationDocument: input.validation,
    riskLevel: input.validation.riskLevel, validationStatus: input.validation.status,
    executionPerformed: false, executableClaimAllowed: false,
    modelAlias: input.artifact.provenance.modelAlias,
    promptVersion: input.artifact.provenance.promptVersion,
    toolVersion: input.artifact.provenance.toolVersion,
    requestKey: input.requestKey, requestHash: input.requestHash,
    changeSummary: input.changeSummary?.trim() || null, createdBy: input.createdBy
  };
}

async function viewByInternalId(tx: Transaction, projectId: number, artifactId: number): Promise<ResearchCodeArtifactView> {
  const [row] = await tx.select({ artifact: researchCodeArtifacts, currentRevision: researchCodeArtifactRevisions })
    .from(researchCodeArtifacts).innerJoin(researchCodeArtifactRevisions, and(
      eq(researchCodeArtifactRevisions.projectId, researchCodeArtifacts.projectId),
      eq(researchCodeArtifactRevisions.artifactId, researchCodeArtifacts.id),
      eq(researchCodeArtifactRevisions.id, researchCodeArtifacts.currentRevisionId)
    )).where(and(eq(researchCodeArtifacts.projectId, projectId), eq(researchCodeArtifacts.id, artifactId))).limit(1);
  if (!row) throw new ResearchCodeArtifactStoreError("not_found", "代码产物不存在");
  return row;
}

export async function createResearchCodeArtifact(input: CreateResearchCodeArtifactInput): Promise<{ item: ResearchCodeArtifactView; idempotent: boolean }> {
  const { artifact, validation } = await validateForPersistence(input.artifact);
  const requestHash = sha({ projectId: input.projectId, title: input.title.trim(), artifactHash: validation.artifactHash });
  return db.transaction(async (tx) => {
    await lockWriter(tx, input.projectId, input.createdBy);
    const [existing] = await tx.select().from(researchCodeArtifacts).where(and(
      eq(researchCodeArtifacts.projectId, input.projectId), eq(researchCodeArtifacts.createdBy, input.createdBy),
      eq(researchCodeArtifacts.requestKey, input.requestKey)
    )).for("update").limit(1);
    if (existing) {
      if (existing.requestHash !== requestHash) throw new ResearchCodeArtifactStoreError("conflict", "幂等键已用于不同请求");
      return { item: await viewByInternalId(tx, input.projectId, existing.id), idempotent: true };
    }
    const [created] = await tx.insert(researchCodeArtifacts).values({
      publicId: randomUUID(), projectId: input.projectId, title: input.title.trim(), language: "python",
      currentRevisionId: null, requestKey: input.requestKey, requestHash, createdBy: input.createdBy
    });
    const artifactId = Number(created.insertId);
    const [revision] = await tx.insert(researchCodeArtifactRevisions).values(revisionValues({
      projectId: input.projectId, artifactId, revisionNo: 1, parentRevisionId: null,
      requestKey: input.requestKey, requestHash, artifact, validation, createdBy: input.createdBy
    }));
    const revisionId = Number(revision.insertId);
    const [updated] = await tx.update(researchCodeArtifacts).set({ currentRevisionId: revisionId })
      .where(and(eq(researchCodeArtifacts.id, artifactId), sql`${researchCodeArtifacts.currentRevisionId} is null`));
    if (affected(updated) !== 1) throw new ResearchCodeArtifactStoreError("conflict", "代码产物初始化冲突");
    return { item: await viewByInternalId(tx, input.projectId, artifactId), idempotent: false };
  });
}

export async function createResearchCodeArtifactRevision(input: CreateResearchCodeRevisionInput): Promise<{ item: ResearchCodeArtifactView; idempotent: boolean }> {
  const { artifact: canonicalArtifact, validation } = await validateForPersistence(input.artifact);
  const requestHash = sha({ artifactPublicId: input.artifactPublicId, expected: input.expectedCurrentRevisionPublicId,
    artifactHash: validation.artifactHash, changeSummary: input.changeSummary?.trim() || null });
  return db.transaction(async (tx) => {
    await lockWriter(tx, input.projectId, input.createdBy);
    const [artifact] = await tx.select().from(researchCodeArtifacts).where(and(
      eq(researchCodeArtifacts.projectId, input.projectId), eq(researchCodeArtifacts.publicId, input.artifactPublicId),
      eq(researchCodeArtifacts.status, "active")
    )).for("update").limit(1);
    if (!artifact || artifact.currentRevisionId === null) throw new ResearchCodeArtifactStoreError("not_found", "代码产物不存在");
    const [existing] = await tx.select().from(researchCodeArtifactRevisions).where(and(
      eq(researchCodeArtifactRevisions.artifactId, artifact.id), eq(researchCodeArtifactRevisions.requestKey, input.requestKey)
    )).limit(1);
    if (existing) {
      if (existing.requestHash !== requestHash) throw new ResearchCodeArtifactStoreError("conflict", "幂等键已用于不同修订");
      return { item: await viewByInternalId(tx, input.projectId, artifact.id), idempotent: true };
    }
    const [current] = await tx.select().from(researchCodeArtifactRevisions).where(and(
      eq(researchCodeArtifactRevisions.projectId, input.projectId), eq(researchCodeArtifactRevisions.artifactId, artifact.id),
      eq(researchCodeArtifactRevisions.id, artifact.currentRevisionId)
    )).limit(1);
    if (!current || current.publicId !== input.expectedCurrentRevisionPublicId) throw new ResearchCodeArtifactStoreError("conflict", "当前修订已变化");
    if (current.artifactHash === validation.artifactHash) throw new ResearchCodeArtifactStoreError("invalid", "新修订与当前代码完全相同");
    const [created] = await tx.insert(researchCodeArtifactRevisions).values(revisionValues({
      projectId: input.projectId, artifactId: artifact.id, revisionNo: current.revisionNo + 1,
      parentRevisionId: current.id, requestKey: input.requestKey, requestHash, artifact: canonicalArtifact,
      validation, changeSummary: input.changeSummary, createdBy: input.createdBy
    }));
    const revisionId = Number(created.insertId);
    const [updated] = await tx.update(researchCodeArtifacts).set({
      currentRevisionId: revisionId, version: sql`${researchCodeArtifacts.version} + 1`
    }).where(and(eq(researchCodeArtifacts.id, artifact.id), eq(researchCodeArtifacts.currentRevisionId, current.id), eq(researchCodeArtifacts.version, artifact.version)));
    if (affected(updated) !== 1) throw new ResearchCodeArtifactStoreError("conflict", "当前修订已变化");
    return { item: await viewByInternalId(tx, input.projectId, artifact.id), idempotent: false };
  });
}

export async function listResearchCodeArtifacts(input: { projectId: number; userId: number; limit: number }): Promise<ResearchCodeArtifactView[]> {
  return db.select({ artifact: researchCodeArtifacts, currentRevision: researchCodeArtifactRevisions })
    .from(researchCodeArtifacts).innerJoin(projectMembers, and(
      eq(projectMembers.projectId, researchCodeArtifacts.projectId), eq(projectMembers.userId, input.userId)
    )).innerJoin(researchCodeArtifactRevisions, and(
      eq(researchCodeArtifactRevisions.projectId, researchCodeArtifacts.projectId),
      eq(researchCodeArtifactRevisions.artifactId, researchCodeArtifacts.id),
      eq(researchCodeArtifactRevisions.id, researchCodeArtifacts.currentRevisionId)
    )).where(and(eq(researchCodeArtifacts.projectId, input.projectId), eq(researchCodeArtifacts.status, "active")))
    .orderBy(desc(researchCodeArtifacts.updatedAt), asc(researchCodeArtifacts.id)).limit(input.limit);
}

export async function findResearchCodeArtifact(input: { projectId: number; userId: number; artifactPublicId: string }): Promise<ResearchCodeArtifactView | null> {
  const [row] = await db.select({ artifact: researchCodeArtifacts, currentRevision: researchCodeArtifactRevisions })
    .from(researchCodeArtifacts).innerJoin(projectMembers, and(
      eq(projectMembers.projectId, researchCodeArtifacts.projectId), eq(projectMembers.userId, input.userId)
    )).innerJoin(researchCodeArtifactRevisions, and(
      eq(researchCodeArtifactRevisions.projectId, researchCodeArtifacts.projectId),
      eq(researchCodeArtifactRevisions.artifactId, researchCodeArtifacts.id),
      eq(researchCodeArtifactRevisions.id, researchCodeArtifacts.currentRevisionId)
    )).where(and(eq(researchCodeArtifacts.projectId, input.projectId), eq(researchCodeArtifacts.publicId, input.artifactPublicId), eq(researchCodeArtifacts.status, "active"))).limit(1);
  return row ?? null;
}
