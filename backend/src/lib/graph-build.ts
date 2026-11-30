// 知识图谱构建流水线（一期）。
//
// 原则：
// 1. 全部实体来自业务表真实数据，不造节点；
// 2. 确定性关系（字段精确对应）置信度 1.00；字符串匹配推断的关系必须降置信度并留证据原文；
//    匹配有歧义（同名多专家又无法佐证）时**宁可不建边**——错边比缺边伤害大得多；
// 3. 版本化：写入新 graph_version，全部成功后原子切换 active，失败版本清除，线上永不读到半成品；
// 4. 幂等：重复运行产生新版本并替换旧版本，节点/边数一致。
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { db, pool } from "../db/client.js";
import * as schema from "../db/schema.js";
import {
  events, experts, frontierNews, graphBuilds, graphCommunities, graphEdges, graphNodes, resources, subjectDatabases
} from "../db/schema.js";
import { discoverAndPersistCommunities } from "./graph-community.js";
import { createGraphUpdateReport, fingerprintGraphSnapshot, GraphBuildError, runGraphBuildCallback, safeGraphBuildError, withGraphBuildLock, type GraphChangeSet, type GraphSnapshot, type GraphUpdateReport } from "./graph-incremental.js";

export type { GraphUpdateReport, GraphValidationFailureReport } from "./graph-incremental.js";
export { parseGraphValidationFailureReport } from "./graph-incremental.js";
export type GraphBuildTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export interface GraphBuildControl {
  onStarted?: (attempt: { id: number; version: number }) => Promise<void>;
  onCommit?: (tx: GraphBuildTransaction, result: GraphBuildResult) => Promise<void>;
}
type BuildDatabase = Pick<typeof db, "select" | "insert" | "update" | "delete" | "transaction" | "execute">;
export type GraphSourceReader = Pick<typeof db, "select">;

// ── 纯函数（单测覆盖）──────────────────────────────────────────

/** 实体标签规范化：NFC、去首尾/连续空白。检索与去重都用它 */
export function normalizeLabel(raw: string): string {
  return raw.normalize("NFC").replace(/\s+/g, " ").trim();
}

/** 资源作者字段拆分：'张三, 李四 等' → ['张三','李四']。逗号/顿号/分号分隔，去'等'后缀 */
export function splitAuthors(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .replace(/[等\s]+$/g, "")
    .split(/[,，、;；]/)
    .map((part) => normalizeLabel(part))
    .filter((part) => part.length >= 2 && part.length <= 30);
}

/** 主办方字段取机构名：'北京大学·图书馆' 取前段；无分隔符则整串 */
export function organizerInstitution(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const first = normalizeLabel(raw.split(/[·•]/)[0] ?? "");
  return first.length >= 2 && first.length <= 60 ? first : null;
}

export interface PendingNode {
  key: string;                 // `${nodeType}:${entityId}`
  nodeType: string;
  entityId: string;
  label: string;
  subject: string | null;
  summary: string | null;
  weight: number;
  year: number | null;
  meta: Record<string, unknown>;
}

export interface PendingEdge {
  srcKey: string;
  dstKey: string;
  edgeType: string;
  weight: number;
  confidence: string;          // decimal 字符串
  evidenceType: string;
  evidenceId: string | null;
  evidenceText: string | null;
}

export interface BuildStats {
  nodesByType: Record<string, number>;
  edgesByType: Record<string, number>;
  authorMatched: number;
  authorAmbiguous: number;
  authorUnmatched: number;
  organizerMatched: number;
  organizerUnmatched: number;
}

// ── 主流程 ────────────────────────────────────────────────────

interface CollectedGraph {
  nodes: PendingNode[];
  edges: PendingEdge[];
  stats: BuildStats;
  sourceCounts: Record<string, number>;
  processedCount: number;
}
export interface GraphBuildResult {
  status: "active" | "noop";
  version: number;
  attemptVersion: number;
  nodeCount: number;
  edgeCount: number;
  stats: BuildStats;
  changeSet?: GraphChangeSet;
  fingerprint: string;
  updateReport: GraphUpdateReport;
}

interface BuildAttempt { id: number; version: number; mode: "full" | "incremental"; baseVersion: number | null }

