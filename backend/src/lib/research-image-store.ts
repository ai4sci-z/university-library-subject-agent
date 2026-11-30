import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { and, asc, desc, eq, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  attachmentPages,
  auditLogs,
  observationRuns,
  observations,
  projectAttachments,
  projectMembers,
  researchProjects,
  users
} from "../db/schema.js";
import {
  RESEARCH_IMAGE_CONTRACT_VERSION,
  RESEARCH_IMAGE_MAX_BYTES,
  researchImagePageReceiptSchema,
  researchImageUploadPreflightSchema,
  type ResearchImagePageReceipt,
  type ResearchImageUploadPreflight,
  type MaterializedResearchImageObservation
} from "./research-image-contract.js";
import {
  resolveCanonicalResearchImageModel,
  ResearchImageModelRegistryError
} from "./research-image-model-registry.js";

export const RESEARCH_IMAGE_OBSERVER_VERSION = "research-image-observer-v1";
export const RESEARCH_IMAGE_PROMPT_VERSION = "research-image-observer-prompt-v1";
export const RESEARCH_IMAGE_OUTBOUND_POLICY_VERSION = "research-image-outbound-confirmation-v1";

export type ResearchImageAttachmentRow = typeof projectAttachments.$inferSelect;
export type ResearchImagePageRow = typeof attachmentPages.$inferSelect;
export type ResearchImageObservationRunRow = typeof observationRuns.$inferSelect;
export type ResearchImageObservationRow = typeof observations.$inferSelect;

export class ResearchImageStoreError extends Error {
  constructor(
    public readonly category: "invalid" | "not_found" | "forbidden" | "conflict" | "stale" | "configuration" | "policy" | "quota",
    message: string
  ) {
    super(message);
    this.name = "ResearchImageStoreError";
  }
}

