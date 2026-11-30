import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { graphBuilds, graphEdges, graphNodes } from "../db/schema.js";
import type { NodeType } from "./graph-query.js";
import { sourceDetailPath } from "./source-contract.js";
import { publicGraphEdge, publicGraphNode } from "./graph-sources.js";

const edgeLabels: Record<string, string> = {
  belongs_to: "属于", researches: "研究方向", affiliated_with: "任职于",
  authored_by: "作者", tagged: "标签", hosted_by: "主办"
};

/** Expansion and its response version come from one snapshot; never join it to another graph version. */
export async function expandGraphForExport(input: {
  graphVersion?: number; parentType: NodeType; parentId: string; nodeType: NodeType; offset: number; limit: number;
}) {
  return db.transaction(async (tx) => {
    const active = await tx.select({ version: graphBuilds.version }).from(graphBuilds)
      .where(eq(graphBuilds.status, "active")).limit(2);
    const version = active[0]?.version ?? null;
    if (active.length > 1 || (input.graphVersion !== undefined && version !== input.graphVersion)) {
      throw new TRPCError({ code: "CONFLICT", message: "图谱版本已变化，请重新加载后展开。" });
    }
    const empty = { version, nodes: [], edges: [], remaining: 0 };
    if (version === null) return empty;
    const [parent] = await tx.select({ id: graphNodes.id }).from(graphNodes).where(and(
      eq(graphNodes.graphVersion, version), eq(graphNodes.nodeType, input.parentType), eq(graphNodes.entityId, input.parentId), publicGraphNode()
    )).limit(1);
    if (!parent) return empty;
    const conditions = and(eq(graphEdges.graphVersion, version), eq(graphEdges.srcId, parent.id),
      eq(graphNodes.graphVersion, version), eq(graphNodes.nodeType, input.nodeType), publicGraphNode(), publicGraphEdge());
    const [total] = await tx.select({ value: count() }).from(graphEdges)
      .innerJoin(graphNodes, eq(graphNodes.id, graphEdges.dstId)).where(conditions);
    const rows = await tx.select({ nodeType: graphNodes.nodeType, entityId: graphNodes.entityId, label: graphNodes.label,
      subject: graphNodes.subject, degree: graphNodes.degree, weight: graphNodes.weight, year: graphNodes.year,
      communityId: graphNodes.communityId, edgeType: graphEdges.edgeType, edgeWeight: graphEdges.weight, confidence: graphEdges.confidence
    }).from(graphEdges).innerJoin(graphNodes, eq(graphNodes.id, graphEdges.dstId)).where(conditions)
      .orderBy(desc(graphNodes.degree), asc(graphNodes.id), asc(graphEdges.edgeType)).limit(input.limit).offset(input.offset);
    return {
      version,
      nodes: rows.map((row) => ({ key: `${row.nodeType}:${row.entityId}`, nodeType: row.nodeType, entityId: row.entityId,
        label: row.label, subject: row.subject, degree: row.degree, weight: row.weight, year: row.year,
        communityId: row.communityId, hop: 2,
        detailUrl: sourceDetailPath(row.nodeType, row.entityId) ?? (row.nodeType === "subject" && row.subject ? `/graph?subject=${encodeURIComponent(row.subject)}` : undefined) })),
      edges: rows.map((row) => ({ source: `${input.parentType}:${input.parentId}`, target: `${row.nodeType}:${row.entityId}`,
        edgeType: row.edgeType, edgeLabel: edgeLabels[row.edgeType] ?? row.edgeType, weight: row.edgeWeight, confidence: Number(row.confidence) })),
      remaining: Math.max(0, Number(total!.value) - input.offset - rows.length)
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
