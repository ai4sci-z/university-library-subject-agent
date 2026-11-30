import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../db/client.js";
import { auditLogs, graphUpdateRuns } from "../db/schema.js";
import { buildAuditRecord } from "./audit.js";
import { buildGraph, syncGraphIncrementally, type GraphBuildControl, type GraphBuildResult } from "./graph-build.js";
import { assertGraphUpdateLease, claimGraphUpdateRun, enqueueDueGraphUpdates, graphUpdateLeaseCondition,
  GRAPH_UPDATE_LEASE_MS, type ClaimedGraphUpdate } from "./graph-update-store.js";

type Build = (actorId: number, control: GraphBuildControl) => Promise<GraphBuildResult>;

function failureCode(error: unknown) {
  if (error instanceof TRPCError) {
    if (error.code === "FORBIDDEN") return "actor_unavailable";
    if (error.code === "TIMEOUT") return "execution_timeout";
    if (error.code === "CONFLICT") return "lease_lost";
  }
  const category = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (category === "GRAPH_BUILD_BUSY") return "graph_busy";
  if (category === "GRAPH_VALIDATION_FAILED") return "validation_failed";
  if (category === "GRAPH_BUILD_ACTOR_UNAVAILABLE") return "actor_unavailable";
  if (category === "GRAPH_BUILD_EXECUTION_TIMEOUT") return "execution_timeout";
  if (category === "GRAPH_BUILD_LEASE_LOST") return "lease_lost";
  return "build_failed";
}

async function failClaim(claim: ClaimedGraphUpdate, errorCode: string) {
  return db.transaction(async (tx) => {
    const [written] = await tx.update(graphUpdateRuns).set({ status: "failed", finishedAt: new Date(),
      leaseOwner: null, leaseExpiresAt: null, errorCode }).where(and(
      eq(graphUpdateRuns.id, claim.run.id), eq(graphUpdateRuns.status, "running"),
      eq(graphUpdateRuns.leaseOwner, claim.run.leaseOwner), eq(graphUpdateRuns.attempts, claim.run.attempts)
    ));
    if (written.affectedRows !== 1) return false;
    await tx.insert(auditLogs).values(buildAuditRecord({ actor: claim.actor, action: "graph_update.failed", targetType: "graph_update",
      targetId: claim.run.id, outcome: "failure", reason: errorCode, after: { attempt: claim.run.attempts } }));
    return true;
  });
}

export async function runOneGraphUpdate(options: { owner?: string; runId?: number; build?: Build; sync?: Build; heartbeat?: () => Promise<void> } = {}) {
  if (options.runId !== undefined && (!Number.isSafeInteger(options.runId) || options.runId <= 0)) throw new Error("Invalid graph update run id");
  if (options.runId === undefined) await enqueueDueGraphUpdates();
  const claim = await claimGraphUpdateRun(options.owner ?? randomUUID(), new Date(), options.runId);
  if (!claim) return { status: "idle" as const };
  let leaseLost = false;
  let completed = false;
  let renewal: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (renewal) return;
    renewal = (async () => {
      const [written] = await db.update(graphUpdateRuns).set({ leaseExpiresAt: new Date(Date.now() + GRAPH_UPDATE_LEASE_MS) })
        .where(graphUpdateLeaseCondition(claim));
      if (written.affectedRows !== 1) leaseLost = true;
      await options.heartbeat?.();
    })().catch(() => { leaseLost = true; }).finally(() => { renewal = undefined; });
  }, 15_000);
  timer.unref();
  try {
    const ensureCurrent = () => {
      if (leaseLost) throw new TRPCError({ code: "CONFLICT", message: "更新任务执行租约失效" });
    };
    const control: GraphBuildControl = {
      onStarted: async (attempt) => {
        ensureCurrent();
        await db.transaction(async (tx) => {
          await assertGraphUpdateLease(tx, claim);
          await tx.update(graphUpdateRuns).set({ graphVersion: attempt.version }).where(eq(graphUpdateRuns.id, claim.run.id));
        });
      },
      onCommit: async (tx, result) => {
        ensureCurrent();
        await assertGraphUpdateLease(tx, claim);
        await tx.update(graphUpdateRuns).set({ status: "succeeded", result, graphVersion: result.version,
          leaseOwner: null, leaseExpiresAt: null, finishedAt: new Date(), errorCode: null }).where(eq(graphUpdateRuns.id, claim.run.id));
        await tx.insert(auditLogs).values(buildAuditRecord({ actor: claim.actor, action: "graph_update.succeeded", targetType: "graph_update",
          targetId: claim.run.id, after: { taskId: claim.task.id, mode: claim.task.mode, version: result.version,
            processed: result.updateReport.processedCount, failed: result.updateReport.failedCount } }));
        completed = true;
      }
    };
    await (claim.task.mode === "full" ? options.build ?? buildGraph : options.sync ?? syncGraphIncrementally)(claim.actor.id, control);
    if (!completed) throw new Error("Graph build did not commit its task result");
    return { status: "succeeded" as const, runId: claim.run.id };
  } catch (error) {
    const errorCode = failureCode(error);
    let failureWriteError: unknown;
    const recorded = await failClaim(claim, errorCode).catch((writeError: unknown) => {
      failureWriteError = writeError;
      return false;
    });
    if (!recorded) {
      // A lost COMMIT acknowledgement must not turn durable success into lease loss.
      const [persisted] = await db.select({ status: graphUpdateRuns.status, attempts: graphUpdateRuns.attempts,
        result: graphUpdateRuns.result }).from(graphUpdateRuns).where(eq(graphUpdateRuns.id, claim.run.id));
      if (persisted?.status === "succeeded" && persisted.attempts === claim.run.attempts && persisted.result) {
        return { status: "succeeded" as const, runId: claim.run.id };
      }
      if (failureWriteError) throw failureWriteError;
    }
    return { status: recorded ? "failed" as const : "lease_lost" as const, runId: claim.run.id, errorCode };
  } finally {
    clearInterval(timer);
    await renewal;
  }
}

export async function runGraphUpdateWorker(options: { signal?: AbortSignal; pollMs?: number; heartbeatPath?: string } = {}) {
  const owner = randomUUID();
  const requestedPollMs = options.pollMs ?? Number(process.env.GRAPH_UPDATE_POLL_MS ?? 1000);
  const pollMs = Number.isFinite(requestedPollMs) ? Math.max(250, Math.min(60_000, requestedPollMs)) : 1000;
  const heartbeatPath = resolve(options.heartbeatPath ?? process.env.GRAPH_UPDATE_HEARTBEAT_FILE ?? "/tmp/graph-update-worker-heartbeat.json");
  await mkdir(dirname(heartbeatPath), { recursive: true });
  const heartbeat = async (status: "idle" | "working" | "error" | "stopping") => {
    const temporary = `${heartbeatPath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ schemaVersion: 1, status, updatedAt: new Date().toISOString() }), { mode: 0o600 });
    await rename(temporary, heartbeatPath);
  };
  while (!options.signal?.aborted) {
    await heartbeat("working");
    try {
      const result = await runOneGraphUpdate({ owner, heartbeat: () => heartbeat("working") });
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

async function main() {
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  try {
    if (process.argv.includes("--once")) console.log(JSON.stringify(await runOneGraphUpdate()));
    else await runGraphUpdateWorker({ signal: controller.signal });
  } finally { await pool.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error("Graph update worker failed"); process.exitCode = 1; });
}