function clean(value: unknown, max: number): string {
  return String(value ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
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

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
  return Number((result as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

function mysqlErrorCode(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const code = String((current as { code?: unknown }).code ?? "");
    if (code) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return "";
}

function isRetryableMysqlLockError(error: unknown): boolean {
  return ["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"].includes(mysqlErrorCode(error));
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockWriter(tx: Transaction, projectId: number, userId: number): Promise<"owner" | "editor" | null> {
  const [row] = await tx.select({ status: researchProjects.status, role: projectMembers.role })
    .from(researchProjects).innerJoin(projectMembers, and(
      eq(projectMembers.projectId, researchProjects.id), eq(projectMembers.userId, userId)
    )).where(eq(researchProjects.id, projectId)).for("update").limit(1);
  return row?.status === "active" && (row.role === "owner" || row.role === "editor") ? row.role : null;
}

export interface ResearchImageObservationConfig {
  providerAlias: string;
  modelAlias: string;
  modelVersion: string;
  promptVersion: typeof RESEARCH_IMAGE_PROMPT_VERSION;
  schemaContractVersion: typeof RESEARCH_IMAGE_CONTRACT_VERSION;
  observerVersion: typeof RESEARCH_IMAGE_OBSERVER_VERSION;
  outboundPolicyVersion: typeof RESEARCH_IMAGE_OUTBOUND_POLICY_VERSION;
}

export function loadResearchImageObservationConfig(environment: NodeJS.ProcessEnv = process.env): ResearchImageObservationConfig {
  const policy = clean(environment.RESEARCH_IMAGE_OUTBOUND_POLICY || "require_confirmation", 80);
  if (policy !== "require_confirmation") {
    throw new ResearchImageStoreError("configuration", "图片观察模型或外发策略配置不可用");
  }
  let canonical: ReturnType<typeof resolveCanonicalResearchImageModel>;
  try {
    canonical = resolveCanonicalResearchImageModel(environment);
  } catch (error) {
    if (error instanceof ResearchImageModelRegistryError) {
      throw new ResearchImageStoreError("configuration", "图片观察模型或外发策略配置不可用");
    }
    throw error;
  }
  return {
    providerAlias: canonical.providerAlias,
    modelAlias: canonical.modelAlias,
    modelVersion: canonical.modelVersion,
    promptVersion: RESEARCH_IMAGE_PROMPT_VERSION,
    schemaContractVersion: RESEARCH_IMAGE_CONTRACT_VERSION,
    observerVersion: RESEARCH_IMAGE_OBSERVER_VERSION,
    outboundPolicyVersion: RESEARCH_IMAGE_OUTBOUND_POLICY_VERSION
  };
}

const IMAGE_OBJECT_KEY = /^image-sha256\/[0-9a-f]{2}\/[0-9a-f]{64}$/;
const DEFAULT_PROJECT_IMAGE_QUOTA_BYTES = 512 * 1_024 * 1_024;
const DEFAULT_USER_IMAGE_QUOTA_BYTES = 2 * 1_024 * 1_024 * 1_024;

export interface ResearchImageStorageQuota {
  projectBytes: number;
  userBytes: number;
}

function quotaBytes(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < RESEARCH_IMAGE_MAX_BYTES || parsed > 100 * 1_024 * 1_024 * 1_024) {
    throw new ResearchImageStoreError("configuration", `${name} 配置不合法`);
  }
  return parsed;
}

export function loadResearchImageStorageQuota(environment: NodeJS.ProcessEnv = process.env): ResearchImageStorageQuota {
  const projectBytes = quotaBytes(
    environment.RESEARCH_IMAGE_PROJECT_STORAGE_QUOTA_BYTES,
    DEFAULT_PROJECT_IMAGE_QUOTA_BYTES,
    "RESEARCH_IMAGE_PROJECT_STORAGE_QUOTA_BYTES"
  );
  const userBytes = quotaBytes(
    environment.RESEARCH_IMAGE_USER_STORAGE_QUOTA_BYTES,
    DEFAULT_USER_IMAGE_QUOTA_BYTES,
    "RESEARCH_IMAGE_USER_STORAGE_QUOTA_BYTES"
  );
  if (userBytes < projectBytes) {
    throw new ResearchImageStoreError("configuration", "用户图片配额不能小于单项目图片配额");
  }
  return { projectBytes, userBytes };
}

export function researchImageObjectKey(hash: string): string {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new ResearchImageStoreError("invalid", "图片对象摘要无效");
  return `image-sha256/${hash.slice(0, 2)}/${hash}`;
}

export interface PreparedResearchImageObject {
  readonly storageKey: string;
  readonly sha256: string;
  readonly byteSize: number;
  /**
   * Publish is deliberately separate from validation. Callers must first commit the database
   * binding for storageKey, then invoke this atomic content-addressed publication step.
   */
  publish(): Promise<{ created: boolean }>;
}

export class LocalResearchImageObjectStore {
  readonly rootDirectory: string;

  constructor(rootDirectory = process.env.RESEARCH_OBJECT_STORE_DIR || "./data/research-objects") {
    this.rootDirectory = resolve(rootDirectory);
  }

  private path(key: string): string {
    if (!IMAGE_OBJECT_KEY.test(key)) throw new ResearchImageStoreError("invalid", "图片对象键无效");
    const candidate = resolve(this.rootDirectory, ...key.split("/"));
    if (!candidate.startsWith(`${this.rootDirectory}${sep}`)) throw new ResearchImageStoreError("invalid", "图片对象路径越界");
    return candidate;
  }

  private async directory(path: string): Promise<void> {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const metadata = await lstat(path);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new ResearchImageStoreError("invalid", "图片对象目录不安全");
  }

  prepareSanitizedPng(input: { bytes: Buffer; receipt: ResearchImagePageReceipt }): PreparedResearchImageObject {
    const receipt = researchImagePageReceiptSchema.safeParse(input.receipt);
    if (!receipt.success || input.bytes.length < 1 || sha256(input.bytes) !== receipt.data.attachmentSha256
      || !input.bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      throw new ResearchImageStoreError("invalid", "只能持久化经复检的静态 PNG");
    }
    const storageKey = researchImageObjectKey(receipt.data.attachmentSha256);
    const bytes = Buffer.from(input.bytes);
    const expectedHash = receipt.data.attachmentSha256;
    return Object.freeze({
      storageKey,
      sha256: expectedHash,
      byteSize: bytes.length,
      publish: async (): Promise<{ created: boolean }> => {
        const destination = this.path(storageKey);
        await this.directory(this.rootDirectory);
        const temporaryDirectory = resolve(this.rootDirectory, ".image-tmp");
        await this.directory(temporaryDirectory);
        const temporaryPath = resolve(temporaryDirectory, `${randomUUID()}.png`);
        const handle = await open(
          temporaryPath,
          fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
          0o600
        );
        let created = true;
        try {
          try {
            await handle.writeFile(bytes);
            await handle.sync();
          } finally {
            await handle.close();
          }
          await this.directory(resolve(this.rootDirectory, "image-sha256"));
          await this.directory(resolve(destination, ".."));
          try {
            // hard-link publication is atomic: readers can never observe a partially written PNG.
            await link(temporaryPath, destination);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            created = false;
            const existing = await this.read(storageKey);
            if (existing.length !== bytes.length || sha256(existing) !== expectedHash) {
              throw new ResearchImageStoreError("invalid", "同摘要图片对象与既有内容不一致");
            }
          }
          // When link succeeds, destination is the already-fsynced inode whose bytes and digest
          // were validated before prepare returned. No fallible DB action follows publication.
          return { created };
        } finally {
          await unlink(temporaryPath).catch(() => undefined);
        }
      }
    });
  }

  /** Compatibility helper for isolated store tests; request handlers must use prepare→DB→publish. */
  async putSanitizedPng(input: { bytes: Buffer; receipt: ResearchImagePageReceipt }): Promise<{
    storageKey: string; sha256: string; byteSize: number; created: boolean;
  }> {
    const prepared = this.prepareSanitizedPng(input);
    const published = await prepared.publish();
    return { storageKey: prepared.storageKey, sha256: prepared.sha256, byteSize: prepared.byteSize, ...published };
  }

  async read(storageKey: string): Promise<Buffer> {
    const handle = await open(this.path(storageKey), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile()) throw new ResearchImageStoreError("not_found", "图片对象不存在");
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }
}

export async function createOrReuseResearchImageAttachment(input: {
  projectId: number;
  publicId: string;
  requestKey: string;
  title: string;
  originalFilename: string;
  license: string;
  createdBy: number;
  source: ResearchImageUploadPreflight;
  receipt: ResearchImagePageReceipt;
  stored: { storageKey: string; sha256: string; byteSize: number };
  quota?: ResearchImageStorageQuota;
}): Promise<{ attachment: ResearchImageAttachmentRow; page: ResearchImagePageRow; idempotent: boolean; reused: boolean }> {
  const source = researchImageUploadPreflightSchema.safeParse(input.source);
  const receipt = researchImagePageReceiptSchema.safeParse(input.receipt);
  const publicId = clean(input.publicId, 36);
  const requestKey = clean(input.requestKey, 64);
  const title = clean(input.title, 255);
  const originalFilename = clean(input.originalFilename, 255);
  const license = clean(input.license, 120);
  if (!source.success || !receipt.success || !/^[0-9a-f-]{36}$/.test(publicId)
    || !/^[A-Za-z0-9._:-]{8,64}$/.test(requestKey) || !title || !originalFilename || !license
    || receipt.data.attachmentRef !== publicId || receipt.data.sourceSha256 !== source.data.sourceSha256
    || input.stored.sha256 !== receipt.data.attachmentSha256 || input.stored.byteSize <= 0
    || input.stored.storageKey !== researchImageObjectKey(input.stored.sha256)) {
    throw new ResearchImageStoreError("invalid", "图片附件注册参数不合法");
  }
  const inputHash = sha256(stableJson({
    schemaVersion: 1, projectId: input.projectId, source: source.data,
    attachmentSha256: receipt.data.attachmentSha256, license
  }));
  const quota = input.quota ?? loadResearchImageStorageQuota();
  if (!Number.isSafeInteger(quota.projectBytes) || !Number.isSafeInteger(quota.userBytes)
    || quota.projectBytes < RESEARCH_IMAGE_MAX_BYTES || quota.userBytes < quota.projectBytes) {
    throw new ResearchImageStoreError("configuration", "图片存储配额配置不合法");
  }
  const register = () => db.transaction(async (tx) => {
    const role = await lockWriter(tx, input.projectId, input.createdBy);
    if (!role) throw new ResearchImageStoreError("not_found", "科研项目不存在");
    const [replay] = await tx.select().from(projectAttachments).where(and(
      eq(projectAttachments.createdBy, input.createdBy), eq(projectAttachments.requestKey, requestKey)
    )).for("update").limit(1);
    if (replay) {
      if (replay.projectId !== input.projectId || replay.inputHash !== inputHash) {
        throw new ResearchImageStoreError("conflict", "图片上传请求号已绑定其他输入");
      }
      const [page] = await tx.select().from(attachmentPages).where(and(
        eq(attachmentPages.projectId, replay.projectId), eq(attachmentPages.attachmentId, replay.id), eq(attachmentPages.pageIndex, 0)
      )).limit(1);
      if (!page || replay.status !== "ready" || page.status !== "ready") throw new ResearchImageStoreError("stale", "图片附件尚未就绪");
      return { attachment: replay, page, idempotent: true, reused: true };
    }
    const [existing] = await tx.select().from(projectAttachments).where(and(
      eq(projectAttachments.projectId, input.projectId), eq(projectAttachments.sourceSha256, source.data.sourceSha256)
    )).for("update").limit(1);
    if (existing) {
      const [page] = await tx.select().from(attachmentPages).where(and(
        eq(attachmentPages.projectId, existing.projectId), eq(attachmentPages.attachmentId, existing.id), eq(attachmentPages.pageIndex, 0)
      )).limit(1);
      if (!page || existing.status !== "ready" || page.status !== "ready") throw new ResearchImageStoreError("stale", "图片附件尚未就绪");
      return { attachment: existing, page, idempotent: false, reused: true };
    }
    // The project row is already locked by lockWriter. Locking the creator row additionally
    // serializes the same user's concurrent uploads across different projects, so neither quota
    // can be oversubscribed by racing transactions.
    const [quotaOwner] = await tx.select({ id: users.id }).from(users)
      .where(eq(users.id, input.createdBy)).for("update").limit(1);
    if (!quotaOwner) throw new ResearchImageStoreError("not_found", "科研项目不存在");
    const [projectUsage] = await tx.select({ bytes: sql<number>`coalesce(sum(${attachmentPages.byteSize}), 0)` })
      .from(attachmentPages).where(eq(attachmentPages.projectId, input.projectId));
    const [userUsage] = await tx.select({ bytes: sql<number>`coalesce(sum(${attachmentPages.byteSize}), 0)` })
      .from(attachmentPages).innerJoin(projectAttachments, and(
        eq(projectAttachments.projectId, attachmentPages.projectId),
        eq(projectAttachments.id, attachmentPages.attachmentId)
      )).where(eq(projectAttachments.createdBy, input.createdBy));
    const projectBytes = Number(projectUsage?.bytes ?? 0);
    const userBytes = Number(userUsage?.bytes ?? 0);
    if (!Number.isSafeInteger(projectBytes) || !Number.isSafeInteger(userBytes)
      || projectBytes < 0 || userBytes < 0) {
      throw new ResearchImageStoreError("configuration", "图片存储用量无法安全计算");
    }
    if (projectBytes + input.stored.byteSize > quota.projectBytes
      || userBytes + input.stored.byteSize > quota.userBytes) {
      throw new ResearchImageStoreError("quota", "项目或用户图片存储额度已用尽");
    }
    const [created] = await tx.insert(projectAttachments).values({
      publicId, projectId: input.projectId, title, originalFilename,
      sourceSha256: source.data.sourceSha256, sourceByteSize: source.data.byteSize,
      sourceMimeType: source.data.mimeType, sourceFormat: source.data.detectedFormat,
      encodedWidth: source.data.encodedWidth, encodedHeight: source.data.encodedHeight,
      displayWidth: source.data.displayWidth, displayHeight: source.data.displayHeight,
      pixelCount: source.data.pixelCount, exifOrientation: source.data.exifOrientation,
      metadataKinds: source.data.metadataKinds, status: "ready", requestKey, inputHash,
      license, sanitizerPolicyVersion: source.data.sanitization.policyVersion, createdBy: input.createdBy
    });
    const attachmentId = Number(created.insertId);
    const pagePublicId = randomUUID();
    const [pageCreated] = await tx.insert(attachmentPages).values({
      publicId: pagePublicId, projectId: input.projectId, attachmentId, pageIndex: receipt.data.pageIndex,
      attachmentSha256: receipt.data.attachmentSha256, sourceSha256: receipt.data.sourceSha256,
      byteSize: input.stored.byteSize, mediaType: "image/png", storageProvider: "local",
      storageBucket: "research-images", storageKey: input.stored.storageKey,
      width: receipt.data.width, height: receipt.data.height, pixelCount: receipt.data.pixelCount,
      orientationNormalized: true, metadataStripped: true, staticImage: true,
      sanitizerVersion: receipt.data.sanitizerVersion, decoderVersion: receipt.data.decoderVersion
    });
    const [[attachment], [page]] = await Promise.all([
      tx.select().from(projectAttachments).where(eq(projectAttachments.id, attachmentId)).limit(1),
      tx.select().from(attachmentPages).where(eq(attachmentPages.id, Number(pageCreated.insertId))).limit(1)
    ]);
    if (!attachment || !page) throw new Error("RESEARCH_IMAGE_ATTACHMENT_CREATE_FAILED");
    await tx.insert(auditLogs).values({
      actorId: input.createdBy, actorRole: `project_${role}`,
      action: "research_image.upload", targetType: "project_attachment", targetId: publicId,
      afterValue: { sourceFingerprint: source.data.sourceSha256.slice(0, 16), pageCount: 1, mediaType: "image/png" },
      outcome: "success"
    });
    return { attachment, page, idempotent: false, reused: false };
  });
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await register();
    } catch (error) {
      lastError = error;
      if (!isRetryableMysqlLockError(error) || attempt === 2) throw error;
    }
  }
  throw lastError;
}

/**
 * Compensates a newly committed binding when the subsequent atomic filesystem publication fails.
 * It never touches object bytes: content-addressed bytes may already be referenced by another
 * project. Exact row identities and an empty observation set are required before removing only
 * this request's database/audit effects.
 */
export async function rollbackNewResearchImageAttachmentBinding(input: {
  projectId: number;
  attachmentId: number;
  pageId: number;
  publicId: string;
  inputHash: string;
  createdBy: number;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [lineage] = await tx.select({ attachment: projectAttachments, page: attachmentPages })
      .from(projectAttachments).innerJoin(attachmentPages, and(
        eq(attachmentPages.projectId, projectAttachments.projectId),
        eq(attachmentPages.attachmentId, projectAttachments.id)
      )).where(and(
        eq(projectAttachments.projectId, input.projectId),
        eq(projectAttachments.id, input.attachmentId),
        eq(projectAttachments.publicId, input.publicId),
        eq(projectAttachments.inputHash, input.inputHash),
        eq(projectAttachments.createdBy, input.createdBy),
        eq(attachmentPages.id, input.pageId)
      )).for("update").limit(1);
    if (!lineage) return false;
    const [run] = await tx.select({ id: observationRuns.id }).from(observationRuns)
      .where(and(
        eq(observationRuns.projectId, input.projectId),
        eq(observationRuns.attachmentId, input.attachmentId)
      )).for("update").limit(1);
    if (run) return false;
    await tx.delete(attachmentPages).where(and(
      eq(attachmentPages.id, input.pageId),
      eq(attachmentPages.projectId, input.projectId),
      eq(attachmentPages.attachmentId, input.attachmentId)
    ));
    await tx.delete(projectAttachments).where(and(
      eq(projectAttachments.id, input.attachmentId),
      eq(projectAttachments.projectId, input.projectId),
      eq(projectAttachments.inputHash, input.inputHash)
    ));
    await tx.delete(auditLogs).where(and(
      eq(auditLogs.actorId, input.createdBy),
      eq(auditLogs.action, "research_image.upload"),
      eq(auditLogs.targetType, "project_attachment"),
      eq(auditLogs.targetId, input.publicId)
    ));
    return true;
  });
}

export async function listResearchImageAttachments(input: { projectId: number; limit?: number }) {
  return db.select().from(projectAttachments).where(and(
    eq(projectAttachments.projectId, input.projectId), eq(projectAttachments.status, "ready")
  )).orderBy(desc(projectAttachments.createdAt)).limit(Math.max(1, Math.min(100, input.limit ?? 30)));
}

export async function findResearchImageAttachmentByPublicId(projectId: number, publicId: string) {
  const [attachment] = await db.select().from(projectAttachments).where(and(
    eq(projectAttachments.projectId, projectId), eq(projectAttachments.publicId, clean(publicId, 36))
  )).limit(1);
  if (!attachment) return null;
  const [page] = await db.select().from(attachmentPages).where(and(
    eq(attachmentPages.projectId, projectId), eq(attachmentPages.attachmentId, attachment.id), eq(attachmentPages.pageIndex, 0)
  )).limit(1);
  return page ? { attachment, page } : null;
}

export async function findResearchImagePageByPublicId(projectId: number, publicId: string) {
  const [row] = await db.select({ attachment: projectAttachments, page: attachmentPages })
    .from(attachmentPages).innerJoin(projectAttachments, and(
      eq(projectAttachments.projectId, attachmentPages.projectId),
      eq(projectAttachments.id, attachmentPages.attachmentId)
    )).where(and(
      eq(attachmentPages.projectId, projectId), eq(attachmentPages.publicId, clean(publicId, 36))
    )).limit(1);
  return row ?? null;
}

export async function listResearchImageObservationRuns(input: { projectId: number; attachmentId: number; limit?: number }) {
  return db.select().from(observationRuns).where(and(
    eq(observationRuns.projectId, input.projectId), eq(observationRuns.attachmentId, input.attachmentId)
  )).orderBy(desc(observationRuns.createdAt)).limit(Math.max(1, Math.min(100, input.limit ?? 30)));
}

export async function listReadyResearchImageObservations(input: { projectId: number; attachmentId: number; pageId: number; runId: number }) {
  return db.select().from(observations).where(and(
    eq(observations.projectId, input.projectId), eq(observations.attachmentId, input.attachmentId),
    eq(observations.pageId, input.pageId), eq(observations.runId, input.runId), eq(observations.status, "ready")
  )).orderBy(asc(observations.ordinal)).limit(500);
}

export async function findResearchImageObservationRunByPublicId(projectId: number, publicId: string) {
  const [row] = await db.select().from(observationRuns).where(and(
    eq(observationRuns.projectId, projectId), eq(observationRuns.publicId, clean(publicId, 36))
  )).limit(1);
  return row ?? null;
}

export async function createOrReuseResearchImageObservationRun(input: {
  projectId: number;
  attachmentPublicId: string;
  pagePublicId: string;
  capability: "ocr" | "vlm" | "document_vision";
  requestKey: string;
  createdBy: number;
  confirmed: true;
  environment?: NodeJS.ProcessEnv;
}): Promise<{ run: ResearchImageObservationRunRow; idempotent: boolean; reused: boolean }> {
  if (input.confirmed !== true) throw new ResearchImageStoreError("policy", "必须明确确认图片将由外部模型处理");
  const config = loadResearchImageObservationConfig(input.environment);
  const requestKey = clean(input.requestKey, 64);
  if (!/^[A-Za-z0-9._:-]{8,64}$/.test(requestKey)) throw new ResearchImageStoreError("invalid", "图片观察请求号不合法");
  return db.transaction(async (tx) => {
    const role = await lockWriter(tx, input.projectId, input.createdBy);
    if (!role) throw new ResearchImageStoreError("not_found", "图片附件不存在");
    const [lineage] = await tx.select({ attachment: projectAttachments, page: attachmentPages })
      .from(projectAttachments).innerJoin(attachmentPages, and(
        eq(attachmentPages.projectId, projectAttachments.projectId), eq(attachmentPages.attachmentId, projectAttachments.id)
      )).where(and(
        eq(projectAttachments.projectId, input.projectId),
        eq(projectAttachments.publicId, clean(input.attachmentPublicId, 36)),
        eq(attachmentPages.publicId, clean(input.pagePublicId, 36))
      )).for("update").limit(1);
    if (!lineage || lineage.attachment.status !== "ready" || lineage.page.status !== "ready") {
      throw new ResearchImageStoreError("not_found", "图片附件不存在");
    }
    const inputHash = sha256(stableJson({
      schemaVersion: 1, projectId: input.projectId, attachmentId: lineage.attachment.id,
      pageId: lineage.page.id, attachmentSha256: lineage.page.attachmentSha256,
      capability: input.capability, config
    }));
    const [replay] = await tx.select().from(observationRuns).where(and(
      eq(observationRuns.createdBy, input.createdBy), eq(observationRuns.requestKey, requestKey)
    )).limit(1);
    if (replay) {
      if (replay.inputHash !== inputHash || replay.projectId !== input.projectId) {
        throw new ResearchImageStoreError("conflict", "图片观察请求号已绑定其他输入");
      }
      return { run: replay, idempotent: true, reused: true };
    }
    const [reusable] = await tx.select().from(observationRuns).where(and(
      eq(observationRuns.projectId, input.projectId), eq(observationRuns.pageId, lineage.page.id),
      eq(observationRuns.inputHash, inputHash)
    )).orderBy(desc(observationRuns.createdAt)).limit(1);
    if (reusable) return { run: reusable, idempotent: false, reused: true };
    const publicId = randomUUID();
    const confirmedAt = new Date();
    const [created] = await tx.insert(observationRuns).values({
      publicId, projectId: input.projectId, attachmentId: lineage.attachment.id, pageId: lineage.page.id,
      capability: input.capability, requestKey, inputHash,
      modelAlias: config.modelAlias, modelVersion: config.modelVersion,
      promptVersion: config.promptVersion, schemaContractVersion: config.schemaContractVersion,
      observerVersion: config.observerVersion, outboundPolicyVersion: config.outboundPolicyVersion,
      confirmedBy: input.createdBy, confirmedAt, createdBy: input.createdBy
    });
    const [run] = await tx.select().from(observationRuns).where(eq(observationRuns.id, Number(created.insertId))).limit(1);
    if (!run) throw new Error("RESEARCH_IMAGE_OBSERVATION_CREATE_FAILED");
    await tx.insert(auditLogs).values({
      actorId: input.createdBy, actorRole: `project_${role}`,
      action: "research_image.disclose_create", targetType: "observation_run", targetId: publicId,
      afterValue: {
        providerAlias: config.providerAlias, modelAlias: config.modelAlias, policy: config.outboundPolicyVersion,
        inputFingerprint: inputHash.slice(0, 16), sourceCount: 1
      }, outcome: "success"
    });
    return { run, idempotent: false, reused: false };
  });
}

export async function cancelResearchImageObservationRun(input: {
  projectId: number; runId: number; expectedVersion: number; requestedBy: number;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!await lockWriter(tx, input.projectId, input.requestedBy)) return false;
    const [run] = await tx.select().from(observationRuns).where(and(
      eq(observationRuns.projectId, input.projectId), eq(observationRuns.id, input.runId)
    )).for("update").limit(1);
    if (!run || run.version !== input.expectedVersion || !["queued", "running"].includes(run.status)) return false;
    const result = await tx.update(observationRuns).set({
      status: "cancelled", leaseOwner: null, leaseExpiresAt: null, completedAt: new Date(),
      errorCategory: "cancelled_by_user", version: sql`${observationRuns.version} + 1`
    }).where(and(eq(observationRuns.id, run.id), eq(observationRuns.version, input.expectedVersion)));
    return affectedRows(result) === 1;
  });
}

