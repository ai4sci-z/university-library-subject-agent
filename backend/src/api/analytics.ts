import { and, avg, count, desc, eq, gte, isNotNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { db } from "../db/client.js";
import { activeUserCount, dbServerVersion } from "../lib/db-raw.js";
import { breakerDetail } from "../lib/circuit-breaker.js";
import { cacheUsageSnapshot, percentile } from "../lib/llm-metrics.js";
import { buildAnalyticsExport } from "../lib/analytics-export.js";
import { writeAudit } from "../lib/audit.js";
import {
  browseRecords,
  chatMessages,
  events,
  llmCallLogs,
  llmCircuitEvents,
  expertApplications,
  experts,
  feedbacks,
  journalReviews,
  localUsers,
  registrations,
  resourceFavorites,
  agentRuns,
  researchIngestionJobs,
  researchSummaryJobs,
  researchEvalCaseTraces,
  researchEvalDatasets,
  researchEvalJudgePairs,
  researchEvalMetrics,
  researchEvalRunCases,
  researchEvalRuns,
  resources,
  userProfiles,
  userPublications,
  users
} from "../db/schema.js";
import { adminProcedure, router } from "../trpc.js";

async function countRows(table: any) {
  const [row] = await db.select({ value: count() }).from(table);
  return row?.value ?? 0;
}

const SHANGHAI_OFFSET = "+08:00";
const SHANGHAI_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

/** 统计口径统一为甲方所在地自然日，不能把凌晨 0–8 点归到前一天。 */
export function shanghaiDateKey(date: Date): string {
  const parts = Object.fromEntries(SHANGHAI_DATE.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** 返回“上海自然日零点”对应的 UTC 时刻，查询窗口与补零序列必须共用同一边界。 */
export function shanghaiDayStart(daysAgo: number, now = new Date()): Date {
  const date = new Date(now.getTime() - daysAgo * 24 * 3600 * 1000);
  return new Date(`${shanghaiDateKey(date)}T00:00:00+08:00`);
}

const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期必须使用 YYYY-MM-DD 格式");
const trendsInput = z.object({
  from: calendarDate.optional(),
  to: calendarDate.optional(),
  metric: z.enum(["usage", "tasks"]).default("usage")
}).strict().optional();

export interface AnalyticsWindow {
  from: string;
  to: string;
  fromDate: Date;
  toExclusiveDate: Date;
  days: number;
}

/** 将管理端日期输入解释为上海自然日闭区间，避免浏览器时区改变统计结果。 */
export function resolveAnalyticsWindow(input: { from?: string; to?: string } | undefined, now = new Date()): AnalyticsWindow {
  const today = shanghaiDateKey(now);
  const from = input?.from ?? shanghaiDateKey(new Date(now.getTime() - 29 * 24 * 3600 * 1000));
  const to = input?.to ?? today;
  const fromDate = new Date(`${from}T00:00:00+08:00`);
  const toExclusiveDate = new Date(`${to}T00:00:00+08:00`);
  const inputDatesFinite = Number.isFinite(fromDate.getTime()) && Number.isFinite(toExclusiveDate.getTime());
  const inputDatesValid = inputDatesFinite && shanghaiDateKey(fromDate) === from && shanghaiDateKey(toExclusiveDate) === to;
  toExclusiveDate.setTime(toExclusiveDate.getTime() + 24 * 3600 * 1000);
  if (!Number.isFinite(fromDate.getTime()) || !Number.isFinite(toExclusiveDate.getTime()) || !inputDatesValid || from > to) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "统计日期范围无效" });
  }
  const days = Math.round((toExclusiveDate.getTime() - fromDate.getTime()) / (24 * 3600 * 1000));
  if (days < 1 || days > 366) throw new TRPCError({ code: "BAD_REQUEST", message: "统计日期范围不能超过 366 天" });
  return { from, to, fromDate, toExclusiveDate, days };
}

function dailyKeys(window: AnalyticsWindow): string[] {
  return Array.from({ length: window.days }, (_, index) => {
    const date = new Date(window.fromDate.getTime() + index * 24 * 3600 * 1000);
    return shanghaiDateKey(date);
  });
}

export function fillDailySeries<T extends { day: string }>(
  rows: T[],
  days: number,
  empty: (day: string) => T,
  now = new Date()
): T[] {
  const byDay = new Map(rows.map((row) => [String(row.day), row]));
  const result: T[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = new Date(now.getTime() - offset * 24 * 3600 * 1000);
    const key = shanghaiDateKey(date);
    result.push(byDay.get(key) ?? empty(key));
  }
  return result;
}

export type CostCurrency = "CNY" | "USD" | "unknown";

export interface CostCurrencyBucket {
  estimatedCostMicros: number;
  callCount: number;
}

export type CostBreakdown = Record<CostCurrency, CostCurrencyBucket>;

interface CostCurrencyRow {
  currency: unknown;
  estimatedCostMicros: unknown;
  callCount: unknown;
}

/**
 * 金额微单位只在同一币种内有相加意义。数据库按快照币种先分组，这里再用严格
 * allowlist 收敛为 CNY / USD；缺快照和非预期币种仅进入 unknown 兼容桶，绝不
 * 默认成人民币，也不生成跨币种伪总额。
 */
