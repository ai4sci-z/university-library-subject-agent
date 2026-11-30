import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import type { RowDataPacket } from "mysql2/promise";
import { db, pool } from "../db/client.js";
import { auditLogs, metadataImportBatches, subjectDatabases } from "../db/schema.js";
import type { Context, SessionUser } from "../trpc.js";
import { buildAuditRecord } from "./audit.js";
import { metadataImportCsv } from "./metadata-import-export.js";
import { buildMetadataImportCorrection } from "./metadata-import-trace.js";
import { buildMetadataImportPlan, QualityRulesSchema, MetadataImportValidationError, MAX_METADATA_IMPORT_ROWS, MAX_METADATA_IMPORT_CSV_BYTES } from "./metadata-import-quality.js";

type Batch = typeof metadataImportBatches.$inferSelect;
type AuditContext = Context & { user: SessionUser };
export type MetadataImportSummary = Batch["plan"]["summary"];
export type MetadataImportResult = NonNullable<Batch["result"]>;

const publicColumns = {
  id: metadataImportBatches.id,
  sourceName: metadataImportBatches.sourceName,
  inputHash: metadataImportBatches.inputHash,
  rules: metadataImportBatches.rules,
  status: metadataImportBatches.status,
  parentBatchId: metadataImportBatches.parentBatchId,
  createdAt: metadataImportBatches.createdAt,
  appliedAt: metadataImportBatches.appliedAt,
  result: metadataImportBatches.result
};

function detail(batch: Batch) {
  return {
    id: batch.id, sourceName: batch.sourceName, inputHash: batch.inputHash, rules: batch.rules,
    status: batch.status, parentBatchId: batch.parentBatchId, createdAt: batch.createdAt,
    appliedAt: batch.appliedAt, result: batch.result, plan: batch.plan,
    snapshotStatus: batch.plan.trace ? "available" as const : "unavailable" as const
  };
}

export type MetadataImportBatchDetail = ReturnType<typeof detail>;

function audit(ctx: AuditContext, action: "create" | "apply" | "export", batch: Batch) {
  return buildAuditRecord({
    actor: ctx.user, context: ctx, action: `metadata_import.${action}`, targetType: "metadata_import_batch",
    targetId: batch.id, after: { ...batch.plan.summary, ...(batch.result ?? {}) }
  });
}

// Driver exceptions contain SQL parameters; never forward their cause to tRPC.
async function controlled<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "期刊导入操作失败，请稍后重试" });
  }
}

function requireBatch<T>(batch: T | undefined): T {
  if (!batch) throw new TRPCError({ code: "NOT_FOUND", message: "导入批次不存在" });
  return batch;
}

export async function createMetadataImport(input: {
  sourceName: string; csv: string; rules: Batch["rules"]; parentBatchId?: number;
}, ctx: AuditContext) {
  const rules = QualityRulesSchema.parse(input.rules);
  if (Buffer.byteLength(input.csv, "utf8") > MAX_METADATA_IMPORT_CSV_BYTES) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "CSV 不能超过 512KB" });
  }
  let plan: Batch["plan"];
  try { plan = buildMetadataImportPlan(input.csv, rules); }
  catch (error) {
    throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof MetadataImportValidationError
      ? error.message : "CSV 格式不正确或超出 200 行限制" });
  }
  if (plan.summary.inputRows > MAX_METADATA_IMPORT_ROWS || plan.records.length > MAX_METADATA_IMPORT_ROWS
    || plan.errors.length > MAX_METADATA_IMPORT_ROWS) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "每批 CSV 不能超过 200 行" });
  }
  const status = plan.errors.length || plan.summary.invalidRows || !plan.records.length ? "invalid" : "validated";
  const inputHash = createHash("sha256").update(input.csv, "utf8").digest("hex");
  return controlled(() => db.transaction(async (tx) => {
    let persistedPlan = plan;
    if (input.parentBatchId !== undefined) {
      const [parent] = await tx.select({ id: metadataImportBatches.id, plan: metadataImportBatches.plan }).from(metadataImportBatches)
        .where(eq(metadataImportBatches.id, input.parentBatchId)).for("share");
      const original = requireBatch(parent);
      persistedPlan = { ...plan, correction: buildMetadataImportCorrection(original.id, original.plan.trace, plan.trace!) };
    }
    const [inserted] = await tx.insert(metadataImportBatches).values({
      sourceName: input.sourceName, inputHash, rules, plan: persistedPlan, status,
      parentBatchId: input.parentBatchId ?? null, createdBy: ctx.user.id
    });
    const [row] = await tx.select().from(metadataImportBatches).where(eq(metadataImportBatches.id, Number(inserted.insertId)));
    const batch = requireBatch(row);
    await tx.insert(auditLogs).values(audit(ctx, "create", batch));
    return detail(batch);
  }));
}

export async function getMetadataImport(id: number) {
  return controlled(async () => {
    const [batch] = await db.select().from(metadataImportBatches).where(eq(metadataImportBatches.id, id));
    return detail(requireBatch(batch));
  });
}

export async function listMetadataImports(input: { page: number; pageSize: number }) {
  return controlled(() => db.transaction(async (tx) => {
    const items = await tx.select({
      ...publicColumns,
      summary: sql<MetadataImportSummary>`json_extract(${metadataImportBatches.plan}, '$.summary')`
        .mapWith((value: unknown): MetadataImportSummary => typeof value === "string" ? JSON.parse(value) : value as MetadataImportSummary)
    }).from(metadataImportBatches).orderBy(desc(metadataImportBatches.createdAt), desc(metadataImportBatches.id))
      .limit(input.pageSize).offset((input.page - 1) * input.pageSize);
    const [total] = await tx.select({ value: count() }).from(metadataImportBatches);
    return { items, total: total?.value ?? 0, page: input.page, pageSize: input.pageSize };
  }, { isolationLevel: "repeatable read", accessMode: "read only" }));
}