export async function retryResearchImageObservationRun(input: {
  projectId: number; runId: number; expectedVersion: number; requestedBy: number; confirmed: true;
  environment?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  if (input.confirmed !== true) throw new ResearchImageStoreError("policy", "重试前必须再次确认图片将由外部模型处理");
  const config = loadResearchImageObservationConfig(input.environment);
  return db.transaction(async (tx) => {
    const role = await lockWriter(tx, input.projectId, input.requestedBy);
    if (!role) return false;
    const [run] = await tx.select({ run: observationRuns, attachmentStatus: projectAttachments.status, pageStatus: attachmentPages.status })
      .from(observationRuns).innerJoin(projectAttachments, and(
        eq(projectAttachments.projectId, observationRuns.projectId), eq(projectAttachments.id, observationRuns.attachmentId)
      )).innerJoin(attachmentPages, and(
        eq(attachmentPages.projectId, observationRuns.projectId), eq(attachmentPages.attachmentId, observationRuns.attachmentId),
        eq(attachmentPages.id, observationRuns.pageId)
      )).where(and(eq(observationRuns.projectId, input.projectId), eq(observationRuns.id, input.runId)))
      .for("update").limit(1);
    if (!run || run.run.status !== "failed" || run.run.version !== input.expectedVersion
      || run.attachmentStatus !== "ready" || run.pageStatus !== "ready"
      || run.run.modelAlias !== config.modelAlias || run.run.modelVersion !== config.modelVersion) return false;
    const confirmedAt = new Date();
    const result = await tx.update(observationRuns).set({
      status: "queued", phase: "prepare", attempt: 0, nextAttemptAt: confirmedAt,
      leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null, errorCategory: null,
      completedAt: null, confirmedBy: input.requestedBy, confirmedAt,
      outboundPolicyVersion: config.outboundPolicyVersion,
      version: sql`${observationRuns.version} + 1`
    }).where(and(eq(observationRuns.id, run.run.id), eq(observationRuns.version, input.expectedVersion)));
    if (affectedRows(result) !== 1) return false;
    await tx.insert(auditLogs).values({
      actorId: input.requestedBy, actorRole: `project_${role}`,
      action: "research_image.disclose_retry", targetType: "observation_run", targetId: run.run.publicId,
      afterValue: {
        providerAlias: config.providerAlias, modelAlias: config.modelAlias, policy: config.outboundPolicyVersion,
        inputFingerprint: run.run.inputHash.slice(0, 16), sourceCount: 1
      }, outcome: "success"
    });
    return true;
  });
}

export async function revokeResearchImageAttachment(input: {
  projectId: number;
  attachmentPublicId: string;
  expectedVersion: number;
  requestedBy: number;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const role = await lockWriter(tx, input.projectId, input.requestedBy);
    if (!role) throw new ResearchImageStoreError("not_found", "图片附件不存在");
    const [lineage] = await tx.select({ attachment: projectAttachments, page: attachmentPages })
      .from(projectAttachments).innerJoin(attachmentPages, and(
        eq(attachmentPages.projectId, projectAttachments.projectId),
        eq(attachmentPages.attachmentId, projectAttachments.id),
        eq(attachmentPages.pageIndex, 0)
      )).where(and(
        eq(projectAttachments.projectId, input.projectId),
        eq(projectAttachments.publicId, clean(input.attachmentPublicId, 36))
      )).for("update").limit(1);
    if (!lineage || lineage.attachment.status !== "ready" || lineage.page.status !== "ready") {
      throw new ResearchImageStoreError("not_found", "图片附件不存在");
    }
    if (lineage.attachment.version !== input.expectedVersion) return false;
    const now = new Date();
    // 先遮蔽所有派生正文，再撤销页与附件。整段在同一事务中，浏览器不会观察到半撤权状态。
    await tx.update(observations).set({
      status: "invalidated", content: null, invalidatedAt: now, invalidationReason: "attachment_revoked"
    }).where(and(
      eq(observations.projectId, input.projectId), eq(observations.attachmentId, lineage.attachment.id),
      eq(observations.status, "ready")
    ));
    await tx.update(observationRuns).set({
      status: "cancelled", leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now,
      nextAttemptAt: null, errorCategory: "attachment_revoked", completedAt: now,
      version: sql`${observationRuns.version} + 1`
    }).where(and(
      eq(observationRuns.projectId, input.projectId), eq(observationRuns.attachmentId, lineage.attachment.id),
      or(eq(observationRuns.status, "queued"), eq(observationRuns.status, "running"))
    ));
    await tx.update(attachmentPages).set({ status: "revoked", revokedAt: now }).where(and(
      eq(attachmentPages.id, lineage.page.id), eq(attachmentPages.status, "ready")
    ));
    const result = await tx.update(projectAttachments).set({
      status: "revoked", revokedAt: now, version: sql`${projectAttachments.version} + 1`
    }).where(and(
      eq(projectAttachments.id, lineage.attachment.id),
      eq(projectAttachments.version, input.expectedVersion), eq(projectAttachments.status, "ready")
    ));
    if (affectedRows(result) !== 1) throw new Error("RESEARCH_IMAGE_REVOKE_CAS_FAILED");
    await tx.insert(auditLogs).values({
      actorId: input.requestedBy, actorRole: `project_${role}`,
      action: "research_image.revoke", targetType: "project_attachment", targetId: lineage.attachment.publicId,
      afterValue: { pageCount: 1, derivedContentDisposition: "invalidated" }, outcome: "success"
    });
    return true;
  });
}