/** Called only while holding the database-wide build lock, including crash recovery. */
async function startBuildAttempt(database: BuildDatabase, mode: BuildAttempt["mode"], triggeredBy: number | undefined): Promise<BuildAttempt> {
  return database.transaction(async (tx) => {
    await tx.update(graphBuilds).set({ status: "failed", error: "GRAPH_BUILD_INTERRUPTED", finishedAt: new Date() })
      .where(eq(graphBuilds.status, "building"));
    const active = await tx.select({ version: graphBuilds.version }).from(graphBuilds).where(eq(graphBuilds.status, "active")).for("update");
    if (active.length > 1) throw new GraphBuildError("GRAPH_BUILD_STALE");
    const baseVersion = active[0]?.version ?? null;
    const [latest] = await tx.select({ version: sql<number>`coalesce(max(${graphBuilds.version}), 0)` }).from(graphBuilds);
    const version = Number(latest?.version ?? 0) + 1;
    const [inserted] = await tx.insert(graphBuilds).values({ version, status: "building", triggeredBy: triggeredBy ?? null,
      stats: { buildMode: mode, baseVersion, phase: "collecting" } });
    return { id: inserted.insertId, version, mode, baseVersion };
  });
}

async function assertAttemptCanCommit(tx: GraphBuildTransaction, attempt: BuildAttempt, lockName: string): Promise<void> {
  const [ownership] = await tx.execute(sql`SELECT IS_USED_LOCK(${lockName}) = CONNECTION_ID() AS owned`);
  if (Number((ownership as unknown as { owned: number }[])[0]?.owned) !== 1) throw new GraphBuildError("GRAPH_BUILD_STALE");
  const [build] = await tx.select({ status: graphBuilds.status, version: graphBuilds.version }).from(graphBuilds)
    .where(eq(graphBuilds.id, attempt.id)).for("update");
  const active = await tx.select({ version: graphBuilds.version }).from(graphBuilds).where(eq(graphBuilds.status, "active")).for("update");
  if (build?.status !== "building" || build.version !== attempt.version || active.length > 1
    || (active[0]?.version ?? null) !== attempt.baseVersion
    || (attempt.baseVersion !== null && attempt.baseVersion >= attempt.version)) {
    throw new GraphBuildError("GRAPH_BUILD_STALE");
  }
}

/** 全量构建入口：始终产生新版本，供管理员明确要求重建时使用。 */
export async function buildGraph(triggeredBy?: number, control?: GraphBuildControl): Promise<GraphBuildResult> {
  return runGraphBuild("full", triggeredBy, control);
}

/** No changes: retain active data and record a separate noop attempt. */
export async function syncGraphIncrementally(triggeredBy?: number, control?: GraphBuildControl): Promise<GraphBuildResult> {
  return runGraphBuild("incremental", triggeredBy, control);
}

