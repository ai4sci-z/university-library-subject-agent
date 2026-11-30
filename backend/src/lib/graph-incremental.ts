import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

export interface GraphSnapshotNode {
  key: string;
  label: string;
  subject: string | null;
  summary: string | null;
  weight: number;
  year: number | null;
  degree: number;
  weightedDegree: number;
  meta: Record<string, unknown>;
}

export interface GraphSnapshotEdge {
  key: string;
  srcKey: string;
  dstKey: string;
  edgeType: string;
  weight: number;
  confidence: string;
  evidenceType: string;
  evidenceId: string | null;
  evidenceText: string | null;
}

export interface GraphSnapshot { nodes: GraphSnapshotNode[]; edges: GraphSnapshotEdge[] }
export interface GraphChangeSet {
  nodes: { added: number; updated: number; deleted: number };
  edges: { added: number; updated: number; deleted: number };
  changed: boolean;
}

export interface GraphUpdateReport {
  schemaVersion: "graph-update-v1";
  /** Total rows in each source table, before the existing eligibility filters. */
  sourceCounts: Record<string, number>;
  /** Eligible business rows, excluding derived nodes and reverse storage edges. */
  processedCount: number;
  failedCount: number;
  /** Each check's count is the number of violations, never source text. */
  validation: { valid: boolean; checks: Array<{ key: string; passed: boolean; count: number }> };
  /** Nodes and forward logical relationships, not rewritten or reverse storage rows. */
  changes: GraphChangeSet;
}

const reportCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sourceCountsSchema = z.object({
  experts: reportCount, subject_databases: reportCount, resources: reportCount,
  events: reportCount, frontier_news: reportCount
});
const validationKeys = ["unique_nodes", "unique_relationships", "relationship_endpoints", "node_labels",
  "relationship_labels", "finite_node_values", "finite_relationship_values"] as const;
const failureReportSchema = z.object({
  schemaVersion: z.literal("graph-validation-failure-v1"),
  sourceCounts: sourceCountsSchema,
  processedCount: reportCount.nullable(),
  /** Number of failed check categories, not source rows or summed per-check violations. */
  violationCount: reportCount,
  validation: z.object({ valid: z.literal(false), checks: z.array(z.object({
    key: z.enum(validationKeys), passed: z.boolean(), count: reportCount
  })).length(validationKeys.length) })
}).refine((report) => {
  const total = Object.values(report.sourceCounts).reduce((sum, count) => sum + count, 0);
  const checks = report.validation.checks;
  return Number.isSafeInteger(total) && (report.processedCount === null || report.processedCount <= total)
    && new Set(checks.map((check) => check.key)).size === validationKeys.length
    && checks.every((check) => check.passed === (check.count === 0))
    && report.violationCount > 0 && report.violationCount === checks.filter((check) => !check.passed).length;
});

/** Numeric diagnostics only. violationCount counts failed checks, never failed business rows. */
export type GraphValidationFailureReport = z.infer<typeof failureReportSchema>;