function validLeaseOwner(owner: string): string {
  const value = clean(owner, 191);
  if (!/^[A-Za-z0-9._:-]{1,191}$/.test(value)) throw new ResearchImageStoreError("invalid", "图片观察租约持有人无效");
  return value;
}

async function lockRunnableObservationLineage(tx: Transaction, jobId: number) {
  const [row] = await tx.select({
    run: observationRuns,
    projectStatus: researchProjects.status,
    approverRole: projectMembers.role,
    attachment: projectAttachments,
    page: attachmentPages
  }).from(observationRuns)
    .innerJoin(researchProjects, eq(researchProjects.id, observationRuns.projectId))
    .innerJoin(projectMembers, and(
      eq(projectMembers.projectId, observationRuns.projectId),
      eq(projectMembers.userId, observationRuns.confirmedBy)
    ))
    .innerJoin(projectAttachments, and(
      eq(projectAttachments.projectId, observationRuns.projectId),
      eq(projectAttachments.id, observationRuns.attachmentId)
    ))
    .innerJoin(attachmentPages, and(
      eq(attachmentPages.projectId, observationRuns.projectId),
      eq(attachmentPages.attachmentId, observationRuns.attachmentId),
      eq(attachmentPages.id, observationRuns.pageId)
    ))
    .where(eq(observationRuns.id, jobId)).for("update").limit(1);
  if (!row || row.projectStatus !== "active" || !["owner", "editor"].includes(row.approverRole)
    || row.attachment.status !== "ready" || row.page.status !== "ready"
    || row.attachment.revokedAt || row.page.revokedAt
    || row.attachment.sourceSha256 !== row.page.sourceSha256
    || row.page.storageKey !== researchImageObjectKey(row.page.attachmentSha256)) return null;
  const config = loadResearchImageObservationConfig();
  if (row.run.modelAlias !== config.modelAlias || row.run.modelVersion !== config.modelVersion
    || row.run.promptVersion !== config.promptVersion
    || row.run.schemaContractVersion !== config.schemaContractVersion
    || row.run.observerVersion !== config.observerVersion
    || row.run.outboundPolicyVersion !== config.outboundPolicyVersion) return null;
  return row;
}