async function runGraphBuild(mode: BuildAttempt["mode"], triggeredBy?: number, control: GraphBuildControl = {}): Promise<GraphBuildResult> {
  try {
    const connection = await pool.getConnection();
    return await withGraphBuildLock(connection, async (lockName) => {
      // Losing this connection loses both the lock and every future write capability.
      const database = drizzle(connection, { schema, mode: "default" });
      const attempt = await startBuildAttempt(database, mode, triggeredBy);
      let phase = "started";
      try {
        await runGraphBuildCallback(async () => { await control.onStarted?.({ id: attempt.id, version: attempt.version }); });
        phase = "collect";
        // InnoDB fixes the RR snapshot on the first SELECT. Drizzle 0.45.2 cannot
        // combine withConsistentSnapshot and accessMode (it omits the SQL comma).
        const collected = await database.transaction((tx) => collectGraph(tx), {
          isolationLevel: "repeatable read", accessMode: "read only"
        });
        phase = "validate";
        const candidate = snapshotFromPending(collected.nodes, collected.edges);
        const current = attempt.baseVersion === null ? { nodes: [], edges: [] } : await loadVersionSnapshot(database, attempt.baseVersion);
        const updateReport = createGraphUpdateReport(current, candidate, collected.sourceCounts, collected.processedCount);
        const fingerprint = fingerprintGraphSnapshot(candidate);
        const noop = mode === "incremental" && attempt.baseVersion !== null && !updateReport.changes.changed;
        const result: GraphBuildResult = {
          status: noop ? "noop" : "active", version: noop ? attempt.baseVersion! : attempt.version,
          attemptVersion: attempt.version, nodeCount: candidate.nodes.length, edgeCount: candidate.edges.length * 2,
          stats: collected.stats, changeSet: updateReport.changes, fingerprint, updateReport
        };
        let communityCount: number | undefined;
        if (!noop) {
          phase = "write";
          await writeVersion(database, attempt.version, collected.nodes, collected.edges);
          phase = "derive";
          communityCount = (await discoverAndPersistCommunities(attempt.version, database)).length;
        }
        phase = "commit";
        await database.transaction(async (tx) => {
          await assertAttemptCanCommit(tx, attempt, lockName);
          await runGraphBuildCallback(async () => { await control.onCommit?.(tx, result); });
          await assertAttemptCanCommit(tx, attempt, lockName);
          if (!noop) await tx.update(graphBuilds).set({ status: "retired" }).where(eq(graphBuilds.status, "active"));
          await tx.update(graphBuilds).set({
            status: result.status, nodeCount: result.nodeCount, edgeCount: result.edgeCount, finishedAt: new Date(),
            stats: { ...collected.stats, buildMode: mode, baseVersion: attempt.baseVersion,
              changeSet: result.changeSet, fingerprint, updateReport, phase: result.status, communityCount }
          }).where(and(eq(graphBuilds.id, attempt.id), eq(graphBuilds.status, "building")));
        });
        invalidateGraphVersionCache();
        // Keep all ledgers/results and failed diagnostics. Only retired payloads expire.
        if (!noop) await cleanupRetiredVersions(database, attempt).catch(() => undefined);
        return result;
      } catch (error) {
        const safeError = safeGraphBuildError(error);
        await database.update(graphBuilds).set({ status: "failed", error: safeError.code, finishedAt: new Date(),
          stats: { buildMode: mode, baseVersion: attempt.baseVersion, phase: `${phase}_failed`,
            ...(safeError.failureReport ? { failureReport: safeError.failureReport } : {}) }
        }).where(and(eq(graphBuilds.id, attempt.id), eq(graphBuilds.status, "building"))).catch(() => undefined);
        // Never delete an active version if a commit succeeded but its acknowledgement was lost.
        const [failed] = await database.select({ status: graphBuilds.status }).from(graphBuilds)
          .where(eq(graphBuilds.id, attempt.id)).catch(() => []);
        if (failed?.status === "failed") {
          await database.delete(graphCommunities).where(eq(graphCommunities.graphVersion, attempt.version)).catch(() => undefined);
          await database.delete(graphEdges).where(eq(graphEdges.graphVersion, attempt.version)).catch(() => undefined);
          await database.delete(graphNodes).where(eq(graphNodes.graphVersion, attempt.version)).catch(() => undefined);
        }
        throw safeError;
      }
    });
  } catch (error) {
    throw safeGraphBuildError(error);
  }
}

async function cleanupRetiredVersions(database: BuildDatabase, attempt: BuildAttempt): Promise<void> {
  const retired = await database.select({ version: graphBuilds.version }).from(graphBuilds).where(and(
    eq(graphBuilds.status, "retired"), ne(graphBuilds.version, attempt.version),
    attempt.baseVersion === null ? undefined : ne(graphBuilds.version, attempt.baseVersion)
  ));
  if (!retired.length) return;
  const versions = retired.map((row) => row.version);
  await database.delete(graphCommunities).where(inArray(graphCommunities.graphVersion, versions));
  await database.delete(graphEdges).where(inArray(graphEdges.graphVersion, versions));
  await database.delete(graphNodes).where(inArray(graphNodes.graphVersion, versions));
}

