import { createHash } from "node:crypto";
import { db } from "../db/client.js";
import { auditLogs } from "../db/schema.js";
import type { Context, SessionUser } from "../trpc.js";

const sensitiveKey = /password|passcode|token|secret|api.?key|authorization|cookie|endpoint|email|phone|content|question|bio|attachment|adminReply|notes|provider.?error|raw.?error|stack|trace/i;
const emailLike = /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/;

export function redactAuditValue(value: unknown, depth = 0): unknown {
  if (value == null || typeof value === "boolean" || typeof value === "number") return value;
  if (depth >= 4) return "[REDACTED:depth]";
  if (typeof value === "string") {
    if (emailLike.test(value) || value.length > 160) return "[REDACTED:text]";
    return value;
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "[REDACTED:date]" : value.toISOString();
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactAuditValue(item, depth + 1));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      sensitiveKey.test(key) ? "[REDACTED]" : redactAuditValue(item, depth + 1)
    ]));
  }
  return "[REDACTED:type]";
}

export function opaqueAuditTarget(value: string) {
  return `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
}

export interface AuditInput {
  actor: SessionUser | null;
  /** 匿名请求和后台批处理没有用户账号时的受控操作者类别。 */
  actorRole?: SessionUser["role"] | "system" | "anonymous";
  context?: Pick<Context, "clientAddressHash" | "requestId">;
  action: string;
  targetType: string;
  targetId?: string | number | null;
  before?: unknown;
  after?: unknown;
  outcome?: "success" | "failure";
  reason?: string;
}

export function buildAuditRecord(input: AuditInput): typeof auditLogs.$inferInsert {
  return {
    actorId: input.actor?.id ?? null,
    actorRole: input.actor?.role ?? input.actorRole ?? "system",
    action: input.action.slice(0, 64),
    targetType: input.targetType.slice(0, 48),
    targetId: input.targetId == null ? null : String(input.targetId).slice(0, 191),
    beforeValue: redactAuditValue(input.before),
    afterValue: redactAuditValue(input.after),
    ipHash: input.context?.clientAddressHash ?? null,
    requestId: input.context?.requestId ?? null,
    outcome: input.outcome ?? "success",
    reason: input.reason ? String(redactAuditValue(input.reason)).slice(0, 500) : null
  };
}

export async function writeAudit(input: AuditInput) {
  await db.insert(auditLogs).values(buildAuditRecord(input));
}