export async function applyMetadataImport(id: number, ctx: AuditContext) {
  return controlled(async () => {
    const connection = await pool.getConnection();
    let locked = false;
    let reusable = false;
    // A connection-scoped mutex also covers absent keys, without changing the
    // catalog's non-unique indexes. Release only after COMMIT/ROLLBACK.
    const lockNameSql = "CONCAT('journal-quality:', LEFT(SHA2(DATABASE(), 256), 40))";
    try {
      const [locks] = await connection.query<RowDataPacket[]>(`SELECT GET_LOCK(${lockNameSql}, 10) AS acquired`);
      reusable = true;
      if (Number(locks[0]?.acquired) !== 1) {
        throw new TRPCError({ code: "CONFLICT", message: "其他期刊批次正在入库，请稍后重试" });
      }
      locked = true;
      return await drizzle(connection).transaction(async (tx) => {
        const [row] = await tx.select().from(metadataImportBatches).where(eq(metadataImportBatches.id, id)).for("update");
        const batch = requireBatch(row);
        if (batch.status === "applied") return detail(batch);
        if (batch.status !== "validated" || batch.plan.errors.length || batch.plan.summary.invalidRows
          || batch.plan.schemaVersion !== "journal-quality-v1" || !batch.plan.records.length
          || batch.plan.records.length > MAX_METADATA_IMPORT_ROWS) {
          throw new TRPCError({ code: "CONFLICT", message: "异常批次不能入库，请修正文件并创建新批次" });
        }
        let created = 0;
        let updated = 0;
        const touched = new Set<number>();
        for (const record of batch.plan.records) {
          const matches = await tx.select({ id: subjectDatabases.id, databaseType: subjectDatabases.databaseType })
            .from(subjectDatabases).where(and(
              eq(subjectDatabases.name, record.key.name), eq(subjectDatabases.subject, record.key.subject)
            )).limit(2).for("update");
          const existing = matches[0];
          if (matches.length > 1 || (existing && (existing.databaseType !== "journal" || touched.has(existing.id)))) {
            throw new TRPCError({ code: "CONFLICT", message: `第 ${record.line} 行业务键重复或被非期刊对象占用，请核对后重试` });
          }
          if (existing) {
            const [written] = await tx.update(subjectDatabases).set(record.values).where(and(
              eq(subjectDatabases.id, existing.id), eq(subjectDatabases.databaseType, "journal"),
              eq(subjectDatabases.name, record.key.name), eq(subjectDatabases.subject, record.key.subject)
            ));
            if (written.affectedRows !== 1) {
              throw new TRPCError({ code: "CONFLICT", message: `第 ${record.line} 行记录已变化，请核对后重试` });
            }
            touched.add(existing.id);
            updated++;
          } else {
            const [inserted] = await tx.insert(subjectDatabases).values({
              ...record.values, databaseType: "journal", accessType: "subscription", sortOrder: record.line - 1, status: "published"
            });
            touched.add(Number(inserted.insertId));
            created++;
          }
        }
        const result: MetadataImportResult = { created, updated, appliedRows: created + updated };
        // DATETIME(0) rounds fractional seconds; truncate to avoid a stored
        // appliedAt later than an immediately generated export timestamp.
        const appliedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
        await tx.update(metadataImportBatches).set({ status: "applied", appliedAt, result })
          .where(eq(metadataImportBatches.id, id));
        const [applied] = await tx.select().from(metadataImportBatches).where(eq(metadataImportBatches.id, id));
        const completed = requireBatch(applied);
        await tx.insert(auditLogs).values(audit(ctx, "apply", completed));
        return detail(completed);
      }, { isolationLevel: "repeatable read" });
    } finally {
      if (locked) {
        try {
          const [released] = await connection.query<RowDataPacket[]>(`SELECT RELEASE_LOCK(${lockNameSql}) AS released`);
          reusable = Number(released[0]?.released) === 1;
        } catch { reusable = false; }
      }
      // Never return a connection holding the mutex to the pool.
      if (reusable) connection.release();
      else connection.destroy();
    }
  }).catch(async (error: unknown) => {
    // Failure events are separate from the rolled-back business transaction.
    // Audit outages must not replace the original controlled error.
    await db.insert(auditLogs).values(buildAuditRecord({
      actor: ctx.user, context: ctx, action: "metadata_import.apply", targetType: "metadata_import_batch", targetId: id,
      outcome: "failure", reason: error instanceof TRPCError && error.code === "CONFLICT" ? "batch_conflict"
        : error instanceof TRPCError && error.code === "NOT_FOUND" ? "batch_not_found" : "batch_apply_failed"
    })).catch(() => undefined);
    throw error;
  });
}

export async function exportMetadataImport(id: number, format: "csv" | "json", ctx: AuditContext) {
  return controlled(() => db.transaction(async (tx) => {
    const [row] = await tx.select().from(metadataImportBatches).where(eq(metadataImportBatches.id, id)).for("share");
    const batch = requireBatch(row);
    const snapshot = detail(batch);
    const exportedAt = new Date();
    const content = format === "json" ? JSON.stringify({ ...snapshot, exportedAt }, null, 2) : metadataImportCsv(snapshot, exportedAt);
    await tx.insert(auditLogs).values(audit(ctx, "export", batch));
    return { filename: `journal-import-${batch.id}.${format}`, content,
      mimeType: format === "json" ? "application/json; charset=utf-8" : "text/csv; charset=utf-8" };
  }));
}
