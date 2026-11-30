import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { auditLogs } from "../db/schema.js";

/**
 * 管理动作的完成时间以审计账本为准，不把用户提交时间冒充处理时间。
 * 同一记录若被重复处理，返回最近一条成功事件。
 */
export async function handledAtByTarget(
  targetType: string,
  targetIds: readonly (number | string)[],
  actions: readonly string[]
) {
  if (!targetIds.length || !actions.length) return new Map<string, Date>();
  const rows = await db.select({ targetId: auditLogs.targetId, createdAt: auditLogs.createdAt })
    .from(auditLogs)
    .where(and(
      eq(auditLogs.targetType, targetType),
      eq(auditLogs.outcome, "success"),
      inArray(auditLogs.targetId, targetIds.map(String)),
      inArray(auditLogs.action, [...actions])
    ))
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id));
  const result = new Map<string, Date>();
  for (const row of rows) {
    if (row.targetId && !result.has(row.targetId)) result.set(row.targetId, row.createdAt);
  }
  return result;
}