export function summarizeCostRowsByCurrency(rows: CostCurrencyRow[]): CostBreakdown {
  const result: CostBreakdown = {
    CNY: { estimatedCostMicros: 0, callCount: 0 },
    USD: { estimatedCostMicros: 0, callCount: 0 },
    unknown: { estimatedCostMicros: 0, callCount: 0 }
  };
  const nonNegativeInteger = (value: unknown) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : 0;
  };
  for (const row of rows) {
    const currency: CostCurrency = row.currency === "CNY" || row.currency === "USD" ? row.currency : "unknown";
    result[currency].estimatedCostMicros += nonNegativeInteger(row.estimatedCostMicros);
    result[currency].callCount += nonNegativeInteger(row.callCount);
  }
  return result;
}

type AnalyticsReader = Pick<typeof db, "select">;

async function queryAnalyticsTrends(input: z.infer<typeof trendsInput>, reader: AnalyticsReader = db) {
  const now = new Date();
  const window = resolveAnalyticsWindow(input, now);
  const since = window.fromDate;
  const until = window.toExclusiveDate;
  const [registeredUsers, addedResources] = [
    await reader.select({ value: count() }).from(localUsers)
      .where(and(gte(localUsers.createdAt, since), lt(localUsers.createdAt, until))),
    await reader.select({ value: count() }).from(resources)
      .where(and(gte(resources.createdAt, since), lt(resources.createdAt, until)))
  ];
  const browse = await reader
    .select({ day: sql<string>`date(convert_tz(${browseRecords.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`, value: count() })
    .from(browseRecords).where(and(gte(browseRecords.createdAt, since), lt(browseRecords.createdAt, until)))
    .groupBy(sql`date(convert_tz(${browseRecords.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`);
  const asks = await reader
    .select({ day: sql<string>`date(convert_tz(${chatMessages.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`, value: count() })
    // 排除 expert-% 会话：那是专家咨询留言，不是智能问答，混进来会虚增问答量
    .from(chatMessages).where(and(gte(chatMessages.createdAt, since), lt(chatMessages.createdAt, until), eq(chatMessages.role, "user"), sql`${chatMessages.sessionId} not like 'expert-%'`))
    .groupBy(sql`date(convert_tz(${chatMessages.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`);
  const favorites = await reader
    .select({ day: sql<string>`date(convert_tz(${resourceFavorites.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`, value: count() })
    .from(resourceFavorites).where(and(gte(resourceFavorites.createdAt, since), lt(resourceFavorites.createdAt, until)))
    .groupBy(sql`date(convert_tz(${resourceFavorites.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`);
  const taskRows = [
    await reader.select({ day: sql<string>`date(convert_tz(${agentRuns.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`, value: count() })
      .from(agentRuns).where(and(gte(agentRuns.createdAt, since), lt(agentRuns.createdAt, until)))
      .groupBy(sql`date(convert_tz(${agentRuns.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`),
    await reader.select({ day: sql<string>`date(convert_tz(${researchIngestionJobs.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`, value: count() })
      .from(researchIngestionJobs).where(and(gte(researchIngestionJobs.createdAt, since), lt(researchIngestionJobs.createdAt, until)))
      .groupBy(sql`date(convert_tz(${researchIngestionJobs.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`),
    await reader.select({ day: sql<string>`date(convert_tz(${researchSummaryJobs.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`, value: count() })
      .from(researchSummaryJobs).where(and(gte(researchSummaryJobs.createdAt, since), lt(researchSummaryJobs.createdAt, until)))
      .groupBy(sql`date(convert_tz(${researchSummaryJobs.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`)
  ];

  const merge = (rows: { day: string; value: number }[]) =>
    new Map(rows.map((row) => [String(row.day), row.value]));
  const browseMap = merge(browse);
  const askMap = merge(asks);
  const favoriteMap = merge(favorites);
  const taskMap = new Map<string, number>();
  for (const row of taskRows.flat()) taskMap.set(String(row.day), (taskMap.get(String(row.day)) ?? 0) + Number(row.value ?? 0));

  const days: { day: string; visits: number; questions: number; favorites: number; tasks: number }[] = [];
  for (const key of dailyKeys(window)) {
    days.push({
      day: key.slice(5),
      visits: browseMap.get(key) ?? 0,
      questions: askMap.get(key) ?? 0,
      favorites: favoriteMap.get(key) ?? 0,
      tasks: taskMap.get(key) ?? 0
    });
  }

  // 浏览记录自带学科字段，直接分组即可看出各学科热度
  const bySubject = await reader
    .select({ subject: browseRecords.subject, value: count() })
    .from(browseRecords)
    .where(and(gte(browseRecords.createdAt, since), lt(browseRecords.createdAt, until), sql`${browseRecords.subject} is not null`))
    .groupBy(browseRecords.subject).orderBy(desc(count())).limit(10);

  const taskVolumeRows = [
    await reader.select({ status: agentRuns.status, value: count() }).from(agentRuns).where(and(gte(agentRuns.createdAt, since), lt(agentRuns.createdAt, until))).groupBy(agentRuns.status),
    await reader.select({ status: researchIngestionJobs.status, value: count() }).from(researchIngestionJobs).where(and(gte(researchIngestionJobs.createdAt, since), lt(researchIngestionJobs.createdAt, until))).groupBy(researchIngestionJobs.status),
    await reader.select({ status: researchSummaryJobs.status, value: count() }).from(researchSummaryJobs).where(and(gte(researchSummaryJobs.createdAt, since), lt(researchSummaryJobs.createdAt, until))).groupBy(researchSummaryJobs.status)
  ];
  const taskVolume = { total: 0, queued: 0, pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0, other: 0 };
  for (const row of taskVolumeRows.flat()) {
    const value = Number(row.value ?? 0);
    taskVolume.total += value;
    if (row.status === "queued") taskVolume.queued += value;
    else if (row.status === "pending") taskVolume.pending += value;
    else if (row.status === "running") taskVolume.running += value;
    else if (row.status === "completed") taskVolume.completed += value;
    else if (row.status === "failed") taskVolume.failed += value;
    else if (row.status === "cancelled") taskVolume.cancelled += value;
    else taskVolume.other += value;
  }

  return {
    window: { from: window.from, to: window.to, days: window.days, timezone: "Asia/Shanghai" },
    metric: input?.metric ?? "usage",
    additions: {
      registeredUsers: registeredUsers[0]?.value ?? 0,
      resources: addedResources[0]?.value ?? 0
    },
    days,
    bySubject: bySubject.map((row) => ({ subject: row.subject ?? "未标注", value: row.value })),
    bySource: [
      { source: "browse_records", label: "浏览记录", value: days.reduce((sum, row) => sum + row.visits, 0) },
      { source: "chat_messages", label: "智能问答", value: days.reduce((sum, row) => sum + row.questions, 0) },
      { source: "resource_favorites", label: "收藏", value: days.reduce((sum, row) => sum + row.favorites, 0) },
      { source: "task_ledgers", label: "任务量", value: taskVolume.total }
    ],
    taskVolume
  };
}