/** Supplied readers must belong to a repeatable-read, read-only snapshot transaction. */
export async function collectGraph(reader?: GraphSourceReader): Promise<CollectedGraph> {
  if (!reader) {
    try {
      return await db.transaction((tx) => collectGraph(tx), {
        isolationLevel: "repeatable read", accessMode: "read only"
      });
    } catch (error) { throw safeGraphBuildError(error); }
  }
  const sourceCounts: Record<string, number> = {};
  for (const [key, table] of Object.entries({ experts, subject_databases: subjectDatabases, resources, events, frontier_news: frontierNews })) {
    const [row] = await reader.select({ count: sql<number>`count(*)` }).from(table);
    sourceCounts[key] = Number(row?.count ?? 0);
  }
  const nodes = new Map<string, PendingNode>();
  const edges = new Map<string, PendingEdge>();
  const stats: BuildStats = {
    nodesByType: {}, edgesByType: {},
    authorMatched: 0, authorAmbiguous: 0, authorUnmatched: 0,
    organizerMatched: 0, organizerUnmatched: 0
  };

  const addNode = (node: PendingNode) => { if (!nodes.has(node.key)) nodes.set(node.key, node); };
  const addEdge = (edge: PendingEdge) => {
    const key = `${edge.srcKey}→${edge.dstKey}:${edge.edgeType}`;
    if (!edges.has(key)) edges.set(key, edge);
  };
  const subjectKey = (subject: string) => `subject:${subject}`;
  const ensureSubject = (subject: string | null | undefined) => {
    const cleaned = subject ? normalizeLabel(subject) : "";
    if (!cleaned) return null;
    addNode({ key: subjectKey(cleaned), nodeType: "subject", entityId: cleaned, label: cleaned, subject: cleaned, summary: `${cleaned}学科总入口`, weight: 100, year: null, meta: {} });
    return subjectKey(cleaned);
  };

  // 专家（全部字段实取；研究方向与机构派生节点）
  const expertRows = await reader.select({
    id: experts.id, name: experts.name, title: experts.title, institution: experts.institution,
    subject: experts.subject, researchAreas: experts.researchAreas, influenceScore: experts.influenceScore
  }).from(experts).where(eq(experts.isActive, true)).orderBy(experts.id);
  const expertsByName = new Map<string, { id: number; subject: string; institution: string | null }[]>();
  for (const row of expertRows) {
    const key = `expert:${row.id}`;
    addNode({ key, nodeType: "expert", entityId: String(row.id), label: row.name, subject: row.subject, summary: `${row.title ?? "专家"} · ${row.institution ?? ""}`.trim(), weight: row.influenceScore ?? 0, year: null, meta: { title: row.title, institution: row.institution } });
    const sk = ensureSubject(row.subject);
    if (sk) addEdge({ srcKey: key, dstKey: sk, edgeType: "belongs_to", weight: 1, confidence: "1.00", evidenceType: "db_field", evidenceId: `experts.${row.id}.subject`, evidenceText: null });
    const name = normalizeLabel(row.name);
    const list = expertsByName.get(name) ?? [];
    list.push({ id: row.id, subject: row.subject, institution: row.institution });
    expertsByName.set(name, list);
    // 机构
    const inst = row.institution ? normalizeLabel(row.institution) : "";
    if (inst) {
      const ik = `institution:${inst}`;
      addNode({ key: ik, nodeType: "institution", entityId: inst, label: inst, subject: null, summary: null, weight: 0, year: null, meta: {} });
      addEdge({ srcKey: key, dstKey: ik, edgeType: "affiliated_with", weight: 1, confidence: "1.00", evidenceType: "db_field", evidenceId: `experts.${row.id}.institution`, evidenceText: null });
    }
    // 研究方向（JSON 数组，脏数据跳过不中断）
    const areas = Array.isArray(row.researchAreas) ? (row.researchAreas as unknown[]).filter((a): a is string => typeof a === "string") : [];
    for (const rawArea of areas.slice(0, 8)) {
      const area = normalizeLabel(rawArea);
      if (area.length < 2 || area.length > 40) continue;
      const ak = `area:${area}`;
      addNode({ key: ak, nodeType: "area", entityId: area, label: area, subject: row.subject, summary: null, weight: 0, year: null, meta: {} });
      addEdge({ srcKey: key, dstKey: ak, edgeType: "researches", weight: 1, confidence: "1.00", evidenceType: "db_field", evidenceId: `experts.${row.id}.researchAreas`, evidenceText: null });
    }
  }

  // 期刊
  const journalRows = await reader.select({ id: subjectDatabases.id, name: subjectDatabases.name, subject: subjectDatabases.subject, isCore: subjectDatabases.isCore, publisher: subjectDatabases.publisher }).from(subjectDatabases).where(eq(subjectDatabases.status, "published")).orderBy(subjectDatabases.id);
  for (const row of journalRows) {
    const key = `journal:${row.id}`;
    addNode({ key, nodeType: "journal", entityId: String(row.id), label: row.name, subject: row.subject, summary: row.publisher ?? null, weight: row.isCore ? 10 : 1, year: null, meta: { isCore: row.isCore } });
    const sk = ensureSubject(row.subject);
    if (sk) addEdge({ srcKey: key, dstKey: sk, edgeType: "belongs_to", weight: 1, confidence: "1.00", evidenceType: "db_field", evidenceId: `subject_databases.${row.id}.subject`, evidenceText: null });
  }

  // 已发布资源（作者推断 + 标签→方向）
  const areaLabels = new Set([...nodes.values()].filter((n) => n.nodeType === "area").map((n) => n.entityId));
  const resourceRows = await reader.select({
    id: resources.id, title: resources.title, subject: resources.subject, author: resources.author,
    tags: resources.tags, year: resources.publicationYear, citations: resources.citations, status: resources.status
  }).from(resources).where(eq(resources.status, "published")).orderBy(resources.id);
  for (const row of resourceRows) {
    const key = `resource:${row.id}`;
    addNode({ key, nodeType: "resource", entityId: String(row.id), label: row.title, subject: row.subject, summary: row.author ?? null, weight: row.citations ?? 0, year: row.year ?? null, meta: { author: row.author } });
    const sk = ensureSubject(row.subject);
    if (sk) addEdge({ srcKey: key, dstKey: sk, edgeType: "belongs_to", weight: 1, confidence: "1.00", evidenceType: "db_field", evidenceId: `resources.${row.id}.subject`, evidenceText: null });
    // 作者→专家：精确名匹配；同名多专家时用同学科唯一佐证，仍歧义则放弃（记入统计）
    for (const author of splitAuthors(row.author)) {
      const candidates = expertsByName.get(author) ?? [];
      let matched: { id: number } | null = null;
      if (candidates.length === 1) matched = candidates[0];
      else if (candidates.length > 1) {
        const sameSubject = candidates.filter((c) => c.subject === row.subject);
        if (sameSubject.length === 1) matched = sameSubject[0];
        else { stats.authorAmbiguous += 1; continue; }
      } else { stats.authorUnmatched += 1; continue; }
      stats.authorMatched += 1;
      addEdge({
        srcKey: key, dstKey: `expert:${matched.id}`, edgeType: "authored_by",
        weight: Math.max(1, Math.min(20, Math.floor((row.citations ?? 0) / 10))),
        confidence: candidates.length === 1 ? "0.90" : "0.80",
        evidenceType: "field_match", evidenceId: `resources.${row.id}.author`,
        evidenceText: `资源作者字段「${row.author}」中的「${author}」与专家姓名${candidates.length === 1 ? "全库唯一" : "同学科唯一"}匹配`
      });
    }
    // 标签 ∩ 研究方向
    const tags = Array.isArray(row.tags) ? (row.tags as unknown[]).filter((t): t is string => typeof t === "string") : [];
    for (const rawTag of tags.slice(0, 10)) {
      const tag = normalizeLabel(rawTag);
      if (!areaLabels.has(tag)) continue;
      addEdge({ srcKey: key, dstKey: `area:${tag}`, edgeType: "tagged", weight: 1, confidence: "1.00", evidenceType: "db_field", evidenceId: `resources.${row.id}.tags`, evidenceText: null });
    }
  }

  // 活动（主办方→机构推断）
  const institutionLabels = new Set([...nodes.values()].filter((n) => n.nodeType === "institution").map((n) => n.entityId));
  const eventRows = await reader.select({ id: events.id, title: events.title, subject: events.subject, organizer: events.organizer, startsAt: events.startsAt, status: events.status }).from(events).where(eq(events.status, "published")).orderBy(events.id);
  for (const row of eventRows) {
    const key = `event:${row.id}`;
    addNode({ key, nodeType: "event", entityId: String(row.id), label: row.title, subject: row.subject, summary: row.organizer ?? null, weight: 0, year: row.startsAt ? new Date(row.startsAt).getFullYear() : null, meta: { organizer: row.organizer } });
    const sk = ensureSubject(row.subject);
    if (sk) addEdge({ srcKey: key, dstKey: sk, edgeType: "belongs_to", weight: 1, confidence: "1.00", evidenceType: "db_field", evidenceId: `events.${row.id}.subject`, evidenceText: null });
    const inst = organizerInstitution(row.organizer);
    if (inst && institutionLabels.has(inst)) {
      stats.organizerMatched += 1;
      addEdge({ srcKey: key, dstKey: `institution:${inst}`, edgeType: "hosted_by", weight: 1, confidence: "0.85", evidenceType: "field_match", evidenceId: `events.${row.id}.organizer`, evidenceText: `活动主办方字段「${row.organizer}」前段与机构名精确匹配` });
    } else if (row.organizer) stats.organizerUnmatched += 1;
  }

  // 热门前沿动态
  const newsRows = await reader.select({ id: frontierNews.id, title: frontierNews.title, subject: frontierNews.subject, publishedAt: frontierNews.publishedAt }).from(frontierNews).where(and(eq(frontierNews.status, "published"), eq(frontierNews.hot, true))).orderBy(frontierNews.id);
  for (const row of newsRows) {
    const key = `news:${row.id}`;
    addNode({ key, nodeType: "news", entityId: String(row.id), label: row.title, subject: row.subject, summary: null, weight: 0, year: row.publishedAt ? new Date(row.publishedAt).getFullYear() : null, meta: {} });
    const sk = ensureSubject(row.subject);
    if (sk) addEdge({ srcKey: key, dstKey: sk, edgeType: "belongs_to", weight: 1, confidence: "1.00", evidenceType: "db_field", evidenceId: `frontier_news.${row.id}.subject`, evidenceText: null });
  }

  // 度数统计（正向边两端各 +1；weightedDegree 累加边权）
  const degree = new Map<string, number>();
  const weighted = new Map<string, number>();
  for (const edge of edges.values()) {
    degree.set(edge.srcKey, (degree.get(edge.srcKey) ?? 0) + 1);
    degree.set(edge.dstKey, (degree.get(edge.dstKey) ?? 0) + 1);
    weighted.set(edge.srcKey, (weighted.get(edge.srcKey) ?? 0) + edge.weight);
    weighted.set(edge.dstKey, (weighted.get(edge.dstKey) ?? 0) + edge.weight);
  }

  const nodeList = [...nodes.values()];
  for (const node of nodeList) {
    stats.nodesByType[node.nodeType] = (stats.nodesByType[node.nodeType] ?? 0) + 1;
  }
  for (const edge of edges.values()) {
    stats.edgesByType[edge.edgeType] = (stats.edgesByType[edge.edgeType] ?? 0) + 1;
  }
  return {
    nodes: nodeList.map((node) => ({ ...node, meta: { ...node.meta, degree: degree.get(node.key) ?? 0, weightedDegree: weighted.get(node.key) ?? 0 } })),
    edges: [...edges.values()],
    stats, sourceCounts,
    processedCount: expertRows.length + journalRows.length + resourceRows.length + eventRows.length + newsRows.length
  };
}

