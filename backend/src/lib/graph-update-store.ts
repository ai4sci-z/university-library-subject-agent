import { createHash, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, gt, inArray, lte, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import type { RowDataPacket } from "mysql2/promise";
import { db, pool } from "../db/client.js";
import { auditLogs, graphBuilds, graphUpdateRuns, graphUpdateTasks, users } from "../db/schema.js";
import * as schema from "../db/schema.js";
import type { Context, SessionUser } from "../trpc.js";
import { buildAuditRecord } from "./audit.js";
import { createCsv } from "./csv.js";
import { GRAPH_UPDATE_LIMITS, nextGraphUpdateSlot, type GraphUpdateCreateInput } from "./graph-update-contract.js";
import { parseGraphValidationFailureReport, type GraphValidationFailureReport } from "./graph-incremental.js";

type Task = typeof graphUpdateTasks.$inferSelect;
type Run = typeof graphUpdateRuns.$inferSelect;
export type GraphUpdateTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type AdminContext = Context & { user: SessionUser };
const pending = ["queued", "running"] as const;
export const GRAPH_UPDATE_LEASE_MS = 90_000;
export const GRAPH_UPDATE_MAX_RUN_MS = 10 * 60_000;

export function graphUpdateTaskDto(task: Task) {
  return { id: task.id, name: task.name, mode: task.mode, trigger: task.trigger, runAt: task.runAt,
    repeatMinutes: task.repeatMinutes, nextRunAt: task.nextRunAt, enabled: task.enabled, createdAt: task.createdAt };
}

export function graphUpdateRunDto(run: Run, failureReport: GraphValidationFailureReport | null = null) {
  return { id: run.id, taskId: run.taskId, trigger: run.trigger, scheduledFor: run.scheduledFor,
    status: run.status, retryOfId: run.retryOfId, retryNumber: run.retryNumber, attempts: run.attempts,
    startedAt: run.startedAt, finishedAt: run.finishedAt, graphVersion: run.graphVersion,
    result: run.result, failureReport: run.status === "failed" ? failureReport : null, errorCode: run.errorCode, createdAt: run.createdAt };
}

async function failureReports(tx: GraphUpdateTransaction, rows: Run[]) {
  const versions = rows.filter((run) => run.status === "failed" && run.graphVersion !== null).map((run) => run.graphVersion!);
  const reports = new Map<number, GraphValidationFailureReport>();
  if (!versions.length) return reports;
  const builds = await tx.select({ version: graphBuilds.version, stats: graphBuilds.stats }).from(graphBuilds)
    .where(and(inArray(graphBuilds.version, versions), eq(graphBuilds.status, "failed")));
  for (const build of builds) {
    const stats = build.stats;
    const report = parseGraphValidationFailureReport(stats && typeof stats === "object" && "failureReport" in stats ? stats.failureReport : null);
    if (report) reports.set(build.version, report);
  }
  return reports;
}

function required<T>(item: T | undefined): T {
  if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "更新任务或执行记录不存在" });
  return item;
}

async function controlled<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "更新任务操作失败，请稍后重试" });
  }
}

async function requireAdmin(tx: GraphUpdateTransaction, actorId: number) {
  const [actor] = await tx.select({ id: users.id, name: users.name, role: users.role }).from(users).where(eq(users.id, actorId)).for("share");
  if (actor?.role !== "admin") throw new TRPCError({ code: "FORBIDDEN", message: "任务执行账号已不具备管理员权限" });
  return actor;
}

function audit(ctx: AdminContext, action: string, targetId: number, after?: Record<string, unknown>) {
  return buildAuditRecord({ actor: ctx.user, context: ctx, action: `graph_update.${action}`,
    targetType: "graph_update", targetId, after });
}

