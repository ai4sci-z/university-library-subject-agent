import { z } from "zod";

export const GRAPH_UPDATE_LIMITS = {
  minRepeatMinutes: 15, maxRepeatMinutes: 10_080, maxActiveTasks: 100,
  maxPendingRuns: 100, retryLimit: 3, maxAttempts: 3, timezone: "Asia/Shanghai"
} as const;

export const graphUpdateCreateInput = z.object({
  requestKey: z.string().uuid(),
  name: z.string().trim().min(1).max(120).refine((value) => !/[\u0000-\u001f\u007f]/.test(value)),
  mode: z.enum(["full", "incremental"]),
  trigger: z.enum(["manual", "scheduled"]),
  runAt: z.string().datetime({ offset: true }).optional(),
  repeatMinutes: z.number().int().min(GRAPH_UPDATE_LIMITS.minRepeatMinutes).max(GRAPH_UPDATE_LIMITS.maxRepeatMinutes).optional()
}).strict().superRefine((value, ctx) => {
  if (value.trigger === "scheduled" && !value.runAt) ctx.addIssue({ code: "custom", path: ["runAt"], message: "请设置首次执行时间" });
  if (value.trigger === "manual" && (value.runAt !== undefined || value.repeatMinutes !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["trigger"], message: "手动任务不接受定时配置" });
  }
});

export type GraphUpdateCreateInput = z.infer<typeof graphUpdateCreateInput>;

// Missed intervals coalesce into one occurrence; a restart never creates a catch-up storm.
export function nextGraphUpdateSlot(slot: Date, repeatMinutes: number | null, now: Date): Date | null {
  if (repeatMinutes === null) return null;
  if (!Number.isInteger(repeatMinutes) || repeatMinutes < GRAPH_UPDATE_LIMITS.minRepeatMinutes
    || repeatMinutes > GRAPH_UPDATE_LIMITS.maxRepeatMinutes || !Number.isFinite(slot.getTime()) || !Number.isFinite(now.getTime())) {
    throw new Error("Invalid graph update schedule");
  }
  const interval = repeatMinutes * 60_000;
  return new Date(slot.getTime() + Math.max(1, Math.floor((now.getTime() - slot.getTime()) / interval) + 1) * interval);
}