function snapshotFromPending(nodes: PendingNode[], edges: PendingEdge[]): GraphSnapshot {
  return {
    nodes: nodes.map((node) => ({
      key: node.key, label: node.label.slice(0, 255), subject: node.subject,
      summary: node.summary?.slice(0, 500) ?? null, weight: node.weight, year: node.year,
      degree: Number((node.meta as { degree?: number }).degree ?? 0),
      weightedDegree: Number((node.meta as { weightedDegree?: number }).weightedDegree ?? 0),
      meta: node.meta
    })),
    edges: edges.map((edge) => ({
      key: `${edge.srcKey}→${edge.dstKey}:${edge.edgeType}`,
      srcKey: edge.srcKey, dstKey: edge.dstKey, edgeType: edge.edgeType,
      weight: edge.weight, confidence: Number(edge.confidence).toFixed(2),
      evidenceType: edge.evidenceType, evidenceId: edge.evidenceId,
      evidenceText: edge.evidenceText?.slice(0, 500) ?? null
    }))
  };
}

async function loadVersionSnapshot(database: BuildDatabase, version: number): Promise<GraphSnapshot> {
  const [nodes, edges] = await Promise.all([
    database.select().from(graphNodes).where(eq(graphNodes.graphVersion, version)),
    database.select().from(graphEdges).where(and(eq(graphEdges.graphVersion, version), eq(graphEdges.directed, 1)))
  ]);
  const keyById = new Map(nodes.map((node) => [node.id, `${node.nodeType}:${node.entityId}`]));
  return {
    nodes: nodes.map((node) => ({
      key: `${node.nodeType}:${node.entityId}`, label: node.label, subject: node.subject,
      summary: node.summary, weight: node.weight, year: node.year,
      degree: node.degree, weightedDegree: node.weightedDegree,
      meta: (node.meta ?? {}) as Record<string, unknown>
    })),
    edges: edges.flatMap((edge) => {
      const srcKey = keyById.get(edge.srcId); const dstKey = keyById.get(edge.dstId);
      if (!srcKey || !dstKey) throw new GraphBuildError("GRAPH_VALIDATION_FAILED");
      return [{
        key: `${srcKey}→${dstKey}:${edge.edgeType}`, srcKey, dstKey,
        edgeType: edge.edgeType, weight: edge.weight, confidence: Number(edge.confidence).toFixed(2),
        evidenceType: edge.evidenceType, evidenceId: edge.evidenceId,
        evidenceText: edge.evidenceText
      }];
    })
  };
}