export const analyticsRouter = router({
  trends: adminProcedure.input(trendsInput).query(({ input }) => queryAnalyticsTrends(input)),

  export: adminProcedure.input(trendsInput.unwrap().extend({ format: z.enum(["json", "csv"]) })).query(async ({ input, ctx }) => {
    const audit = { actor: ctx.user, context: ctx, action: "analytics.export", targetType: "analytics_export" };
    try {
      const data = await db.transaction((tx) => queryAnalyticsTrends(input, tx), {
        isolationLevel: "repeatable read", accessMode: "read only"
      });
      const result = buildAnalyticsExport(data, input.format);
      await writeAudit({ ...audit, after: { format: input.format, metric: data.metric,
        from: data.window.from, to: data.window.to, days: data.window.days, rowCount: result.rowCount } });
      return result;
    } catch (error) {
      await writeAudit({ ...audit, outcome: "failure", reason: error instanceof TRPCError ? error.code : "INTERNAL_SERVER_ERROR" })
        .catch(() => undefined);
      if (error instanceof TRPCError && error.code === "BAD_REQUEST") throw error;
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "分析导出失败，请稍后重试。" });
    }
  }),

  // 智能问答运行监控：把每次模型调用的耗时、成败、召回来源汇总成管理端可读的指标。
  // 没有这层，线上变慢或报错只能靠用户投诉才知道。
  llmOps: adminProcedure.query(async () => {
    const now = new Date();
    const since = shanghaiDayStart(6, now);
    const pricingCurrency = sql<string | null>`json_unquote(json_extract(${llmCallLogs.pricingSnapshot}, '$.currency'))`;
    const [overall] = await db
      .select({
        total: count(),
        success: sql<number>`sum(case when ${llmCallLogs.status} = 'success' then 1 else 0 end)`,
        failed: sql<number>`sum(case when ${llmCallLogs.status} = 'failed' then 1 else 0 end)`,
        rejected: sql<number>`sum(case when ${llmCallLogs.status} = 'rejected' then 1 else 0 end)`,
        avgLatency: avg(llmCallLogs.latencyMs),
        avgFirstToken: avg(llmCallLogs.firstTokenMs),
        avgChars: avg(llmCallLogs.answerChars),
        withKnowledge: sql<number>`sum(case when ${llmCallLogs.knowledgeHits} > 0 then 1 else 0 end)`,
        withWeb: sql<number>`sum(case when ${llmCallLogs.webHits} > 0 then 1 else 0 end)`,
        withTools: sql<number>`sum(case when ${llmCallLogs.toolsUsed} is not null then 1 else 0 end)`
        ,inputTokens: sql<number>`sum(coalesce(${llmCallLogs.inputTokens}, 0))`
        ,outputTokens: sql<number>`sum(coalesce(${llmCallLogs.outputTokens}, 0))`
        ,reasoningTokens: sql<number>`sum(coalesce(${llmCallLogs.reasoningTokens}, 0))`
        ,cacheReadTokens: sql<number>`sum(coalesce(${llmCallLogs.cacheReadTokens}, 0))`
      })
      .from(llmCallLogs)
      .where(gte(llmCallLogs.createdAt, since));

    const overallCostRows = await db
      .select({
        currency: pricingCurrency,
        estimatedCostMicros: sql<number>`sum(coalesce(${llmCallLogs.estimatedCostMicros}, 0))`,
        callCount: count()
      })
      .from(llmCallLogs)
      .where(gte(llmCallLogs.createdAt, since))
      .groupBy(pricingCurrency);

    const byFeature = await db
      .select({
        feature: llmCallLogs.feature,
        total: count(),
        avgLatency: avg(llmCallLogs.latencyMs)
      })
      .from(llmCallLogs)
      .where(gte(llmCallLogs.createdAt, since))
      .groupBy(llmCallLogs.feature)
      .orderBy(desc(count()));

    const byModel = await db
      .select({
        model: llmCallLogs.modelName,
        total: count(),
        success: sql<number>`sum(case when ${llmCallLogs.status} = 'success' then 1 else 0 end)`,
        failed: sql<number>`sum(case when ${llmCallLogs.status} <> 'success' then 1 else 0 end)`,
        avgLatency: avg(llmCallLogs.latencyMs),
        avgFirstToken: avg(llmCallLogs.firstTokenMs)
        ,inputTokens: sql<number>`sum(coalesce(${llmCallLogs.inputTokens}, 0))`
        ,outputTokens: sql<number>`sum(coalesce(${llmCallLogs.outputTokens}, 0))`
        ,cacheReadTokens: sql<number>`sum(coalesce(${llmCallLogs.cacheReadTokens}, 0))`
      })
      .from(llmCallLogs)
      .where(gte(llmCallLogs.createdAt, since))
      .groupBy(llmCallLogs.modelName)
      .orderBy(desc(count()));

    const byModelCostRows = await db
      .select({
        model: llmCallLogs.modelName,
        currency: pricingCurrency,
        estimatedCostMicros: sql<number>`sum(coalesce(${llmCallLogs.estimatedCostMicros}, 0))`,
        callCount: count()
      })
      .from(llmCallLogs)
      .where(gte(llmCallLogs.createdAt, since))
      .groupBy(llmCallLogs.modelName, pricingCurrency);

    // 管理端必须看长尾而不是只看均值。最多取近 5 万个轻量数值样本，避免监控查询拖垮业务库。
    const latencySamples = await db
      .select({ latencyMs: llmCallLogs.latencyMs, firstTokenMs: llmCallLogs.firstTokenMs })
      .from(llmCallLogs)
      .where(and(gte(llmCallLogs.createdAt, since), eq(llmCallLogs.status, "success")))
      .orderBy(desc(llmCallLogs.createdAt))
      .limit(50_000);

    const byDay = await db
      .select({
        day: sql<string>`date(convert_tz(${llmCallLogs.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`,
        total: count(),
        failed: sql<number>`sum(case when ${llmCallLogs.status} <> 'success' then 1 else 0 end)`
      })
      .from(llmCallLogs)
      .where(gte(llmCallLogs.createdAt, since))
      .groupBy(sql`date(convert_tz(${llmCallLogs.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`)
      .orderBy(sql`date(convert_tz(${llmCallLogs.createdAt}, '+00:00', ${SHANGHAI_OFFSET}))`);

    const recentFailures = await db
      .select({
        id: llmCallLogs.id, feature: llmCallLogs.feature, model: llmCallLogs.modelName, status: llmCallLogs.status,
        failReason: llmCallLogs.failReason, errorCategory: llmCallLogs.errorCategory,
        latencyMs: llmCallLogs.latencyMs, createdAt: llmCallLogs.createdAt
      })
      .from(llmCallLogs)
      .where(and(gte(llmCallLogs.createdAt, since), sql`${llmCallLogs.status} <> 'success'`))
      .orderBy(desc(llmCallLogs.createdAt))
      .limit(10);

    const slowest = await db
      .select({
        id: llmCallLogs.id, feature: llmCallLogs.feature, model: llmCallLogs.modelName, latencyMs: llmCallLogs.latencyMs,
        answerChars: llmCallLogs.answerChars, createdAt: llmCallLogs.createdAt
      })
      .from(llmCallLogs)
      .where(and(gte(llmCallLogs.createdAt, since), eq(llmCallLogs.status, "success")))
      .orderBy(desc(llmCallLogs.latencyMs))
      .limit(10);

    // 科研评测沿用正式运行账本聚合，不另建影子报表。所有结果都是管理端安全摘要：
    // 不返回项目、账号、原始 case、prompt、answer、receipt 或内部行 ID。
    const evalSince = shanghaiDayStart(29, now);
    const [
      evalRunRows,
      evalCaseRows,
      evalLatencySamples,
      evalDatasetRows,
      evalMetricRows,
      evalTraceRows,
      evalJudgePairRows
    ] = await Promise.all([
      db.select({
        total: count(),
        queued: sql<number>`sum(case when ${researchEvalRuns.status} = 'queued' then 1 else 0 end)`,
        running: sql<number>`sum(case when ${researchEvalRuns.status} = 'running' then 1 else 0 end)`,
        completed: sql<number>`sum(case when ${researchEvalRuns.status} = 'completed' then 1 else 0 end)`,
        failed: sql<number>`sum(case when ${researchEvalRuns.status} = 'failed' then 1 else 0 end)`,
        cancelled: sql<number>`sum(case when ${researchEvalRuns.status} = 'cancelled' then 1 else 0 end)`,
        stale: sql<number>`sum(case when ${researchEvalRuns.status} = 'stale' then 1 else 0 end)`,
        candidateCalls: sql<number>`sum(${researchEvalRuns.usedCandidateCalls})`,
        judgeCalls: sql<number>`sum(${researchEvalRuns.usedJudgeCalls})`,
        inputTokens: sql<number>`sum(${researchEvalRuns.usedInputTokens})`,
        outputTokens: sql<number>`sum(${researchEvalRuns.usedOutputTokens})`,
        costMicros: sql<number>`sum(${researchEvalRuns.usedCostMicros})`,
        activeWallTimeMs: sql<number>`sum(${researchEvalRuns.activeWallTimeMs})`
      }).from(researchEvalRuns).where(gte(researchEvalRuns.createdAt, evalSince)),
      db.select({
        total: count(),
        passed: sql<number>`sum(case when ${researchEvalRunCases.status} = 'passed' then 1 else 0 end)`,
        failed: sql<number>`sum(case when ${researchEvalRunCases.status} = 'failed' then 1 else 0 end)`,
        error: sql<number>`sum(case when ${researchEvalRunCases.status} = 'error' then 1 else 0 end)`,
        cancelled: sql<number>`sum(case when ${researchEvalRunCases.status} = 'cancelled' then 1 else 0 end)`,
        stale: sql<number>`sum(case when ${researchEvalRunCases.status} = 'stale' then 1 else 0 end)`,
        traceVerified: sql<number>`sum(case when ${researchEvalRunCases.traceVerified} = true then 1 else 0 end)`,
        judgePairVerified: sql<number>`sum(case when ${researchEvalRunCases.judgePairVerified} = true then 1 else 0 end)`
      }).from(researchEvalRunCases).innerJoin(researchEvalRuns, and(
        eq(researchEvalRuns.id, researchEvalRunCases.evalRunId),
        eq(researchEvalRuns.projectId, researchEvalRunCases.projectId)
      )).where(gte(researchEvalRuns.createdAt, evalSince)),
      db.select({ latencyMs: researchEvalRunCases.latencyMs })
        .from(researchEvalRunCases).innerJoin(researchEvalRuns, and(
          eq(researchEvalRuns.id, researchEvalRunCases.evalRunId),
          eq(researchEvalRuns.projectId, researchEvalRunCases.projectId)
        )).where(and(
          gte(researchEvalRuns.createdAt, evalSince),
          isNotNull(researchEvalRunCases.completedAt)
        )).orderBy(desc(researchEvalRunCases.completedAt)).limit(50_000),
      db.select({
        datasetVersion: researchEvalDatasets.datasetVersion,
        maturity: researchEvalDatasets.maturity,
        total: count(),
        completed: sql<number>`sum(case when ${researchEvalRuns.status} = 'completed' then 1 else 0 end)`,
        failed: sql<number>`sum(case when ${researchEvalRuns.status} in ('failed','stale') then 1 else 0 end)`
      }).from(researchEvalRuns).innerJoin(researchEvalDatasets, and(
        eq(researchEvalDatasets.id, researchEvalRuns.datasetId),
        eq(researchEvalDatasets.projectId, researchEvalRuns.projectId)
      )).where(gte(researchEvalRuns.createdAt, evalSince))
        .groupBy(researchEvalDatasets.datasetVersion, researchEvalDatasets.maturity)
        .orderBy(desc(count())),
      db.select({
        evaluatorType: researchEvalMetrics.evaluatorType,
        metricName: researchEvalMetrics.metricName,
        definitionHash: researchEvalMetrics.definitionHash,
        direction: researchEvalMetrics.direction,
        threshold: researchEvalMetrics.threshold,
        total: count(),
        passed: sql<number>`sum(case when ${researchEvalMetrics.passed} = true then 1 else 0 end)`,
        averageValue: avg(researchEvalMetrics.value)
      }).from(researchEvalMetrics).innerJoin(researchEvalRuns, and(
        eq(researchEvalRuns.id, researchEvalMetrics.evalRunId),
        eq(researchEvalRuns.projectId, researchEvalMetrics.projectId)
      )).where(gte(researchEvalRuns.createdAt, evalSince))
        .groupBy(
          researchEvalMetrics.evaluatorType,
          researchEvalMetrics.metricName,
          researchEvalMetrics.definitionHash,
          researchEvalMetrics.direction,
          researchEvalMetrics.threshold
        ).orderBy(desc(count())).limit(100),
      db.select({ scope: researchEvalCaseTraces.traceScope, total: count() })
        .from(researchEvalCaseTraces).innerJoin(researchEvalRuns, and(
          eq(researchEvalRuns.id, researchEvalCaseTraces.evalRunId),
          eq(researchEvalRuns.projectId, researchEvalCaseTraces.projectId)
        )).where(gte(researchEvalRuns.createdAt, evalSince))
        .groupBy(researchEvalCaseTraces.traceScope),
      db.select({ status: researchEvalJudgePairs.status, total: count() })
        .from(researchEvalJudgePairs).innerJoin(researchEvalRuns, and(
          eq(researchEvalRuns.id, researchEvalJudgePairs.evalRunId),
          eq(researchEvalRuns.projectId, researchEvalJudgePairs.projectId)
        )).where(gte(researchEvalRuns.createdAt, evalSince))
        .groupBy(researchEvalJudgePairs.status)
    ]);

    const circuitHistory = await db
      .select({
        id: llmCircuitEvents.id,
        model: llmCircuitEvents.modelName,
        eventType: llmCircuitEvents.eventType,
        consecutiveFailures: llmCircuitEvents.consecutiveFailures,
        reasonCategory: llmCircuitEvents.reasonCategory,
        createdAt: llmCircuitEvents.createdAt
      })
      .from(llmCircuitEvents)
      .where(gte(llmCircuitEvents.createdAt, since))
      .orderBy(desc(llmCircuitEvents.createdAt))
      .limit(50);

    const num = (value: unknown) => Math.round(Number(value ?? 0));
    const ratio = (part: number, total: number) => total > 0 ? Math.round(part / total * 1000) / 10 : 0;
    const overallCache = cacheUsageSnapshot(num(overall?.inputTokens), num(overall?.cacheReadTokens));
    const evalRuns = evalRunRows[0];
    const evalCases = evalCaseRows[0];
    const evalRunTotal = evalRuns?.total ?? 0;
    const evalCaseTotal = evalCases?.total ?? 0;
    const traceCounts = new Map(evalTraceRows.map((row) => [row.scope, row.total]));
    const pairCounts = new Map(evalJudgePairRows.map((row) => [row.status, row.total]));
    const evalLatencies = evalLatencySamples.map((row) => row.latencyMs);
    const costsByModel = new Map<string | null, CostCurrencyRow[]>();
    for (const row of byModelCostRows) {
      const rows = costsByModel.get(row.model) ?? [];
      rows.push(row);
      costsByModel.set(row.model, rows);
    }
    return {
      overall: {
        total: overall?.total ?? 0,
        success: num(overall?.success),
        failed: num(overall?.failed),
        rejected: num(overall?.rejected),
        avgLatencyMs: num(overall?.avgLatency),
        avgFirstTokenMs: num(overall?.avgFirstToken),
        p95LatencyMs: percentile(latencySamples.map((row) => row.latencyMs), 0.95),
        p95FirstTokenMs: percentile(latencySamples.flatMap((row) => row.firstTokenMs == null ? [] : [row.firstTokenMs]), 0.95),
        metricSampleSize: latencySamples.length,
        avgChars: num(overall?.avgChars),
        withKnowledge: num(overall?.withKnowledge),
        withWeb: num(overall?.withWeb),
        withTools: num(overall?.withTools)
        ,inputTokens: num(overall?.inputTokens)
        ,outputTokens: num(overall?.outputTokens)
        ,reasoningTokens: num(overall?.reasoningTokens)
        ,cacheReadTokens: overallCache.cacheHitTokens
        ,cacheMissTokens: overallCache.cacheMissTokens
        ,cacheHitRate: overallCache.cacheHitRate
        ,costs: summarizeCostRowsByCurrency(overallCostRows)
      },
      byFeature: byFeature.map((row) => ({ feature: row.feature, total: row.total, avgLatencyMs: num(row.avgLatency) })),
      byModel: byModel.map((row) => {
        const cache = cacheUsageSnapshot(num(row.inputTokens), num(row.cacheReadTokens));
        return {
          model: row.model ?? "未记录模型",
          total: row.total,
          success: num(row.success),
          failed: num(row.failed),
          avgLatencyMs: num(row.avgLatency),
          avgFirstTokenMs: num(row.avgFirstToken),
          inputTokens: cache.inputTokens,
          outputTokens: num(row.outputTokens),
          cacheReadTokens: cache.cacheHitTokens,
          cacheMissTokens: cache.cacheMissTokens,
          cacheHitRate: cache.cacheHitRate,
          costs: summarizeCostRowsByCurrency(costsByModel.get(row.model) ?? [])
        };
      }),
      breakers: breakerDetail(),
      circuitHistory,
      byDay: fillDailySeries(
        byDay.map((row) => ({ day: String(row.day), total: row.total, failed: num(row.failed) })),
        7,
        (day) => ({ day, total: 0, failed: 0 }),
        now
      ),
      recentFailures,
      slowest,
      researchEvals: {
        windowDays: 30,
        disclaimer: "仅汇总服务端评测账本，不代表专家金标、真实外部 Judge 或模型质量已验收。",
        runs: {
          total: evalRunTotal,
          queued: num(evalRuns?.queued),
          running: num(evalRuns?.running),
          completed: num(evalRuns?.completed),
          failed: num(evalRuns?.failed),
          cancelled: num(evalRuns?.cancelled),
          stale: num(evalRuns?.stale),
          completionRate: ratio(num(evalRuns?.completed), evalRunTotal)
        },
        cases: {
          total: evalCaseTotal,
          passed: num(evalCases?.passed),
          failed: num(evalCases?.failed),
          error: num(evalCases?.error),
          cancelled: num(evalCases?.cancelled),
          stale: num(evalCases?.stale),
          traceVerified: num(evalCases?.traceVerified),
          judgePairVerified: num(evalCases?.judgePairVerified),
          passRate: ratio(num(evalCases?.passed), evalCaseTotal),
          traceCoverageRate: ratio(num(evalCases?.traceVerified), evalCaseTotal),
          latencySampleSize: evalLatencies.length,
          p50LatencyMs: percentile(evalLatencies, 0.5),
          p90LatencyMs: percentile(evalLatencies, 0.9),
          p95LatencyMs: percentile(evalLatencies, 0.95)
        },
        usage: {
          candidateCalls: num(evalRuns?.candidateCalls),
          judgeCalls: num(evalRuns?.judgeCalls),
          inputTokens: num(evalRuns?.inputTokens),
          outputTokens: num(evalRuns?.outputTokens),
          costMicros: num(evalRuns?.costMicros),
          activeWallTimeMs: num(evalRuns?.activeWallTimeMs)
        },
        traceScopes: {
          agentBinding: traceCounts.get("agent_binding") ?? 0,
          productLineage: traceCounts.get("product_lineage") ?? 0
        },
        judgePairs: {
          total: [...pairCounts.values()].reduce((sum, value) => sum + value, 0),
          pending: pairCounts.get("pending") ?? 0,
          agreed: pairCounts.get("agreed") ?? 0,
          conflict: pairCounts.get("conflict") ?? 0,
          error: pairCounts.get("error") ?? 0,
          stale: pairCounts.get("stale") ?? 0
        },
        datasets: evalDatasetRows.map((row) => ({
          datasetVersion: row.datasetVersion,
          maturity: row.maturity,
          total: row.total,
          completed: num(row.completed),
          failed: num(row.failed)
        })),
        metrics: evalMetricRows.map((row) => ({
          evaluatorType: row.evaluatorType,
          metricName: row.metricName,
          definitionHash: row.definitionHash,
          direction: row.direction,
          threshold: Number(row.threshold),
          averageValue: Number(row.averageValue ?? 0),
          total: row.total,
          passed: num(row.passed),
          passRate: ratio(num(row.passed), row.total)
        }))
      }
    };
  }),
  summary: adminProcedure.query(async () => {
    const [
      userCount,
      resourceCount,
      eventCount,
      expertCount,
      pendingResourceRows
    ] = await Promise.all([
      // 用户总数口径统一为 local_users（本平台注册账号），与用户中心页保持一致，
      // 避免同一个「用户总数」在两个页面对不上
      countRows(localUsers),
      countRows(resources),
      countRows(events),
      countRows(experts),
      db.select({ value: count() }).from(resources).where(eq(resources.status, "pending"))
    ]);

    // 数据库版本与运行状态不再写死：真的执行一次 SELECT version()，
    // 查得到就是运行中，查不到（连接断了）状态就是 down——避免库挂了页面还显示「运行中」
    const version = await dbServerVersion();
    const database = version ? `MySQL ${version}` : "未知";
    const status: "running" | "down" = version ? "running" : "down";

    return {
      users: userCount,
      resources: resourceCount,
      events: eventCount,
      experts: expertCount,
      pendingResources: pendingResourceRows[0]?.value ?? 0,
      database,
      status
    };
  }),

  /**
   * 管理端概览的图表与待办数据。
   *
   * 为什么加这个接口：概览页的「学科资源分布」原先是写死的一行文字
   * （工学 22% · 医学 18% …），「最新快捷事项」的条目和时间也是编的（"30分钟前"）。
   * 管理员看到的数字和库里对不上，就是从这里来的。
   *
   * 学科分布取自 resources 表本身，而不是 trends 里的 browseRecords 分组——
   * 浏览记录只反映有人点过的资源，样本极少；「资源分布」问的是馆藏结构，
   * 应该按资源表全量统计。
   */
  overview: adminProcedure.query(async () => {
    const [subjectRows, allSubjectRows, pubRows, appRows, reviewRows, resourceRows, feedbackRows] = await Promise.all([
      db.select({ subject: resources.subject, value: count() })
        .from(resources).groupBy(resources.subject).orderBy(desc(count())).limit(8),
      // 全量分组：占比的分母必须是资源表全量，而不是 Top 8 之和——
      // 否则前 8 类的百分比加起来永远是 100%，掩盖了长尾的存在
      db.select({ subject: resources.subject, value: count() }).from(resources).groupBy(resources.subject),
      // 注意：这张表的时间列叫 submitted_at，不是 created_at
      db.select({ value: count(), latest: sql<string | null>`max(${userPublications.submittedAt})` })
        .from(userPublications).where(eq(userPublications.status, "pending")),
      db.select({ value: count(), latest: sql<string | null>`max(${expertApplications.createdAt})` })
        .from(expertApplications).where(eq(expertApplications.status, "pending")),
      db.select({ value: count(), latest: sql<string | null>`max(${journalReviews.createdAt})` })
        .from(journalReviews).where(eq(journalReviews.status, "pending")),
      db.select({ value: count(), latest: sql<string | null>`max(${resources.createdAt})` })
        .from(resources).where(eq(resources.status, "pending")),
      db.select({ value: count(), latest: sql<string | null>`max(${feedbacks.createdAt})` })
        .from(feedbacks).where(eq(feedbacks.status, "pending"))
    ]);

    const totalSubject = allSubjectRows.reduce((sum, row) => sum + row.value, 0);
    const shownValue = subjectRows.reduce((sum, row) => sum + row.value, 0);
    const pick = (rows: { value: number; latest: string | null }[]) => ({
      count: rows[0]?.value ?? 0,
      latest: rows[0]?.latest ? new Date(rows[0].latest).toISOString() : null
    });

    return {
      // 学科分布：给出真实条数与占比，前端不再自己编百分比
      subjects: subjectRows.map((row) => ({
        subject: row.subject,
        value: row.value,
        percent: totalSubject > 0 ? Math.round((row.value / totalSubject) * 1000) / 10 : 0
      })),
      // 长尾汇总：Top 8 之外还有多少类、多少条，前端加一行「其余 N 类 · M 条」
      subjectsTotal: totalSubject,
      othersCategories: Math.max(0, allSubjectRows.length - subjectRows.length),
      othersValue: Math.max(0, totalSubject - shownValue),
      // 待办：每一项都带真实条数与最近一条的时间，前端据此算「多久之前」
      pending: [
        { key: "publications", label: "学术成果待审核", module: "成果管理", to: "/admin/publications", ...pick(pubRows) },
        { key: "experts", label: "专家认证材料待审核", module: "专家管理", to: "/admin/experts", ...pick(appRows) },
        { key: "journalReviews", label: "期刊评价待审核", module: "期刊评价", to: "/admin/journal-reviews", ...pick(reviewRows) },
        { key: "resources", label: "资源待审核", module: "资源管理", to: "/admin/resources", ...pick(resourceRows) },
        { key: "feedbacks", label: "用户反馈待处理", module: "反馈管理", to: "/admin/feedback", ...pick(feedbackRows) }
      ]
    };
  }),
  userCenter: adminProcedure.query(async () => {
    const now = new Date();
    const sevenDaysAgo = shanghaiDayStart(6, now);
    const thirtyDaysAgo = shanghaiDayStart(29, now);
    // 活跃用户不能等于总用户数（那是恒真指标，没有信息量）：
    // 口径定为「近 30 天有过提问或浏览行为」的去重用户数，两张行为表取并集
    const activeUsers = await activeUserCount(thirtyDaysAgo);
    const [
      totalUsers,
      recentUserRows,
      roleRows,
      researchRows,
      favoriteCount,
      registrationCount,
      feedbackCount,
      consultationCount,
      pendingPublicationRows,
      pendingApplicationRows,
      pendingReviewRows,
      pendingResourceRows,
      pendingFeedbackRows
    ] = await Promise.all([
      countRows(localUsers),
      db.select({ value: count() }).from(localUsers).where(gte(localUsers.createdAt, sevenDaysAgo)),
      db.select({ role: localUsers.role, value: count() }).from(localUsers).groupBy(localUsers.role),
      db.select({ researchField: userProfiles.researchField, value: count() }).from(userProfiles).groupBy(userProfiles.researchField).orderBy(desc(count())),
      countRows(resourceFavorites),
      countRows(registrations),
      countRows(feedbacks),
      db.select({ value: sql<number>`count(distinct ${chatMessages.sessionId})` }).from(chatMessages)
        .where(sql`${chatMessages.sessionId} like 'expert-%'`),
      db.select({ value: count() }).from(userPublications).where(eq(userPublications.status, "pending")),
      db.select({ value: count() }).from(expertApplications).where(eq(expertApplications.status, "pending")),
      db.select({ value: count() }).from(journalReviews).where(eq(journalReviews.status, "pending")),
      db.select({ value: count() }).from(resources).where(eq(resources.status, "pending")),
      db.select({ value: count() }).from(feedbacks).where(eq(feedbacks.status, "pending"))
    ]);

    // 研究领域分布：不再丢弃 null（未填写的用户也是分母的一部分），
    // 归入「未填写」并返回全量 total，前端算占比时分母才是真实人数
    const fieldMap = new Map<string, number>();
    for (const row of researchRows) {
      const key = row.researchField ?? "未填写";
      fieldMap.set(key, (fieldMap.get(key) ?? 0) + row.value);
    }
    const researchFields = [...fieldMap.entries()]
      .map(([researchField, value]) => ({ researchField, value }))
      .sort((a, b) => b.value - a.value);
    const shownResearchFields = researchFields.slice(0, 8);
    const researchFieldsTotal = researchFields.reduce((sum, row) => sum + row.value, 0);
    const shownResearchFieldsValue = shownResearchFields.reduce((sum, row) => sum + row.value, 0);

    return {
      totalUsers,
      activeUsers,
      recentUsers: recentUserRows[0]?.value ?? 0,
      pendingItems: (pendingPublicationRows[0]?.value ?? 0)
        + (pendingApplicationRows[0]?.value ?? 0)
        + (pendingReviewRows[0]?.value ?? 0)
        + (pendingResourceRows[0]?.value ?? 0)
        + (pendingFeedbackRows[0]?.value ?? 0),
      roles: roleRows,
      researchFields: shownResearchFields,
      researchFieldsTotal,
      researchFieldsOthersCategories: Math.max(0, researchFields.length - shownResearchFields.length),
      researchFieldsOthersValue: Math.max(0, researchFieldsTotal - shownResearchFieldsValue),
      activity: {
        favorites: favoriteCount,
        registrations: registrationCount,
        feedbacks: feedbackCount,
        consultations: consultationCount[0]?.value ?? 0
      }
    };
  })
});