// Serialize admission and dispatch so queue caps and periodic slots hold across API/worker processes.
async function queueTransaction<T>(work: (tx: GraphUpdateTransaction) => Promise<T>): Promise<T> {
  return controlled(async () => {
    const connection = await pool.getConnection();
    const lock = "CONCAT('graph-update-queue:', LEFT(SHA2(DATABASE(), 256), 40))";
    let locked = false;
    let reusable = false;
    try {
      const [rows] = await connection.query<RowDataPacket[]>(`SELECT GET_LOCK(${lock}, 5) AS acquired`);
      reusable = true;
      if (Number(rows[0]?.acquired) !== 1) throw new TRPCError({ code: "CONFLICT", message: "任务调度繁忙，请稍后重试" });
      locked = true;
      return await drizzle(connection, { schema, mode: "default" }).transaction(work, { isolationLevel: "repeatable read" });
    } finally {
      if (locked) {
        try {
          const [rows] = await connection.query<RowDataPacket[]>(`SELECT RELEASE_LOCK(${lock}) AS released`);
          reusable = Number(rows[0]?.released) === 1;
        } catch { reusable = false; }
      }
      if (reusable) connection.release(); else connection.destroy();
    }
  });
}

async function pendingCount(tx: GraphUpdateTransaction, taskId?: number) {
  const [row] = await tx.select({ value: count() }).from(graphUpdateRuns).where(and(
    inArray(graphUpdateRuns.status, [...pending]), taskId === undefined ? undefined : eq(graphUpdateRuns.taskId, taskId)
  ));
  return row!.value;
}

async function requireQueueCapacity(tx: GraphUpdateTransaction) {
  if (await pendingCount(tx) >= GRAPH_UPDATE_LIMITS.maxPendingRuns) {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "待执行任务已达上限，请等待或取消不需要的任务" });
  }
}

export async function createGraphUpdateTask(input: GraphUpdateCreateInput, ctx: AdminContext) {
  const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  return queueTransaction(async (tx) => {
    await requireAdmin(tx, ctx.user.id);
    const [existing] = await tx.select().from(graphUpdateTasks).where(and(
      eq(graphUpdateTasks.createdBy, ctx.user.id), eq(graphUpdateTasks.requestKey, input.requestKey)
    ));
    if (existing) {
      if (existing.requestHash !== requestHash) throw new TRPCError({ code: "CONFLICT", message: "同一请求标识不能用于不同任务配置" });
      return graphUpdateTaskDto(existing);
    }
    const now = new Date();
    const runAt = input.trigger === "manual" ? now : new Date(input.runAt!);
    if (!Number.isFinite(runAt.getTime()) || (input.trigger === "scheduled"
      && (runAt <= now || runAt.getTime() > now.getTime() + 366 * 86_400_000))) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "首次执行时间须在未来一年内" });
    }
    const [active] = await tx.select({ value: count() }).from(graphUpdateTasks).where(eq(graphUpdateTasks.enabled, true));
    if (input.trigger === "scheduled" && active!.value >= GRAPH_UPDATE_LIMITS.maxActiveTasks) {
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "启用的定时任务已达上限" });
    }
    if (input.trigger === "manual") await requireQueueCapacity(tx);
    const [inserted] = await tx.insert(graphUpdateTasks).values({
      name: input.name, mode: input.mode, trigger: input.trigger, runAt, repeatMinutes: input.repeatMinutes ?? null,
      nextRunAt: input.trigger === "scheduled" ? runAt : null, enabled: input.trigger === "scheduled",
      createdBy: ctx.user.id, requestKey: input.requestKey, requestHash
    });
    const id = Number(inserted.insertId);
    if (input.trigger === "manual") await tx.insert(graphUpdateRuns).values({ taskId: id, requestedBy: ctx.user.id, trigger: "manual", scheduledFor: runAt });
    await tx.insert(auditLogs).values(audit(ctx, "create", id, { mode: input.mode, trigger: input.trigger, recurring: input.repeatMinutes !== undefined }));
    return graphUpdateTaskDto(required((await tx.select().from(graphUpdateTasks).where(eq(graphUpdateTasks.id, id)))[0]));
  });
}