export async function claimNextResearchImageObservationRun(
  owner: string,
  leaseMs = 60_000,
  now = new Date()
): Promise<ResearchImageObservationRunRow | null> {
  const leaseOwner = validLeaseOwner(owner);
  const candidates = await db.select({ id: observationRuns.id }).from(observationRuns).where(and(
    lt(observationRuns.attempt, observationRuns.maxAttempts),
    or(
      and(eq(observationRuns.status, "queued"), or(isNull(observationRuns.nextAttemptAt), lte(observationRuns.nextAttemptAt, now))),
      and(eq(observationRuns.status, "running"), or(isNull(observationRuns.leaseExpiresAt), lt(observationRuns.leaseExpiresAt, now)))
    )
  )).orderBy(asc(observationRuns.createdAt)).limit(20);
  for (const candidate of candidates) {
    const claimed = await db.transaction(async (tx) => {
      const lineage = await lockRunnableObservationLineage(tx, candidate.id);
      if (!lineage) {
        const [stale] = await tx.select().from(observationRuns).where(eq(observationRuns.id, candidate.id)).for("update").limit(1);
        if (stale && ["queued", "running"].includes(stale.status)) {
          await tx.update(observationRuns).set({
            status: "failed", phase: "prepare", leaseOwner: null, leaseExpiresAt: null,
            heartbeatAt: now, nextAttemptAt: null, errorCategory: "authorization_or_lineage_revoked",
            completedAt: now, version: sql`${observationRuns.version} + 1`
          }).where(and(eq(observationRuns.id, stale.id), eq(observationRuns.version, stale.version)));
        }
        return null;
      }
      if (lineage.run.attempt >= lineage.run.maxAttempts
        || !(lineage.run.status === "queued" || (lineage.run.status === "running"
          && (!lineage.run.leaseExpiresAt || lineage.run.leaseExpiresAt < now)))) return null;
      const result = await tx.update(observationRuns).set({
        status: "running", phase: "observe", attempt: lineage.run.attempt + 1,
        leaseOwner, leaseExpiresAt: new Date(now.getTime() + leaseMs), heartbeatAt: now,
        startedAt: lineage.run.startedAt ?? now, nextAttemptAt: null,
        version: sql`${observationRuns.version} + 1`
      }).where(and(eq(observationRuns.id, lineage.run.id), eq(observationRuns.version, lineage.run.version)));
      if (affectedRows(result) !== 1) return null;
      const [job] = await tx.select().from(observationRuns).where(eq(observationRuns.id, lineage.run.id)).limit(1);
      return job ?? null;
    });
    if (claimed) return claimed;
  }
  return null;
}