async function writeVersion(database: BuildDatabase, version: number, nodes: PendingNode[], edges: PendingEdge[]): Promise<void> {
  // 节点分批写入并回收 key→id 映射
  const keyToId = new Map<string, number>();
  const BATCH = 800;
  for (let i = 0; i < nodes.length; i += BATCH) {
    const batch = nodes.slice(i, i + BATCH);
    await database.insert(graphNodes).values(batch.map((node) => ({
      nodeType: node.nodeType, entityId: node.entityId, label: node.label.slice(0, 255),
      normalizedLabel: normalizeLabel(node.label).slice(0, 255),
      subject: node.subject, summary: node.summary?.slice(0, 500) ?? null,
      degree: Number((node.meta as { degree?: number }).degree ?? 0),
      weightedDegree: Number((node.meta as { weightedDegree?: number }).weightedDegree ?? 0),
      weight: node.weight, year: node.year, graphVersion: version, meta: node.meta
    })));
  }
  const inserted = await database.select({ id: graphNodes.id, nodeType: graphNodes.nodeType, entityId: graphNodes.entityId })
    .from(graphNodes).where(eq(graphNodes.graphVersion, version));
  for (const row of inserted) keyToId.set(`${row.nodeType}:${row.entityId}`, row.id);

  // 边双向写入（正反各一条），两端必须都在本版本节点里——不给孤立边留机会
  const rows: (typeof graphEdges.$inferInsert)[] = [];
  for (const edge of edges) {
    const src = keyToId.get(edge.srcKey);
    const dst = keyToId.get(edge.dstKey);
    if (!src || !dst || src === dst) throw new GraphBuildError("GRAPH_VALIDATION_FAILED");
    const base = {
      edgeType: edge.edgeType, weight: edge.weight, confidence: edge.confidence,
      evidenceType: edge.evidenceType, evidenceId: edge.evidenceId,
      evidenceText: edge.evidenceText?.slice(0, 500) ?? null, graphVersion: version
    };
    rows.push({ ...base, srcId: src, dstId: dst, directed: 1 });
    rows.push({ ...base, srcId: dst, dstId: src, directed: 0 });
  }
  for (let i = 0; i < rows.length; i += BATCH) {
    await database.insert(graphEdges).values(rows.slice(i, i + BATCH));
  }
}

/** 当前 active 版本号（10 秒缓存）；无构建时返回 null */
let versionCache: { value: number | null; expiresAt: number } | null = null;
export async function activeGraphVersion(): Promise<number | null> {
  if (versionCache && versionCache.expiresAt > Date.now()) return versionCache.value;
  const [row] = await db.select({ version: graphBuilds.version }).from(graphBuilds).where(eq(graphBuilds.status, "active")).limit(1);
  const value = row?.version ?? null;
  versionCache = { value, expiresAt: Date.now() + 10_000 };
  return value;
}
export function invalidateGraphVersionCache(): void { versionCache = null; }