export async function listGraphUpdateTasks(input: { page: number; pageSize: number }) {
  return controlled(() => db.transaction(async (tx) => {
    const items = await tx.select().from(graphUpdateTasks).orderBy(desc(graphUpdateTasks.id)).limit(input.pageSize).offset((input.page - 1) * input.pageSize);
    const [total] = await tx.select({ value: count() }).from(graphUpdateTasks);
    return { items: items.map(graphUpdateTaskDto), total: total!.value, ...input };
  }, { isolationLevel: "repeatable read", accessMode: "read only" }));
}

export async function getGraphUpdateTask(input: { id: number; page: number; pageSize: number }) {
  return controlled(() => db.transaction(async (tx) => {
    const task = required((await tx.select().from(graphUpdateTasks).where(eq(graphUpdateTasks.id, input.id)))[0]);
    const rows = await tx.select().from(graphUpdateRuns).where(eq(graphUpdateRuns.taskId, task.id))
      .orderBy(desc(graphUpdateRuns.id)).limit(input.pageSize).offset((input.page - 1) * input.pageSize);
    const [total] = await tx.select({ value: count() }).from(graphUpdateRuns).where(eq(graphUpdateRuns.taskId, task.id));
    const reports = await failureReports(tx, rows);
    return { task: graphUpdateTaskDto(task), runs: rows.map((row) => graphUpdateRunDto(row, reports.get(row.graphVersion!) ?? null)), total: total!.value, page: input.page, pageSize: input.pageSize };
  }, { isolationLevel: "repeatable read", accessMode: "read only" }));
}

export async function setGraphUpdateTaskEnabled(id: number, enabled: boolean, ctx: AdminContext) {
  return queueTransaction(async (tx) => {
    await requireAdmin(tx, ctx.user.id);
    const task = required((await tx.select().from(graphUpdateTasks).where(eq(graphUpdateTasks.id, id)).for("update"))[0]);
    if (task.trigger !== "scheduled" || !task.nextRunAt) throw new TRPCError({ code: "CONFLICT", message: "此任务没有后续计划，请创建新任务" });
    if (task.enabled === enabled) return graphUpdateTaskDto(task);
    if (enabled) {
      await requireAdmin(tx, task.createdBy);
      const [active] = await tx.select({ value: count() }).from(graphUpdateTasks).where(eq(graphUpdateTasks.enabled, true));
      if (active!.value >= GRAPH_UPDATE_LIMITS.maxActiveTasks) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "启用的定时任务已达上限" });
    }
    await tx.update(graphUpdateTasks).set({ enabled }).where(eq(graphUpdateTasks.id, id));
    await tx.insert(auditLogs).values(audit(ctx, enabled ? "resume" : "pause", id));
    return graphUpdateTaskDto({ ...task, enabled });
  });
}

export async function cancelGraphUpdateRun(runId: number, ctx: AdminContext) {
  return controlled(() => db.transaction(async (tx) => {
    await requireAdmin(tx, ctx.user.id);
    const row = required((await tx.select().from(graphUpdateRuns).where(eq(graphUpdateRuns.id, runId)).for("update"))[0]);
    if (row.status === "cancelled") return graphUpdateRunDto(row);
    if (row.status !== "queued" && row.status !== "running") throw new TRPCError({ code: "CONFLICT", message: "该执行记录已结束" });
    const update = { status: "cancelled" as const, finishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, errorCode: "cancelled_by_admin" };
    await tx.update(graphUpdateRuns).set(update).where(eq(graphUpdateRuns.id, runId));
    await tx.insert(auditLogs).values(audit(ctx, "cancel", runId));
    return graphUpdateRunDto({ ...row, ...update });
  }));
}

