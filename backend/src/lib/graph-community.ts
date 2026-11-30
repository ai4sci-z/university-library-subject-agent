// 图谱二期社区发现：确定性单层模块度优化 + 版本化物化。
// 算法只使用节点 id 与边权，不依赖输入/数据库返回顺序；相同图必然得到相同 community_id。
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { graphCommunities, graphEdges, graphNodes } from "../db/schema.js";

export interface CommunityEdge {
  srcId: number;
  dstId: number;
  weight: number;
}

export interface CommunityNode {
  id: number;
  label: string;
  nodeType: string;
  subject: string | null;
  weightedDegree: number;
}

export interface CommunitySummary {
  communityId: number;
  label: string;
  summary: string;
  size: number;
  importance: number;
  nodeIds: number[];
}

/**
 * 确定性 Louvain 单层局部移动。
 * 节点按 id 递增访问；模块度增益相同时选社区最小节点 id，最终社区按最小成员重新编号。
 */
export function detectGraphCommunities(nodeIds: number[], edges: CommunityEdge[]): Map<number, number> {
  const ids = [...new Set(nodeIds)].sort((a, b) => a - b);
  const known = new Set(ids);
  const adjacency = new Map<number, Map<number, number>>(ids.map((id) => [id, new Map()]));
  for (const edge of edges) {
    if (!known.has(edge.srcId) || !known.has(edge.dstId) || edge.srcId === edge.dstId) continue;
    const weight = Number(edge.weight);
    if (!Number.isFinite(weight) || weight <= 0) continue;
    const left = adjacency.get(edge.srcId)!;
    const right = adjacency.get(edge.dstId)!;
    left.set(edge.dstId, (left.get(edge.dstId) ?? 0) + weight);
    right.set(edge.srcId, (right.get(edge.srcId) ?? 0) + weight);
  }

  const degree = new Map(ids.map((id) => [id, [...adjacency.get(id)!.values()].reduce((sum, value) => sum + value, 0)]));
  const m2 = [...degree.values()].reduce((sum, value) => sum + value, 0);
  const membership = new Map(ids.map((id) => [id, id]));
  if (m2 === 0) return normalizeCommunityIds(membership);
  const totals = new Map(ids.map((id) => [id, degree.get(id)!]));

  for (let iteration = 0; iteration < 50; iteration += 1) {
    let moved = false;
    for (const id of ids) {
      const current = membership.get(id)!;
      const nodeDegree = degree.get(id)!;
      totals.set(current, (totals.get(current) ?? 0) - nodeDegree);

      const weightByCommunity = new Map<number, number>();
      for (const [neighbor, weight] of adjacency.get(id)!) {
        const community = membership.get(neighbor)!;
        weightByCommunity.set(community, (weightByCommunity.get(community) ?? 0) + weight);
      }
      weightByCommunity.set(current, weightByCommunity.get(current) ?? 0);

      let best = current;
      let bestGain = Number.NEGATIVE_INFINITY;
      for (const community of [...weightByCommunity.keys()].sort((a, b) => a - b)) {
        const gain = (weightByCommunity.get(community) ?? 0) - ((totals.get(community) ?? 0) * nodeDegree) / m2;
        if (gain > bestGain + 1e-12 || (Math.abs(gain - bestGain) <= 1e-12 && community < best)) {
          best = community;
          bestGain = gain;
        }
      }
      membership.set(id, best);
      totals.set(best, (totals.get(best) ?? 0) + nodeDegree);
      if (best !== current) moved = true;
    }
    if (!moved) break;
  }
  return normalizeCommunityIds(membership);
}

function normalizeCommunityIds(membership: Map<number, number>): Map<number, number> {
  const groups = new Map<number, number[]>();
  for (const [nodeId, community] of membership) {
    const members = groups.get(community) ?? [];
    members.push(nodeId);
    groups.set(community, members);
  }
  const normalized = new Map<number, number>();
  [...groups.values()]
    .map((members) => members.sort((a, b) => a - b))
    .sort((a, b) => a[0]! - b[0]!)
    .forEach((members, index) => members.forEach((id) => normalized.set(id, index + 1)));
  return new Map([...normalized.entries()].sort(([a], [b]) => a - b));
}

export function summarizeGraphCommunities(nodes: CommunityNode[], membership: Map<number, number>): CommunitySummary[] {
  const groups = new Map<number, CommunityNode[]>();
  for (const node of nodes) {
    const communityId = membership.get(node.id);
    if (communityId === undefined) continue;
    const members = groups.get(communityId) ?? [];
    members.push(node);
    groups.set(communityId, members);
  }
  return [...groups.entries()].sort(([a], [b]) => a - b).map(([communityId, members]) => {
    members.sort((a, b) => b.weightedDegree - a.weightedDegree || a.id - b.id);
    const subjectCounts = new Map<string, number>();
    for (const member of members) if (member.subject) subjectCounts.set(member.subject, (subjectCounts.get(member.subject) ?? 0) + 1);
    const mainSubject = [...subjectCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"))[0]?.[0];
    const representatives = members.slice(0, 3).map((member) => member.label);
    const label = `${mainSubject ? `${mainSubject} · ` : ""}${representatives[0] ?? `社区 ${communityId}`}`.slice(0, 255);
    const typeCounts = new Map<string, number>();
    for (const member of members) typeCounts.set(member.nodeType, (typeCounts.get(member.nodeType) ?? 0) + 1);
    const types = [...typeCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([type, count]) => `${type} ${count} 个`);
    const summary = `代表节点：${representatives.join("、") || "暂无"}；构成：${types.join("、") || "暂无"}`.slice(0, 500);
    return {
      communityId, label, summary, size: members.length,
      importance: members.reduce((sum, member) => sum + member.weightedDegree, 0),
      nodeIds: members.map((member) => member.id).sort((a, b) => a - b)
    };
  });
}

/** 对指定未激活版本执行社区发现并物化；失败会抛出，让构建版本整体失败。 */
export async function discoverAndPersistCommunities(graphVersion: number, database: Pick<typeof db, "select" | "transaction"> = db): Promise<CommunitySummary[]> {
  const [nodes, edges] = await Promise.all([
    database.select({
      id: graphNodes.id, label: graphNodes.label, nodeType: graphNodes.nodeType,
      subject: graphNodes.subject, weightedDegree: graphNodes.weightedDegree
    }).from(graphNodes).where(eq(graphNodes.graphVersion, graphVersion)),
    database.select({ srcId: graphEdges.srcId, dstId: graphEdges.dstId, weight: graphEdges.weight })
      .from(graphEdges).where(and(eq(graphEdges.graphVersion, graphVersion), eq(graphEdges.directed, 1)))
  ]);
  const membership = detectGraphCommunities(nodes.map((node) => node.id), edges);
  const summaries = summarizeGraphCommunities(nodes, membership);
  await database.transaction(async (tx) => {
    await tx.delete(graphCommunities).where(eq(graphCommunities.graphVersion, graphVersion));
    await tx.update(graphNodes).set({ communityId: null }).where(eq(graphNodes.graphVersion, graphVersion));
    if (summaries.length) {
      await tx.insert(graphCommunities).values(summaries.map((community) => ({
        graphVersion, communityId: community.communityId, level: 0,
        label: community.label, summary: community.summary, size: community.size,
        importance: community.importance.toFixed(4)
      })));
      for (const community of summaries) {
        await tx.update(graphNodes).set({ communityId: community.communityId }).where(and(
          eq(graphNodes.graphVersion, graphVersion), inArray(graphNodes.id, community.nodeIds)
        ));
      }
    }
  });
  return summaries;
}