export async function renewResearchImageObservationLease(jobId: number, owner: string, leaseMs = 60_000): Promise<boolean> {
  const leaseOwner = validLeaseOwner(owner);
  return db.transaction(async (tx) => {
    const lineage = await lockRunnableObservationLineage(tx, jobId);
    if (!lineage || lineage.run.status !== "running" || lineage.run.leaseOwner !== leaseOwner) return false;
    const now = new Date();
    const result = await tx.update(observationRuns).set({
      heartbeatAt: now, leaseExpiresAt: new Date(now.getTime() + leaseMs)
    }).where(and(
      eq(observationRuns.id, jobId), eq(observationRuns.status, "running"), eq(observationRuns.leaseOwner, leaseOwner)
    ));
    return affectedRows(result) === 1;
  });
}

export async function loadResearchImageObservationPayload(
  jobId: number,
  owner: string,
  objectStore = new LocalResearchImageObjectStore()
) {
  const leaseOwner = validLeaseOwner(owner);
  const lineage = await db.transaction(async (tx) => {
    const row = await lockRunnableObservationLineage(tx, jobId);
    if (!row || row.run.status !== "running" || row.run.leaseOwner !== leaseOwner) {
      throw new ResearchImageStoreError("stale", "图片观察租约或授权已经失效");
    }
    return row;
  });
  const sanitizedBytes = await objectStore.read(lineage.page.storageKey);
  if (sha256(sanitizedBytes) !== lineage.page.attachmentSha256 || sanitizedBytes.length !== lineage.page.byteSize) {
    throw new ResearchImageStoreError("stale", "图片清洗对象与数据库回执不一致");
  }
  const page: ResearchImagePageReceipt = researchImagePageReceiptSchema.parse({
    attachmentRef: lineage.attachment.publicId,
    attachmentSha256: lineage.page.attachmentSha256,
    sourceSha256: lineage.page.sourceSha256,
    pageIndex: lineage.page.pageIndex,
    width: lineage.page.width,
    height: lineage.page.height,
    pixelCount: lineage.page.pixelCount,
    orientationNormalized: lineage.page.orientationNormalized,
    metadataStripped: lineage.page.metadataStripped,
    staticImage: lineage.page.staticImage,
    sanitizerVersion: lineage.page.sanitizerVersion,
    decoderVersion: lineage.page.decoderVersion
  });
  return { job: lineage.run, page, sanitizedBytes };
}