export async function retryGraphUpdateRun(runId: number, requestKey: string, ctx: AdminContext) {
  return queueTransaction(async (tx) => {
    await requireAdmin(tx, ctx.user.id);
    const row = required((await tx.select().from(graphUpdateRuns).where(eq(graphUpdateRuns.id, runId)).for("update"))[0]);
    const [existing] = await tx.select().from(graphUpdateRuns).where(eq(graphUpdateRuns.retryOfId, runId));
    if (existing) {
      if (existing.retryRequestKey !== requestKey) throw new TRPCError({ code: "CONFLICT", message: "该失败记录已有重试，请查看后续执行记录" });
      return graphUpdateRunDto(existing);
    }
    if (row.status !== "failed" || row.retryNumber >= GRAPH_UPDATE_LIMITS.retryLimit) {
      throw new TRPCError({ code: "CONFLICT", message: "只有未超重试次数的失败记录可以重试" });
    }
    if (await pendingCount(tx, row.taskId)) throw new TRPCError({ code: "CONFLICT", message: "此任务已有待执行或运行中的记录" });
    await requireQueueCapacity(tx);
    const [inserted] = await tx.insert(graphUpdateRuns).values({ taskId: row.taskId, requestedBy: ctx.user.id, trigger: "retry",
      scheduledFor: row.scheduledFor, retryOfId: row.id, retryNumber: row.retryNumber + 1, retryRequestKey: requestKey });
    const id = Number(inserted.insertId);
    await tx.insert(auditLogs).values(audit(ctx, "retry", id, { retryOfId: row.id, retryNumber: row.retryNumber + 1 }));
    return graphUpdateRunDto(required((await tx.select().from(graphUpdateRuns).where(eq(graphUpdateRuns.id, id)))[0]));
  });
}

export async function exportGraphUpdateRun(runId: number, format: "csv" | "json", ctx: AdminContext) {
  return controlled(() => db.transaction(async (tx) => {
    const row = required((await tx.select().from(graphUpdateRuns).where(eq(graphUpdateRuns.id, runId)).for("share"))[0]);
    const task = required((await tx.select().from(graphUpdateTasks).where(eq(graphUpdateTasks.id, row.taskId)))[0]);
    const exportedAt = new Date();
    const reports = await failureReports(tx, [row]);
    const run = graphUpdateRunDto(row, reports.get(row.graphVersion!) ?? null);
    const content = format === "json" ? JSON.stringify({ schemaVersion: "graph-update-export-v1", task: graphUpdateTaskDto(task), run, exportedAt }, null, 2)
      : createCsv(["task_id", "task_name", "mode", "run_id", "trigger", "scheduled_for", "started_at", "finished_at", "status", "attempts", "retry_of_id", "graph_version", "error_code", "update_report", "failure_report", "exported_at"],
        [[task.id, task.name, task.mode, row.id, row.trigger, row.scheduledFor, row.startedAt, row.finishedAt, row.status, row.attempts,
          row.retryOfId, row.graphVersion, row.errorCode, row.result ? JSON.stringify(row.result.updateReport) : "", run.failureReport ? JSON.stringify(run.failureReport) : "", exportedAt]]);
    await tx.insert(auditLogs).values(audit(ctx, "export", runId, { format }));
    return { filename: `graph-update-${runId}.${format}`, content, mimeType: format === "json" ? "application/json; charset=utf-8" : "text/csv; charset=utf-8" };
  }));
}

export async function enqueueDueGraphUpdates(now = new Date()) {
  return queueTransaction(async (tx) => {
    const tasks = await tx.select().from(graphUpdateTasks).where(and(eq(graphUpdateTasks.enabled, true), lte(graphUpdateTasks.nextRunAt, now)))
      .orderBy(asc(graphUpdateTasks.nextRunAt), asc(graphUpdateTasks.id)).limit(GRAPH_UPDATE_LIMITS.maxActiveTasks).for("update");
    let queued = 0;
    let available = GRAPH_UPDATE_LIMITS.maxPendingRuns - await pendingCount(tx);
    for (const task of tasks) {
      if (available <= 0) break;
      if (await pendingCount(tx, task.id)) continue;
      const [actor] = await tx.select({ id: users.id, name: users.name, role: users.role }).from(users).where(eq(users.id, task.createdBy)).for("share");
      const authorized = actor?.role === "admin";
      const nextRunAt = authorized ? nextGraphUpdateSlot(task.nextRunAt!, task.repeatMinutes, now) : null;
      const [inserted] = await tx.insert(graphUpdateRuns).values({ taskId: task.id, requestedBy: task.createdBy, trigger: "scheduled",
        scheduledFor: task.nextRunAt!, ...(authorized ? {} : { status: "failed", finishedAt: now, errorCode: "actor_unavailable" }) });
      await tx.update(graphUpdateTasks).set({ nextRunAt, enabled: nextRunAt !== null }).where(eq(graphUpdateTasks.id, task.id));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: actor ?? null, action: "graph_update.dispatch", targetType: "graph_update",
        targetId: Number(inserted.insertId), outcome: authorized ? "success" : "failure", reason: authorized ? undefined : "actor_unavailable",
        after: { taskId: task.id, trigger: "scheduled", recurring: task.repeatMinutes !== null } }));
      if (authorized) { queued++; available--; }
    }
    return { queued };
  });
}

