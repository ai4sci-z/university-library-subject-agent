import { and, count, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { experts, frontierNews, resources, subjectDatabases } from "../db/schema.js";
import { adminProcedure, publicProcedure, router } from "../trpc.js";
import { buildGraph, invalidateGraphVersionCache, syncGraphIncrementally } from "../lib/graph-build.js";
import {
  communityDetail, edgeEvidence, expandCluster, graphBuildStatus, graphOverview, listCommunities, neighborhood, nodeDetail, searchNodes, shortestPath
} from "../lib/graph-query.js";
import { retrieveGraphContext } from "../lib/graph-rag.js";
import { graphExportDeclarationSchema } from "../lib/graph-export-policy.js";
import { recordGraphExportDeclaration } from "../lib/graph-export-store.js";

// 新版图谱工作台使用的节点类型（物化图表 graph_nodes 的 node_type 取值）
const gNodeType = z.enum(["subject", "expert", "journal", "resource", "event", "news", "area", "institution"]);

// 知识图谱数据接口：节点与连线全部来自数据库真实实体（学科、专家、期刊、资源、前沿动态），
// 节点携带前台详情页链接，可从图谱直接进入对应实体。

type GraphNodeKind = "core" | "concept" | "method" | "person" | "result" | "field";

interface GraphNode {
  id: string;
  label: string;
  kind: GraphNodeKind;
  link?: string;
  description?: string;
}

interface GraphEdge {
  from: string;
  to: string;
}

export const graphRouter = router({
  declareExport: publicProcedure.input(graphExportDeclarationSchema)
    .mutation(({ input, ctx }) => recordGraphExportDeclaration(input, ctx)),
  subjectMap: publicProcedure
    .input(z.object({
      subject: z.string().optional(),
      // 关联深度：1 核心（专家+期刊）；2 +资源与前沿；3 +研究方向；4 +资源关键词
      depth: z.number().int().min(1).max(4).default(3),
      // 节点规模：每一类节点的数量上限
      scale: z.number().int().min(1).max(10).default(3)
    }).optional())
    .query(async ({ input }) => {
      const subject = input?.subject && input.subject !== "全部学科" ? input.subject : null;
      const depth = input?.depth ?? 3;
      const perCategory = input?.scale ?? 3;
      const nodes: GraphNode[] = [];
      const edges: GraphEdge[] = [];

      if (!subject) {
        nodes.push({ id: "center", label: "学科智能体", kind: "core", description: "融合学科知识、图书馆资源与大语言模型能力的智能研究助手。" });
        const rows = await db
          .select({ subject: resources.subject, value: count() })
          .from(resources)
          .where(eq(resources.status, "published"))
          .groupBy(resources.subject)
          .orderBy(desc(count()));
        for (const row of rows) {
          const id = `subject-${row.subject}`;
          nodes.push({ id, label: row.subject, kind: "field", link: `/graph?subject=${encodeURIComponent(row.subject)}`, description: `${row.subject}：${row.value} 条学科资源，点击进入该学科的知识网络。` });
          edges.push({ from: "center", to: id });
        }
        if (depth >= 2) {
          const topExperts = await db
            .select({ id: experts.id, name: experts.name, subject: experts.subject })
            .from(experts)
            .where(eq(experts.isActive, true))
            .orderBy(desc(experts.influenceScore))
            .limit(perCategory * 2);
          for (const expert of topExperts) {
            const id = `expert-${expert.id}`;
            nodes.push({ id, label: expert.name, kind: "person", link: `/experts/db-expert-${expert.id}`, description: `${expert.subject}学科专家，点击进入专家主页。` });
            edges.push({ from: `subject-${expert.subject}`, to: id });
          }
        }
        return { nodes, edges, scope: "全部学科" };
      }

      nodes.push({ id: "center", label: subject, kind: "core", description: `${subject}学科知识网络：专家、期刊、资源与前沿动态的真实关联。` });
      const [expertRows, journalRows, resourceRows, frontierRows] = await Promise.all([
        db.select({ id: experts.id, name: experts.name, researchAreas: experts.researchAreas })
          .from(experts)
          .where(and(eq(experts.subject, subject), eq(experts.isActive, true)))
          .orderBy(desc(experts.influenceScore))
          .limit(perCategory),
        db.select({ id: subjectDatabases.id, name: subjectDatabases.name })
          .from(subjectDatabases)
          .where(and(eq(subjectDatabases.subject, subject), eq(subjectDatabases.status, "published")))
          .limit(perCategory),
        depth >= 2
          ? db.select({ id: resources.id, title: resources.title, tags: resources.tags })
              .from(resources)
              .where(and(eq(resources.subject, subject), eq(resources.status, "published")))
              .orderBy(desc(resources.citations))
              .limit(perCategory)
          : Promise.resolve([]),
        depth >= 2
          ? db.select({ id: frontierNews.id, title: frontierNews.title })
              .from(frontierNews)
              .where(and(eq(frontierNews.subject, subject), eq(frontierNews.status, "published"), eq(frontierNews.hot, true)))
              .orderBy(desc(frontierNews.publishedAt))
              .limit(Math.max(1, Math.ceil(perCategory / 2)))
          : Promise.resolve([])
      ]);

      const areaNodes = new Set<string>();
      for (const expert of expertRows) {
        const id = `expert-${expert.id}`;
        nodes.push({ id, label: expert.name, kind: "person", link: `/experts/db-expert-${expert.id}`, description: "学科专家，点击进入专家主页。" });
        edges.push({ from: "center", to: id });
        const areas = depth >= 3 && Array.isArray(expert.researchAreas) ? expert.researchAreas.filter((area): area is string => typeof area === "string").slice(0, 2) : [];
        for (const area of areas) {
          const areaId = `area-${area}`;
          if (!areaNodes.has(areaId)) {
            areaNodes.add(areaId);
            nodes.push({ id: areaId, label: area, kind: "method", link: `/resources?subject=${encodeURIComponent(subject)}`, description: "研究方向，点击查看相关学科资源。" });
          }
          edges.push({ from: id, to: areaId });
        }
      }
      for (const journal of journalRows) {
        const id = `journal-${journal.id}`;
        nodes.push({ id, label: journal.name, kind: "result", link: `/journals/db-journal-${journal.id}`, description: "代表性期刊，点击进入期刊详情。" });
        edges.push({ from: "center", to: id });
      }
      const tagNodes = new Set<string>();
      for (const resource of resourceRows) {
        const id = `resource-${resource.id}`;
        nodes.push({ id, label: resource.title, kind: "concept", link: `/resources/db-resource-${resource.id}`, description: "高引用学科资源，点击进入资源详情。" });
        edges.push({ from: "center", to: id });
        if (depth >= 4 && Array.isArray(resource.tags)) {
          for (const tag of resource.tags.filter((item): item is string => typeof item === "string").slice(0, 2)) {
            const tagId = `tag-${tag}`;
            if (!tagNodes.has(tagId)) {
              tagNodes.add(tagId);
              nodes.push({ id: tagId, label: tag, kind: "method", link: `/resources?keyword=${encodeURIComponent(tag)}`, description: "资源关键词，点击检索相关资源。" });
            }
            edges.push({ from: id, to: tagId });
          }
        }
      }
      for (const news of frontierRows) {
        const id = `frontier-${news.id}`;
        nodes.push({ id, label: news.title, kind: "field", link: `/frontier/db-frontier-${news.id}`, description: "学科前沿动态，点击阅读详情。" });
        edges.push({ from: "center", to: id });
      }

      return { nodes, edges, scope: subject };
    }),

  // ═══ 以下为图谱工作台（一期）：全部读物化图表的 active 版本 ═══
  // 查询实现见 lib/graph-query.ts；构建见 lib/graph-build.ts + scripts/build-graph.ts。
  // 所有入参带硬上限（深度≤3、节点≤300），防查询放大。

  /** 图谱概况：版本、是否就绪、各类型节点数 */
  overview: publicProcedure.query(() => graphOverview()),

  /** 当前 active 与最近构建状态，供健康检查和发布后验收 */
  buildStatus: publicProcedure.query(() => graphBuildStatus()),

  /** 四期 GraphRAG 检索：返回真实证据与召回指标，不调用模型生成内容 */
  ragSearch: publicProcedure
    .input(z.object({
      query: z.string().min(2).max(200), subject: z.string().max(40).optional(),
      mode: z.enum(["auto", "local", "global"]).default("auto")
    }))
    .query(async ({ input }) => {
      const result = await retrieveGraphContext({ ...input, maxChars: 5_000 });
      return {
        available: result.available, mode: result.mode, graphVersion: result.graphVersion,
        evidence: result.evidence, citations: result.citations, reason: result.reason, metrics: result.metrics
      };
    }),

  /** 二期社区摘要，供社区着色图例与折叠卡片使用 */
  communities: publicProcedure
    .input(z.object({
      minSize: z.number().int().min(1).max(1000).default(1),
      limit: z.number().int().min(1).max(500).default(30)
    }).optional())
    .query(({ input }) => listCommunities({ minSize: input?.minSize ?? 1, limit: input?.limit ?? 30 })),

  /** 单个社区及其代表节点 */
  community: publicProcedure
    .input(z.object({
      communityId: z.number().int().positive(),
      nodeLimit: z.number().int().min(1).max(100).default(30)
    }))
    .query(({ input }) => communityDetail(input)),

  /** 种子实体搜索（左栏搜索框） */
  searchNodes: publicProcedure
    .input(z.object({
      query: z.string().min(1).max(60),
      types: z.array(gNodeType).max(8).optional(),
      subject: z.string().max(40).optional(),
      limit: z.number().int().min(1).max(20).default(10)
    }))
    .query(({ input }) => searchNodes(input)),

  /** 以某实体为中心的子图（主视图） */
  neighborhood: publicProcedure
    .input(z.object({
      centerType: gNodeType,
      centerId: z.string().min(1).max(191),
      depth: z.number().int().min(1).max(3).default(2),
      // 默认 1：设为 2 会把只连学科的资源/期刊/动态全滤掉，用户会以为"勾了却没数据"
      minDegree: z.number().int().min(1).max(20).default(1),
      includeTypes: z.array(gNodeType).max(8).optional(),
      maxNodes: z.number().int().min(20).max(300).default(120)
    }))
    .query(({ input }) => neighborhood(input)),

  /** 展开「其余 N 个」聚合节点，增量返回下一批 */
  expandCluster: publicProcedure
    .input(z.object({
      graphVersion: z.number().int().positive().max(2_147_483_647).optional(),
      parentType: gNodeType,
      parentId: z.string().min(1).max(191),
      nodeType: gNodeType,
      offset: z.number().int().min(0).max(2000).default(0),
      limit: z.number().int().min(1).max(30).default(20)
    }))
    .query(({ input }) => expandCluster(input)),

  /** 右栏节点详情 */
  nodeDetail: publicProcedure
    .input(z.object({ nodeType: gNodeType, entityId: z.string().min(1).max(191) }))
    .query(({ input }) => nodeDetail(input)),

  /** 关系证据：这条连线凭什么存在 */
  edgeEvidence: publicProcedure
    .input(z.object({
      sourceType: gNodeType, sourceId: z.string().min(1).max(191),
      targetType: gNodeType, targetId: z.string().min(1).max(191)
    }))
    .query(({ input }) => edgeEvidence(input)),

  /** 两实体间最短关联路径 */
  shortestPath: publicProcedure
    .input(z.object({
      fromType: gNodeType, fromId: z.string().min(1).max(191),
      toType: gNodeType, toId: z.string().min(1).max(191)
    }))
    .query(({ input }) => shortestPath(input)),

  /** 重建图谱：仅管理员；版本化构建，失败不影响线上在用版本 */
  rebuild: adminProcedure.mutation(async ({ ctx }) => {
    const result = await buildGraph(ctx.user.id);
    invalidateGraphVersionCache();
    return { ok: true, version: result.version, nodeCount: result.nodeCount, edgeCount: result.edgeCount, stats: result.stats };
  }),

  /** 三期增量同步：无业务变化时复用 active 版本，不制造空版本 */
  sync: adminProcedure.mutation(async ({ ctx }) => {
    const result = await syncGraphIncrementally(ctx.user.id);
    invalidateGraphVersionCache();
    return {
      ok: true, status: result.status, version: result.version, attemptVersion: result.attemptVersion,
      nodeCount: result.nodeCount, edgeCount: result.edgeCount,
      changeSet: result.changeSet, fingerprint: result.fingerprint
    };
  })
});