function validateMaterializedObservation(
  item: MaterializedResearchImageObservation,
  page: ResearchImagePageRow,
  attachmentPublicId: string,
  run: ResearchImageObservationRunRow
) {
  const bbox = item.anchor.bbox;
  const validKind = ["ocr_text", "caption", "figure", "table", "diagram", "equation", "other"].includes(item.kind);
  const validBbox = [bbox.x, bbox.y, bbox.width, bbox.height].every(Number.isSafeInteger)
    && bbox.x >= 0 && bbox.y >= 0 && bbox.width > 0 && bbox.height > 0
    && bbox.x + bbox.width <= page.width && bbox.y + bbox.height <= page.height;
  const expectedRegionHash = sha256(stableJson({
    contractVersion: RESEARCH_IMAGE_CONTRACT_VERSION,
    attachmentRef: item.anchor.attachmentRef,
    attachmentSha256: item.anchor.attachmentSha256,
    pageIndex: item.anchor.pageIndex,
    bbox: item.anchor.bbox,
    coordinateSpace: item.anchor.coordinateSpace,
    pageWidth: item.anchor.pageWidth,
    pageHeight: item.anchor.pageHeight
  }));
  if (item.anchor.attachmentRef !== attachmentPublicId || item.anchor.attachmentSha256 !== page.attachmentSha256
    || item.anchor.pageIndex !== page.pageIndex || item.anchor.pageWidth !== page.width || item.anchor.pageHeight !== page.height
    || item.provenance.modelAlias !== run.modelAlias || item.provenance.modelVersion !== run.modelVersion
    || item.provenance.promptVersion !== run.promptVersion || item.provenance.observerVersion !== run.observerVersion
    || sha256(item.content) !== item.contentHash || !/^[a-f0-9]{64}$/.test(item.observationHash)
    || item.anchor.coordinateSpace !== "orientation_normalized_pixel" || item.anchor.regionHash !== expectedRegionHash
    || item.contractVersion !== RESEARCH_IMAGE_CONTRACT_VERSION || item.trust !== "untrusted_model_observation"
    || !validKind || !validBbox || item.content.length < 1 || item.content.length > 20_000
    || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1
    || !Number.isFinite(item.review.threshold) || item.review.threshold < 0 || item.review.threshold > 1
    || (item.review.required ? item.review.state !== "pending" : item.review.state !== "not_required")) {
    throw new ResearchImageStoreError("invalid", "图片观察结果未通过血缘与摘要校验");
  }
  const { observationHash: _ignored, ...withoutHash } = item;
  if (sha256(stableJson(withoutHash)) !== item.observationHash) {
    throw new ResearchImageStoreError("invalid", "图片观察结果摘要不匹配");
  }
}