export async function claimGraphUpdateRun(owner: string = randomUUID(), now = new Date(), runId?: number) {
  return queueTransaction(async (tx) => {
    const [run] = await tx.select().from(graphUpdateRuns).where(and(runId === undefined ? undefined : eq(graphUpdateRuns.id, runId), or(
      and(eq(graphUpdateRuns.status, "queued"), lte(graphUpdateRuns.scheduledFor, now)),
      and(eq(graphUpdateRuns.status, "running"), lte(graphUpdateRuns.leaseExpiresAt, now))
    ))).orderBy(asc(graphUpdateRuns.id)).limit(1).for("update");
    if (!run) return null;
    const task = required((await tx.select().from(graphUpdateTasks).where(eq(graphUpdateTasks.id, run.taskId)))[0]);
    const [actor] = await tx.select({ id: users.id, name: users.name, role: users.role }).from(users).where(eq(users.id, run.requestedBy)).for("share");
    if (actor?.role !== "admin" || run.attempts >= GRAPH_UPDATE_LIMITS.maxAttempts) {
      const errorCode = actor?.role !== "admin" ? "actor_unavailable" : "recovery_exhausted";
      await tx.update(graphUpdateRuns).set({ status: "failed", errorCode, finishedAt: now, leaseOwner: null, leaseExpiresAt: null }).where(eq(graphUpdateRuns.id, run.id));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: actor ?? null, action: "graph_update.failed", targetType: "graph_update", targetId: run.id, outcome: "failure", reason: errorCode }));
      return null;
    }
    const update = { status: "running" as const, leaseOwner: owner, leaseExpiresAt: new Date(now.getTime() + GRAPH_UPDATE_LEASE_MS),
      attempts: run.attempts + 1, startedAt: now, errorCode: null, graphVersion: null };
    await tx.update(graphUpdateRuns).set(update).where(eq(graphUpdateRuns.id, run.id));
    await tx.insert(auditLogs).values(buildAuditRecord({ actor, action: "graph_update.started", targetType: "graph_update", targetId: run.id,
      after: { attempt: update.attempts, recovered: run.status === "running", taskId: task.id } }));
    return { task, run: { ...run, ...update }, actor };
  });
}

export type ClaimedGraphUpdate = NonNullable<Awaited<ReturnType<typeof claimGraphUpdateRun>>>;

export function graphUpdateLeaseCondition(claim: ClaimedGraphUpdate, now = new Date()) {
  return and(eq(graphUpdateRuns.id, claim.run.id), eq(graphUpdateRuns.status, "running"),
    eq(graphUpdateRuns.leaseOwner, claim.run.leaseOwner), eq(graphUpdateRuns.attempts, claim.run.attempts), gt(graphUpdateRuns.leaseExpiresAt, now));
}

export async function assertGraphUpdateLease(tx: GraphUpdateTransaction, claim: ClaimedGraphUpdate) {
  const now = new Date();
  const [run] = await tx.select().from(graphUpdateRuns).where(graphUpdateLeaseCondition(claim, now)).for("update");
  if (!run) throw new TRPCError({ code: "CONFLICT", message: "更新任务已取消或执行租约失效" });
  if (now.getTime() - claim.run.startedAt.getTime() > GRAPH_UPDATE_MAX_RUN_MS) {
    throw new TRPCError({ code: "TIMEOUT", message: "更新任务已超过单次执行时限" });
  }
  await requireAdmin(tx, run.requestedBy);
}
