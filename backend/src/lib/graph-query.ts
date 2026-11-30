// 图查询服务层：所有子图查询封装在这里，路由只做编排。
// 未来切换 Neo4j/NebulaGraph 只需替换本文件的实现，API 契约不变。
//
// 全部查询强制上限（深度≤3、节点数≤300），防查询放大攻击；只读 active 版本。
import { and, eq, inArray, isNotNull, like, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { graphBuilds, graphCommunities, graphEdges, graphNodes } from "../db/schema.js";
import { activeGraphVersion } from "./graph-build.js";
import { sourceDetailPath } from "./source-contract.js";
import {
  authorizeRelationEvidence, loadGraphPlatformSources, publicGraphCommunity, publicGraphEdge, publicGraphNode
} from "./graph-sources.js";

const NODE_TYPES = ["subject", "expert", "journal", "resource", "event", "news", "area", "institution"] as const;
export type NodeType = (typeof NODE_TYPES)[number];

// 关系类型的中文名，前端悬停边时显示（用户认中文，不认 edge_type）
const EDGE_LABELS: Record<string, string> = {
  belongs_to: "属于", researches: "研究方向", affiliated_with: "任职于",
  authored_by: "作者", tagged: "标签", hosted_by: "主办"
};

export interface GraphNodeDTO {
  key: string; nodeType: string; entityId: string; label: string;
  subject: string | null; degree: number; weight: number; year: number | null;
  communityId: number | null; hop: number; detailUrl?: string;
}
export interface GraphEdgeDTO {
  source: string; target: string; edgeType: string; edgeLabel: string;
  weight: number; confidence: number;
}

// ⚠️ 遍历一律不按 directed 过滤：边是双向存储的（A→B 与 B→A 各一行），
// 只查 directed=1 会导致「学科」这类总在边终点的节点一条边都走不到（真实踩过的坑）。
// directed 仅用于展示时区分原始方向。
const key = (nodeType: string, entityId: string) => `${nodeType}:${entityId}`;

/** 节点 → 前台详情页链接（能落地的才给） */
function detailUrl(nodeType: string, entityId: string, subject: string | null): string | undefined {
  return sourceDetailPath(nodeType, entityId) ?? (nodeType === "subject" && subject ? `/graph?subject=${encodeURIComponent(subject)}` : undefined);
}

function toNodeDTO(row: typeof graphNodes.$inferSelect, hop: number): GraphNodeDTO {
  return {
    key: key(row.nodeType, row.entityId), nodeType: row.nodeType, entityId: row.entityId,
    label: row.label, subject: row.subject, degree: row.degree, weight: row.weight,
    year: row.year, communityId: row.communityId, hop, detailUrl: detailUrl(row.nodeType, row.entityId, row.subject)
  };
}

function communityPresentation(communityId: number, size: number, representatives: GraphNodeDTO[]) {
  const names = representatives.slice(0, 3).map((node) => node.label);
  const label = names.length ? names.join("、") : `社区 ${communityId}`;
  const summary = names.length ? `包含 ${size} 个当前公开节点，代表节点：${names.join("、")}。` : `包含 ${size} 个当前公开节点。`;
  return { label, summary };
}

async function visibleCommunityNodes(version: number, communityId: number, limit: number) {
  const rows = await db.select().from(graphNodes).where(and(
    eq(graphNodes.graphVersion, version), eq(graphNodes.communityId, communityId), publicGraphNode(),
    publicGraphCommunity(graphNodes.graphVersion, graphNodes.communityId)
  )).orderBy(sql`${graphNodes.weightedDegree} DESC, ${graphNodes.id} ASC`).limit(limit);
  return rows.map((row) => toNodeDTO(row, 0));
}

/** 图谱总览：版本、各类型节点数、边数、更新时间 */
export async function graphOverview() {
  const version = await activeGraphVersion();
  if (version === null) return { version: null, ready: false, nodesByType: {}, nodeCount: 0, edgeCount: 0, communityCount: 0 };
  const typeRows = await db.select({ nodeType: graphNodes.nodeType, value: sql<number>`count(*)` })
    .from(graphNodes).where(and(eq(graphNodes.graphVersion, version), publicGraphNode())).groupBy(graphNodes.nodeType);
  const nodesByType: Record<string, number> = {};
  let nodeCount = 0;
  for (const row of typeRows) { nodesByType[row.nodeType] = Number(row.value); nodeCount += Number(row.value); }
  const [edgeRow] = await db.select({ value: sql<number>`count(*)` }).from(graphEdges).where(and(eq(graphEdges.graphVersion, version), publicGraphEdge()));
  const [communityRow] = await db.select({ value: sql<number>`count(distinct ${graphNodes.communityId})` }).from(graphNodes)
    .where(and(
      eq(graphNodes.graphVersion, version), isNotNull(graphNodes.communityId), publicGraphNode(),
      publicGraphCommunity(graphNodes.graphVersion, graphNodes.communityId)
    ));
  return { version, ready: true, nodesByType, nodeCount, edgeCount: Number(edgeRow?.value ?? 0), communityCount: Number(communityRow?.value ?? 0) };
}

/** 构建可观测状态：不暴露内部错误正文，只返回版本、模式、变更集和是否失败。 */
export async function graphBuildStatus() {
  const activeVersion = await activeGraphVersion();
  const [latest] = await db.select().from(graphBuilds).orderBy(sql`${graphBuilds.version} DESC`).limit(1);
  if (!latest) return { activeVersion, latest: null };
  const stats = (latest.stats ?? {}) as Record<string, unknown>;
  return {
    activeVersion,
    latest: {
      version: latest.version, status: latest.status,
      nodeCount: latest.nodeCount, edgeCount: latest.edgeCount,
      buildMode: typeof stats.buildMode === "string" ? stats.buildMode : "legacy",
      baseVersion: typeof stats.baseVersion === "number" ? stats.baseVersion : null,
      changeSet: stats.changeSet ?? null,
      fingerprint: typeof stats.fingerprint === "string" ? stats.fingerprint : null,
      communityCount: typeof stats.communityCount === "number" ? stats.communityCount : null,
      startedAt: latest.startedAt, finishedAt: latest.finishedAt,
      failed: latest.status === "failed"
    }
  };
}

/** 社区摘要列表：默认按重要度排序，可按最小规模过滤。 */
export async function listCommunities(input: { minSize: number; limit: number }) {
  const version = await activeGraphVersion();
  if (version === null) return { version: null, items: [] };
  const rows = await db.select({
    communityId: graphNodes.communityId,
    size: sql<number>`count(*)`,
    importance: sql<string>`max(${graphCommunities.importance})`,
    level: sql<number>`max(${graphCommunities.level})`
  }).from(graphNodes).innerJoin(graphCommunities, and(
    eq(graphCommunities.graphVersion, graphNodes.graphVersion), eq(graphCommunities.communityId, graphNodes.communityId)
  )).where(and(
    eq(graphNodes.graphVersion, version), isNotNull(graphNodes.communityId), publicGraphNode(),
    publicGraphCommunity(graphNodes.graphVersion, graphNodes.communityId)
  ))
    .groupBy(graphNodes.communityId).having(sql`count(*) >= ${input.minSize}`)
    .orderBy(sql`max(${graphCommunities.importance}) DESC, ${graphNodes.communityId} ASC`).limit(input.limit);
  const items = [];
  for (const row of rows) {
    const communityId = Number(row.communityId);
    const size = Number(row.size);
    const representatives = await visibleCommunityNodes(version, communityId, 3);
    items.push({ communityId, ...communityPresentation(communityId, size, representatives), size,
      importance: Number(row.importance), level: Number(row.level) });
  }
  return { version, items };
}

/** 社区详情及代表节点，供前端折叠/摘要卡使用。 */
export async function communityDetail(input: { communityId: number; nodeLimit: number }) {
  const version = await activeGraphVersion();
  if (version === null) return null;
  const [community] = await db.select({
    communityId: graphCommunities.communityId,
    size: sql<number>`count(*)`,
    importance: sql<string>`max(${graphCommunities.importance})`,
    level: sql<number>`max(${graphCommunities.level})`
  }).from(graphCommunities).innerJoin(graphNodes, and(
    eq(graphNodes.graphVersion, graphCommunities.graphVersion), eq(graphNodes.communityId, graphCommunities.communityId)
  )).where(and(
    eq(graphCommunities.graphVersion, version), eq(graphCommunities.communityId, input.communityId), publicGraphNode(),
    publicGraphCommunity(graphCommunities.graphVersion, graphCommunities.communityId)
  ))
    .groupBy(graphCommunities.communityId).limit(1);
  if (!community) return null;
  const nodes = await db.select().from(graphNodes).where(and(
    eq(graphNodes.graphVersion, version), eq(graphNodes.communityId, input.communityId), publicGraphNode(),
    publicGraphCommunity(graphNodes.graphVersion, graphNodes.communityId)
  )).orderBy(sql`${graphNodes.weightedDegree} DESC, ${graphNodes.id} ASC`).limit(input.nodeLimit);
  const nodeDtos = nodes.map((node) => toNodeDTO(node, 0));
  const presentation = communityPresentation(input.communityId, Number(community.size), nodeDtos);
  return {
    version, communityId: community.communityId, ...presentation,
    size: Number(community.size), importance: Number(community.importance), level: Number(community.level),
    nodes: nodeDtos
  };
}

/** 节点搜索：按标签模糊 + 类型/学科过滤，供种子选择 */
export async function searchNodes(input: { query: string; types?: NodeType[]; subject?: string; limit: number }) {
  const version = await activeGraphVersion();
  if (version === null) return { items: [] as GraphNodeDTO[] };
  const q = input.query.normalize("NFC").replace(/\s+/g, " ").trim();
  const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const conditions = [eq(graphNodes.graphVersion, version), like(graphNodes.normalizedLabel, `%${escaped}%`), publicGraphNode()];
  if (input.types?.length) conditions.push(inArray(graphNodes.nodeType, input.types));
  if (input.subject) conditions.push(eq(graphNodes.subject, input.subject));
  const rows = await db.select().from(graphNodes).where(and(...conditions))
    .orderBy(sql`${graphNodes.degree} DESC, ${graphNodes.id} ASC`).limit(input.limit);
  return { items: rows.map((row) => toNodeDTO(row, 0)) };
}

interface NeighborhoodInput {
  centerType: NodeType; centerId: string;
  depth: number; minDegree: number;
  includeTypes?: NodeType[]; maxNodes: number;
}

/** 从中心实体出发的 ego 子图：逐跳 BFS，每跳每类型限量，超出的聚成 cluster */
export async function neighborhood(input: NeighborhoodInput) {
  const version = await activeGraphVersion();
  if (version === null) return { nodes: [], edges: [], clusters: [], stats: { returned: 0, truncated: false }, version: null };

  const [center] = await db.select().from(graphNodes)
    .where(and(eq(graphNodes.graphVersion, version), eq(graphNodes.nodeType, input.centerType), eq(graphNodes.entityId, input.centerId), publicGraphNode())).limit(1);
  if (!center) return { nodes: [], edges: [], clusters: [], stats: { returned: 0, truncated: false }, version };

  const accepted = new Map<number, GraphNodeDTO>();   // nodeDbId → dto
  const idToKey = new Map<number, string>();
  const acceptNode = (row: typeof graphNodes.$inferSelect, hop: number) => {
    if (!accepted.has(row.id)) { accepted.set(row.id, toNodeDTO(row, hop)); idToKey.set(row.id, key(row.nodeType, row.entityId)); }
  };
  acceptNode(center, 0);

  const PER_TYPE_PER_HOP = 15;
  const edgeSet = new Map<string, GraphEdgeDTO>();
  const clusters: { key: string; parentKey: string; nodeType: string; count: number }[] = [];
  let frontier = [center.id];
  let truncated = false;

  for (let hop = 1; hop <= input.depth && accepted.size < input.maxNodes; hop++) {
    if (!frontier.length) break;
    // 本跳所有出边（正向存储，src IN frontier 单索引扫描）
    const edges = await db.select().from(graphEdges)
      .where(and(eq(graphEdges.graphVersion, version), inArray(graphEdges.srcId, frontier), publicGraphEdge()));
    if (!edges.length) break;

    // 目标节点批量取回
    const dstIds = [...new Set(edges.map((e) => e.dstId))];
    const dstRows = await db.select().from(graphNodes)
      .where(and(eq(graphNodes.graphVersion, version), inArray(graphNodes.id, dstIds), publicGraphNode()));
    const dstById = new Map(dstRows.map((r) => [r.id, r]));

    // 按 (parent, targetType) 分桶，桶内按 degree 排序，取前 N，其余聚为 cluster
    const buckets = new Map<string, { edge: typeof edges[number]; node: typeof graphNodes.$inferSelect }[]>();
    for (const edge of edges) {
      const node = dstById.get(edge.dstId);
      if (!node) continue;
      if (node.degree < input.minDegree && node.id !== center.id) continue;
      if (input.includeTypes?.length && !input.includeTypes.includes(node.nodeType as NodeType)) continue;
      const bucketKey = `${edge.srcId}|${node.nodeType}`;
      const list = buckets.get(bucketKey) ?? [];
      list.push({ edge, node });
      buckets.set(bucketKey, list);
    }

    const nextFrontier = new Set<number>();
    for (const [bucketKey, list] of buckets) {
      list.sort((a, b) => b.node.degree - a.node.degree || a.node.id - b.node.id);
      const take = list.slice(0, PER_TYPE_PER_HOP);
      const [srcIdStr, nodeType] = bucketKey.split("|");
      const parentKey = idToKey.get(Number(srcIdStr));
      for (const { edge, node } of take) {
        if (accepted.size >= input.maxNodes && !accepted.has(node.id)) { truncated = true; continue; }
        const fresh = !accepted.has(node.id);
        acceptNode(node, hop);
        if (fresh) nextFrontier.add(node.id);
        const ek = `${Math.min(edge.srcId, edge.dstId)}-${Math.max(edge.srcId, edge.dstId)}:${edge.edgeType}`;
        if (!edgeSet.has(ek) && parentKey) {
          edgeSet.set(ek, {
            source: parentKey, target: key(node.nodeType, node.entityId),
            edgeType: edge.edgeType, edgeLabel: EDGE_LABELS[edge.edgeType] ?? edge.edgeType,
            weight: edge.weight, confidence: Number(edge.confidence)
          });
        }
      }
      const overflow = list.length - take.length;
      if (overflow > 0 && parentKey) {
        clusters.push({ key: `cluster:${nodeType}:${srcIdStr}`, parentKey, nodeType, count: overflow });
      }
    }
    frontier = [...nextFrontier];
  }

  // 补齐已收节点之间的边（同层横向边），但只在两端都已收录时加入——杜绝悬空边
  const acceptedIds = [...accepted.keys()];
  if (acceptedIds.length > 1 && acceptedIds.length <= 300) {
    const crossEdges = await db.select().from(graphEdges).where(and(
      eq(graphEdges.graphVersion, version),
      inArray(graphEdges.srcId, acceptedIds), inArray(graphEdges.dstId, acceptedIds), publicGraphEdge()
    ));
    for (const edge of crossEdges) {
      const srcKey = idToKey.get(edge.srcId); const dstKey = idToKey.get(edge.dstId);
      const ek = `${Math.min(edge.srcId, edge.dstId)}-${Math.max(edge.srcId, edge.dstId)}:${edge.edgeType}`;
      if (srcKey && dstKey && !edgeSet.has(ek)) {
        edgeSet.set(ek, {
          source: srcKey, target: dstKey, edgeType: edge.edgeType,
          edgeLabel: EDGE_LABELS[edge.edgeType] ?? edge.edgeType, weight: edge.weight, confidence: Number(edge.confidence)
        });
      }
    }
  }

  return {
    version,
    nodes: [...accepted.values()],
    edges: [...edgeSet.values()],
    clusters,
    stats: { returned: accepted.size, truncated }
  };
}

/** 展开聚合节点：返回某父节点下某类型的后续批次（增量合并） */
export { expandGraphForExport as expandCluster } from "./graph-export-expansion.js";

/** 节点详情：属性 + 邻居统计 + 详情链接 */
export async function nodeDetail(input: { nodeType: NodeType; entityId: string }) {
  const version = await activeGraphVersion();
  if (version === null) return null;
  const [node] = await db.select().from(graphNodes)
    .where(and(eq(graphNodes.graphVersion, version), eq(graphNodes.nodeType, input.nodeType), eq(graphNodes.entityId, input.entityId), publicGraphNode())).limit(1);
  if (!node) return null;
  const live = await loadGraphPlatformSources([key(node.nodeType, node.entityId)]);
  const source = live.get(key(node.nodeType, node.entityId));
  if (["resource", "expert", "journal", "event", "news"].includes(node.nodeType) && !source) return null;
  const neighborTypes = await db.select({ nodeType: graphNodes.nodeType, value: sql<number>`count(*)` })
    .from(graphEdges).innerJoin(graphNodes, eq(graphNodes.id, graphEdges.dstId))
    .where(and(
      eq(graphEdges.graphVersion, version),
      eq(graphNodes.graphVersion, version),
      eq(graphEdges.srcId, node.id),
      publicGraphNode(),
      publicGraphEdge()
    ))
    .groupBy(graphNodes.nodeType);
  return {
    ...toNodeDTO(node, 0),
    label: source?.title ?? node.label,
    subject: source?.subject ?? node.subject,
    summary: source ? source.summary : node.summary, meta: source ? source.fields : node.meta,
    neighborsByType: Object.fromEntries(neighborTypes.map((r) => [r.nodeType, Number(r.value)]))
  };
}

/** 某条关系的证据（前端点边时展示来源与置信度） */
export async function edgeEvidence(input: { sourceType: NodeType; sourceId: string; targetType: NodeType; targetId: string }) {
  const version = await activeGraphVersion();
  if (version === null) return { items: [] };
  const [src] = await db.select({ id: graphNodes.id }).from(graphNodes).where(and(eq(graphNodes.graphVersion, version), eq(graphNodes.nodeType, input.sourceType), eq(graphNodes.entityId, input.sourceId), publicGraphNode())).limit(1);
  const [dst] = await db.select({ id: graphNodes.id }).from(graphNodes).where(and(eq(graphNodes.graphVersion, version), eq(graphNodes.nodeType, input.targetType), eq(graphNodes.entityId, input.targetId), publicGraphNode())).limit(1);
  if (!src || !dst) return { items: [] };
  const rows = await db.select().from(graphEdges).where(and(
    eq(graphEdges.graphVersion, version),
    or(and(eq(graphEdges.srcId, src.id), eq(graphEdges.dstId, dst.id)), and(eq(graphEdges.srcId, dst.id), eq(graphEdges.dstId, src.id))),
    publicGraphEdge()
  ));
  const endpointKeys = [key(input.sourceType, input.sourceId), key(input.targetType, input.targetId)];
  const sources = await loadGraphPlatformSources(endpointKeys);
  const seen = new Set<string>();
  return {
    items: rows.flatMap((row) => {
      const evidence = authorizeRelationEvidence(row, endpointKeys, sources);
      const identity = `${row.edgeType}:${row.evidenceId}`;
      if (!evidence || seen.has(identity)) return [];
      seen.add(identity);
      return [{ edgeType: row.edgeType, edgeLabel: EDGE_LABELS[row.edgeType] ?? row.edgeType,
        confidence: Number(row.confidence), ...evidence }];
    })
  };
}

/** 两节点间最短路径（无权 BFS，双向边，深度上限 6）；返回路径节点与每段证据 */
export async function shortestPath(input: { fromType: NodeType; fromId: string; toType: NodeType; toId: string }) {
  const version = await activeGraphVersion();
  if (version === null) return { found: false, nodes: [], edges: [] };
  const [from] = await db.select().from(graphNodes).where(and(eq(graphNodes.graphVersion, version), eq(graphNodes.nodeType, input.fromType), eq(graphNodes.entityId, input.fromId), publicGraphNode())).limit(1);
  const [to] = await db.select().from(graphNodes).where(and(eq(graphNodes.graphVersion, version), eq(graphNodes.nodeType, input.toType), eq(graphNodes.entityId, input.toId), publicGraphNode())).limit(1);
  if (!from || !to) return { found: false, nodes: [], edges: [] };
  if (from.id === to.id) return { found: true, nodes: [toNodeDTO(from, 0)], edges: [] };

  const MAX_HOPS = 6;
  const prev = new Map<number, { via: number; edgeType: string }>();
  const visited = new Set<number>([from.id]);
  let frontier = [from.id];
  let found = false;
  for (let hop = 0; hop < MAX_HOPS && !found; hop++) {
    if (!frontier.length) break;
    const edges = await db.select({ srcId: graphEdges.srcId, dstId: graphEdges.dstId, edgeType: graphEdges.edgeType })
      .from(graphEdges).where(and(eq(graphEdges.graphVersion, version), inArray(graphEdges.srcId, frontier), publicGraphEdge()));
    const candidateIds = [...new Set(edges.map((edge) => edge.dstId))];
    const visibleRows = candidateIds.length ? await db.select({ id: graphNodes.id }).from(graphNodes).where(and(
      eq(graphNodes.graphVersion, version), inArray(graphNodes.id, candidateIds), publicGraphNode()
    )) : [];
    const visibleIds = new Set(visibleRows.map((row) => row.id));
    const next = new Set<number>();
    for (const edge of edges) {
      if (!visibleIds.has(edge.dstId)) continue;
      if (visited.has(edge.dstId)) continue;
      visited.add(edge.dstId);
      prev.set(edge.dstId, { via: edge.srcId, edgeType: edge.edgeType });
      if (edge.dstId === to.id) { found = true; break; }
      next.add(edge.dstId);
    }
    frontier = [...next];
  }
  if (!found) return { found: false, nodes: [], edges: [] };

  // 回溯路径
  const pathIds: number[] = [to.id];
  const pathEdges: { from: number; to: number; edgeType: string }[] = [];
  let cur = to.id;
  while (cur !== from.id) {
    const step = prev.get(cur);
    if (!step) break;
    pathEdges.unshift({ from: step.via, to: cur, edgeType: step.edgeType });
    pathIds.unshift(step.via);
    cur = step.via;
  }
  const nodeRows = await db.select().from(graphNodes).where(and(eq(graphNodes.graphVersion, version), inArray(graphNodes.id, pathIds), publicGraphNode()));
  const byId = new Map(nodeRows.map((r) => [r.id, r]));
  return {
    found: true,
    nodes: pathIds.map((id, i) => toNodeDTO(byId.get(id)!, i)),
    edges: pathEdges.map((e) => {
      const s = byId.get(e.from)!; const t = byId.get(e.to)!;
      return { source: key(s.nodeType, s.entityId), target: key(t.nodeType, t.entityId), edgeType: e.edgeType, edgeLabel: EDGE_LABELS[e.edgeType] ?? e.edgeType, weight: 1, confidence: 1 };
    })
  };
}