export async function completeResearchImageObservationRun(input: {
  jobId: number;
  owner: string;
  expectedVersion: number;
  observations: MaterializedResearchImageObservation[];
}): Promise<boolean> {
  const leaseOwner = validLeaseOwner(input.owner);
  if (input.observations.length < 1 || input.observations.length > 500) {
    throw new ResearchImageStoreError("invalid", "图片观察结果数量不合法");
  }
  return db.transaction(async (tx) => {
    const lineage = await lockRunnableObservationLineage(tx, input.jobId);
    if (!lineage || lineage.run.status !== "running" || lineage.run.leaseOwner !== leaseOwner
      || lineage.run.version !== input.expectedVersion) return false;
    input.observations.forEach((item) => validateMaterializedObservation(item, lineage.page, lineage.attachment.publicId, lineage.run));
    await tx.insert(observations).values(input.observations.map((item, ordinal) => ({
      publicId: randomUUID(), projectId: lineage.run.projectId, attachmentId: lineage.run.attachmentId,
      pageId: lineage.run.pageId, runId: lineage.run.id, ordinal,
      kind: item.kind, content: item.content, contentHash: item.contentHash,
      confidencePpm: Math.round(item.confidence * 1_000_000),
      bboxX: item.anchor.bbox.x, bboxY: item.anchor.bbox.y,
      bboxWidth: item.anchor.bbox.width, bboxHeight: item.anchor.bbox.height,
      pageWidth: item.anchor.pageWidth, pageHeight: item.anchor.pageHeight,
      regionHash: item.anchor.regionHash, observationHash: item.observationHash,
      trust: item.trust, reviewRequired: item.review.required, reviewState: item.review.state
    })));
    const now = new Date();
    const result = await tx.update(observationRuns).set({
      status: "completed", phase: "finalize", completedAt: now, heartbeatAt: now,
      leaseOwner: null, leaseExpiresAt: null, errorCategory: null,
      version: sql`${observationRuns.version} + 1`
    }).where(and(
      eq(observationRuns.id, lineage.run.id), eq(observationRuns.version, input.expectedVersion),
      eq(observationRuns.status, "running"), eq(observationRuns.leaseOwner, leaseOwner)
    ));
    if (affectedRows(result) !== 1) throw new Error("RESEARCH_IMAGE_COMPLETE_CAS_FAILED");
    return true;
  });
}

export async function failResearchImageObservationRun(input: {
  jobId: number;
  owner: string;
  errorCategory: string;
  retryable: boolean;
  now?: Date;
}): Promise<"retry_scheduled" | "failed" | "lease_lost"> {
  const leaseOwner = validLeaseOwner(input.owner);
  const category = clean(input.errorCategory, 48);
  if (!/^[a-z0-9._:-]{1,48}$/i.test(category)) throw new ResearchImageStoreError("invalid", "图片观察错误类别无效");
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(observationRuns).where(eq(observationRuns.id, input.jobId)).for("update").limit(1);
    if (!job || job.status !== "running" || job.leaseOwner !== leaseOwner) return "lease_lost";
    const now = input.now ?? new Date();
    const retry = input.retryable && job.attempt < job.maxAttempts;
    await tx.update(observationRuns).set({
      status: retry ? "queued" : "failed", phase: "prepare",
      leaseOwner: null, leaseExpiresAt: null, heartbeatAt: now,
      nextAttemptAt: retry ? new Date(now.getTime() + Math.min(60_000, 1_000 * 2 ** Math.max(0, job.attempt - 1))) : null,
      errorCategory: category, completedAt: retry ? null : now,
      version: sql`${observationRuns.version} + 1`
    }).where(and(eq(observationRuns.id, job.id), eq(observationRuns.version, job.version)));
    return retry ? "retry_scheduled" : "failed";
  });
}