export function parseGraphValidationFailureReport(value: unknown): GraphValidationFailureReport | null {
  const parsed = failureReportSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const buildErrors = {
  GRAPH_BUILD_BUSY: "已有构建任务在进行中，请稍后再试",
  GRAPH_BUILD_INTERRUPTED: "图谱构建已中断，请重新执行",
  GRAPH_BUILD_STALE: "图谱构建状态或基线已变化，请重新执行",
  GRAPH_BUILD_ACTOR_UNAVAILABLE: "任务执行账号已不具备管理员权限",
  GRAPH_BUILD_EXECUTION_TIMEOUT: "图谱构建已超过执行时限",
  GRAPH_BUILD_LEASE_LOST: "图谱构建已取消或执行租约失效",
  GRAPH_VALIDATION_FAILED: "图谱数据校验失败，请检查来源数据",
  GRAPH_BUILD_STORAGE: "图谱存储操作失败，请稍后再试",
  GRAPH_BUILD_FAILED: "图谱构建失败，请稍后再试"
} as const;

export class GraphBuildError extends Error {
  readonly failureReport?: GraphValidationFailureReport;

  constructor(readonly code: keyof typeof buildErrors, failureReport?: unknown) {
    super(buildErrors[code]);
    this.name = "GraphBuildError";
    if (code === "GRAPH_VALIDATION_FAILED") this.failureReport = parseGraphValidationFailureReport(failureReport) ?? undefined;
  }
}

/** Only our own fixed codes/messages can reach callers or the build ledger. */
export function safeGraphBuildError(error: unknown): GraphBuildError {
  if (error instanceof GraphBuildError && Object.hasOwn(buildErrors, error.code)) return new GraphBuildError(error.code, error.failureReport);
  return new GraphBuildError("GRAPH_BUILD_FAILED");
}

/** Translate trusted control errors only at callback boundaries, never raw storage errors. */
export async function runGraphBuildCallback<T>(callback: () => Promise<T>): Promise<T> {
  try { return await callback(); }
  catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === "FORBIDDEN") throw new GraphBuildError("GRAPH_BUILD_ACTOR_UNAVAILABLE");
      if (error.code === "TIMEOUT") throw new GraphBuildError("GRAPH_BUILD_EXECUTION_TIMEOUT");
      if (error.code === "CONFLICT") throw new GraphBuildError("GRAPH_BUILD_LEASE_LOST");
    }
    throw safeGraphBuildError(error);
  }
}

export function validateGraphSnapshot(snapshot: GraphSnapshot): GraphUpdateReport["validation"] {
  const keys = new Set(snapshot.nodes.map((node) => node.key));
  const edgeKeys = new Set(snapshot.edges.map((edge) => edge.key));
  const nonempty = (value: string) => typeof value === "string" && value.trim().length > 0;
  const violations = {
    unique_nodes: snapshot.nodes.length - keys.size,
    unique_relationships: snapshot.edges.length - edgeKeys.size,
    relationship_endpoints: snapshot.edges.filter((edge) => !keys.has(edge.srcKey) || !keys.has(edge.dstKey) || edge.srcKey === edge.dstKey).length,
    node_labels: snapshot.nodes.filter((node) => !nonempty(node.key) || !nonempty(node.label)).length,
    relationship_labels: snapshot.edges.filter((edge) => !nonempty(edge.key) || !nonempty(edge.edgeType) || !nonempty(edge.evidenceType)).length,
    finite_node_values: snapshot.nodes.filter((node) => ![node.weight, node.degree, node.weightedDegree, ...(node.year === null ? [] : [node.year])].every(Number.isFinite)).length,
    finite_relationship_values: snapshot.edges.filter((edge) => !Number.isFinite(edge.weight) || !nonempty(edge.confidence) || !Number.isFinite(Number(edge.confidence)) || Number(edge.confidence) < 0 || Number(edge.confidence) > 1).length
  };
  const checks = Object.entries(violations).map(([key, count]) => ({ key, passed: count === 0, count }));
  return { valid: checks.every((check) => check.passed), checks };
}

export function createGraphUpdateReport(before: GraphSnapshot, after: GraphSnapshot, sourceCounts: Record<string, number>, processedCount: number): GraphUpdateReport {
  const counts = sourceCountsSchema.safeParse(sourceCounts);
  const total = counts.success ? Object.values(counts.data).reduce((sum, count) => sum + count, 0) : NaN;
  if (!counts.success || !Number.isSafeInteger(total) || !Number.isSafeInteger(processedCount) || processedCount < 0 || processedCount > total) {
    throw new GraphBuildError("GRAPH_VALIDATION_FAILED");
  }
  const validation = validateGraphSnapshot(after);
  if (!validation.valid) {
    throw new GraphBuildError("GRAPH_VALIDATION_FAILED", {
      schemaVersion: "graph-validation-failure-v1", sourceCounts: counts.data, processedCount,
      violationCount: validation.checks.filter((check) => !check.passed).length, validation
    });
  }
  return { schemaVersion: "graph-update-v1", sourceCounts: counts.data, processedCount, failedCount: 0, validation, changes: diffGraphSnapshots(before, after) };
}

interface GraphLockConnection {
  query(statement: string, values?: unknown[]): Promise<unknown>;
  release(): void;
  destroy(): void;
}

