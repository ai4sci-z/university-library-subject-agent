import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { db, pool } from "../db/client.js";
import { auditLogs, researchIndexJobs, researchSourceChunks } from "../db/schema.js";
import { buildAuditRecord } from "./audit.js";
import { embedAndPersistResearchChunks, resolveResearchEmbeddingConfig,
  type ResearchEmbeddingConfig, type ResearchEmbeddingDependencies } from "./research-embedding.js";
import { assertResearchIndexLease, claimResearchIndex, finishResearchIndex, indexConfigHash,
  IndexControlError, indexLeaseCondition, INDEX_LEASE_MS } from "./research-index-store.js";

export async function runOneResearchIndex(options: {
  owner?: string; runId?: number; config?: ResearchEmbeddingConfig | null;
  dependencies?: ResearchEmbeddingDependencies; heartbeat?: () => Promise<void>;
} = {}) {
  const job = await claimResearchIndex(options.owner ?? randomUUID(), options.runId);
  if (!job) return { status: "idle" as const };
  const config = options.config === undefined ? resolveResearchEmbeddingConfig() : options.config;
  let lost = false;
  let renewal: Promise<void> | undefined;
  const renew = async () => {
    const [written] = await db.update(researchIndexJobs).set({ leaseExpiresAt: new Date(Date.now() + INDEX_LEASE_MS) })
      .where(indexLeaseCondition(job));
    if (written.affectedRows !== 1) lost = true;
    await options.heartbeat?.();
  };
  const timer = setInterval(() => {
    if (!renewal) renewal = renew().catch(() => { lost = true; }).finally(() => { renewal = undefined; });
  }, 15_000);
  timer.unref();
  try {
    if (!config) {
      await finishResearchIndex(job, "failed", "not_configured");
      return { status: "failed" as const, jobId: job.id };
    }
    if (indexConfigHash(config) !== job.configHash) throw new IndexControlError("config_changed");
    const assertCurrent = async (tx: Parameters<typeof assertResearchIndexLease>[0]) => {
      if (lost) throw new IndexControlError("lease_lost");
      if (options.config === undefined) {
        const currentConfig = resolveResearchEmbeddingConfig();
        if (!currentConfig || indexConfigHash(currentConfig) !== job.configHash) throw new IndexControlError("config_changed");
      }
      return assertResearchIndexLease(tx, job);
    };
    let cursor = job.cursorChunkId;
    for (;;) {
      await db.transaction(assertCurrent);
      const chunks = await db.select({ id: researchSourceChunks.id }).from(researchSourceChunks).where(and(
        eq(researchSourceChunks.projectId, job.projectId), eq(researchSourceChunks.ingestionJobId, job.ingestionJobId),
        eq(researchSourceChunks.status, "active"), gt(researchSourceChunks.id, cursor)
      )).orderBy(asc(researchSourceChunks.id)).limit(config.batchSize);
      if (!chunks.length) break;
      const result = await embedAndPersistResearchChunks({ projectId: job.projectId, corpusId: job.corpusId,
        ingestionJobId: job.ingestionJobId, chunkIds: chunks.map((chunk) => chunk.id), config, dependencies: options.dependencies,
        beforeBatch: async () => { await db.transaction(assertCurrent); },
        beforePersist: async (tx) => { await assertCurrent(tx); }
      });
      if (result.selected !== chunks.length) throw new IndexControlError("source_changed");
      await db.transaction(async (tx) => {
        await assertCurrent(tx);
        const [written] = await tx.update(researchIndexJobs).set({ cursorChunkId: chunks.at(-1)!.id,
          processedChunks: sql`${researchIndexJobs.processedChunks} + ${result.selected}`,
          embeddedChunks: sql`${researchIndexJobs.embeddedChunks} + ${result.embedded}`,
          reusedChunks: sql`${researchIndexJobs.reusedChunks} + ${result.skipped}`,
          failedChunks: sql`${researchIndexJobs.failedChunks} + ${result.failed}`,
          ...(result.failed ? { status: "failed" as const, errorCode: result.errorCategory ?? "build_failed", activeKey: null,
            completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null } : {}),
          version: sql`${researchIndexJobs.version} + 1` }).where(indexLeaseCondition(job));
        if (written.affectedRows !== 1) throw new IndexControlError("lease_lost");
        if (result.failed) await tx.insert(auditLogs).values(buildAuditRecord({ actor: null, actorRole: "system",
          action: "research_index.failed", targetType: "research_index", targetId: job.id, outcome: "failure",
          reason: result.errorCategory ?? "build_failed" }));
      });
      if (result.failed) {
        return { status: "failed" as const, jobId: job.id };
      }
      cursor = chunks.at(-1)!.id;
    }
    const written = await finishResearchIndex(job, "completed");
    return { status: written ? "completed" as const : "lease_lost" as const, jobId: job.id };
  } catch (error) {
    const code = error instanceof IndexControlError ? error.code : "build_failed";
    const written = await finishResearchIndex(job, "failed", code);
    if (!written) {
      const [persisted] = await db.select({ status: researchIndexJobs.status, attempt: researchIndexJobs.attempt })
        .from(researchIndexJobs).where(eq(researchIndexJobs.id, job.id));
      if (persisted?.status === "completed" && persisted.attempt === job.attempt) return { status: "completed" as const, jobId: job.id };
      if (persisted?.status === "failed" && persisted.attempt === job.attempt) return { status: "failed" as const, jobId: job.id };
    }
    return { status: written ? "failed" as const : "lease_lost" as const, jobId: job.id };
  } finally {
    clearInterval(timer);
    await renewal;
  }
}

export async function runResearchIndexWorker(options: { signal?: AbortSignal; pollMs?: number; heartbeatPath?: string } = {}) {
  const owner = randomUUID();
  const requested = options.pollMs ?? Number(process.env.RESEARCH_INDEX_POLL_MS ?? 1000);
  const pollMs = Number.isFinite(requested) ? Math.min(60_000, Math.max(250, requested)) : 1000;
  const destination = resolve(options.heartbeatPath ?? process.env.RESEARCH_INDEX_HEARTBEAT_FILE ?? "/tmp/research-index-heartbeat.json");
  await mkdir(dirname(destination), { recursive: true });
  const heartbeat = async (status: "working" | "idle" | "error" | "stopping") => {
    const temp = `${destination}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify({ schemaVersion: 1, status, updatedAt: new Date().toISOString() }), { mode: 0o600 });
    await rename(temp, destination);
  };
  while (!options.signal?.aborted) {
    await heartbeat("working");
    try {
      const result = await runOneResearchIndex({ owner, heartbeat: () => heartbeat("working") });
      await heartbeat(result.status === "idle" ? "idle" : "working");
    } catch { await heartbeat("error"); }
    await new Promise<void>((done) => {
      const finish = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", finish); done(); };
      const timer = setTimeout(finish, pollMs);
      options.signal?.addEventListener("abort", finish, { once: true });
      if (options.signal?.aborted) finish();
    });
  }
  await heartbeat("stopping");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  (async () => {
    try {
      if (process.argv.includes("--once")) console.log(JSON.stringify(await runOneResearchIndex()));
      else await runResearchIndexWorker({ signal: controller.signal });
    } finally { await pool.end(); }
  })().catch(() => { console.error("Research index worker failed"); process.exitCode = 1; });
}
