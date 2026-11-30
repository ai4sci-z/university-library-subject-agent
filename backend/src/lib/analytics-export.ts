import { createCsv } from "./csv.js";

export interface AnalyticsExportData {
  window: { from: string; to: string; days: number; timezone: string };
  metric: "usage" | "tasks";
  additions: { registeredUsers: number; resources: number };
  days: { day: string; visits: number; questions: number; favorites: number; tasks: number }[];
  bySubject: { subject: string; value: number }[];
}

export function buildAnalyticsExport(data: AnalyticsExportData, format: "json" | "csv", exportedAt = new Date()) {
  const sum = (key: "visits" | "questions" | "favorites" | "tasks") => data.days.reduce((total, day) => total + day[key], 0);
  const payload = {
    schemaVersion: 1,
    kind: "analytics-basic-result",
    exportedAt: exportedAt.toISOString(),
    source: "analytics.trends",
    dataScope: { from: data.window.from, to: data.window.to, periodDays: data.window.days, timezone: data.window.timezone },
    metric: data.metric,
    summary: {
      visits: sum("visits"), questions: sum("questions"), favorites: sum("favorites"), tasks: sum("tasks"),
      interactions: sum("visits") + sum("questions") + sum("favorites"),
      registeredUsers: data.additions.registeredUsers, addedResources: data.additions.resources
    },
    trends: data.days,
    subjectRanking: data.bySubject
  };
  const rows: unknown[][] = [];
  const metadata = [payload.source, payload.exportedAt, data.window.from, data.window.to, data.window.days, data.window.timezone, data.metric];
  for (const [metric, value] of Object.entries(payload.summary)) rows.push(["summary", metric, "", "", value, ...metadata]);
  for (const day of payload.trends) {
    for (const metric of ["visits", "questions", "favorites", "tasks"] as const) {
      rows.push(["trend", metric, day.day, "", day[metric], ...metadata]);
    }
  }
  for (const item of payload.subjectRanking) rows.push(["subject_ranking", "visits", "", item.subject, item.value, ...metadata]);
  return {
    filename: `admin-analytics-basic-result.${format}`,
    contentType: format === "json" ? "application/json;charset=utf-8" : "text/csv;charset=utf-8",
    body: format === "json" ? `${JSON.stringify(payload, null, 2)}\n` : createCsv(
      ["section", "metric", "day", "subject", "value", "source", "exported_at", "from", "to", "period_days", "timezone", "selected_metric"], rows
    ),
    rowCount: rows.length,
    exportedAt: payload.exportedAt
  };
}