export function graphBuildLockName(database: string): string {
  return `graph_build:${createHash("sha256").update(database).digest("hex").slice(0, 48)}`;
}

/** The connection must remain dedicated until every build stage has finished. */
export async function withGraphBuildLock<T>(connection: GraphLockConnection, run: (lockName: string) => Promise<T>): Promise<T> {
  let reusable = false;
  let locked = false;
  let lockName = "";
  try {
    const [databaseRows] = await connection.query("SELECT DATABASE() AS database_name") as [{ database_name: string }[], unknown];
    if (!databaseRows[0]?.database_name) throw new GraphBuildError("GRAPH_BUILD_STORAGE");
    lockName = graphBuildLockName(databaseRows[0].database_name);
    const [lockRows] = await connection.query("SELECT GET_LOCK(?, 0) AS acquired", [lockName]) as [{ acquired: number | null }[], unknown];
    locked = Number(lockRows[0]?.acquired) === 1;
    if (!locked) {
      reusable = lockRows[0]?.acquired === 0;
      throw new GraphBuildError(reusable ? "GRAPH_BUILD_BUSY" : "GRAPH_BUILD_STORAGE");
    }
    return await run(lockName);
  } finally {
    if (locked) {
      try {
        const [rows] = await connection.query("SELECT RELEASE_LOCK(?) AS released", [lockName]) as [{ released: number | null }[], unknown];
        reusable = rows[0]?.released === 1;
      } catch { reusable = false; }
    }
    if (reusable) connection.release();
    else connection.destroy();
  }
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

function signature(value: unknown): string { return JSON.stringify(stableValue(value)); }

/** 只包含业务语义字段，不含数据库 id、communityId、createdAt 等版本派生字段。 */
export function fingerprintGraphSnapshot(snapshot: GraphSnapshot): string {
  const normalized = {
    nodes: [...snapshot.nodes].sort((a, b) => a.key.localeCompare(b.key)).map(stableValue),
    edges: [...snapshot.edges].sort((a, b) => a.key.localeCompare(b.key)).map(stableValue)
  };
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function diffItems<T extends { key: string }>(before: T[], after: T[]) {
  const previous = new Map(before.map((item) => [item.key, signature(item)]));
  const next = new Map(after.map((item) => [item.key, signature(item)]));
  let added = 0, updated = 0, deleted = 0;
  for (const [key, value] of next) {
    if (!previous.has(key)) added += 1;
    else if (previous.get(key) !== value) updated += 1;
  }
  for (const key of previous.keys()) if (!next.has(key)) deleted += 1;
  return { added, updated, deleted };
}

export function diffGraphSnapshots(before: GraphSnapshot, after: GraphSnapshot): GraphChangeSet {
  const nodes = diffItems(before.nodes, after.nodes);
  const edges = diffItems(before.edges, after.edges);
  return {
    nodes, edges,
    changed: nodes.added + nodes.updated + nodes.deleted + edges.added + edges.updated + edges.deleted > 0
  };
}

/**
 * 影子版本生命周期：只有 write→derive→activate 全部成功才可见；任一步失败都会尽力同时记失败和清残留。
 * 激活后的历史保留清理不属于此生命周期，清理失败绝不能反向摧毁已经 active 的新版本。
 */
export async function runShadowVersionLifecycle<T>(stages: {
  write: () => Promise<void>;
  derive: () => Promise<T>;
  activate: (derived: T) => Promise<void>;
  markFailed: (error: unknown) => Promise<void>;
  cleanupFailed: () => Promise<void>;
}): Promise<T> {
  try {
    await stages.write();
    const derived = await stages.derive();
    await stages.activate(derived);
    return derived;
  } catch (error) {
    await Promise.allSettled([stages.markFailed(error), stages.cleanupFailed()]);
    throw error;
  }
}

/** 采集发生在构建台账创建之后；失败必须先落 failed 状态再把原错误抛给调用方。 */
export async function runObservableCollection<T>(collect: () => Promise<T>, markFailed: (error: unknown) => Promise<void>): Promise<T> {
  try { return await collect(); }
  catch (error) {
    await markFailed(error).catch(() => undefined);
    throw error;
  }
}
