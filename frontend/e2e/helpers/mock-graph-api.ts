import type { Page, Route } from "@playwright/test";

const VERSION = 7;

const overview = {
  version: VERSION,
  ready: true,
  nodesByType: { subject: 1, expert: 1, journal: 1, resource: 0, event: 0, news: 0, area: 0, institution: 0 },
  nodeCount: 3,
  edgeCount: 4,
  communityCount: 2
};

const communities = {
  version: VERSION,
  items: [
    { communityId: 1, label: "中心社区", summary: "中心学科", size: 1, importance: 1, level: 0 },
    { communityId: 2, label: "研究共同体", summary: "专家与期刊", size: 2, importance: 0.8, level: 0 }
  ]
};

const neighborhood = {
  version: VERSION,
  nodes: [
    { key: "subject:哲学", nodeType: "subject", entityId: "哲学", label: "哲学", subject: "哲学", degree: 2, weight: 2, year: null, communityId: 1, hop: 0 },
    { key: "expert:1", nodeType: "expert", entityId: "1", label: "测试专家", subject: "哲学", degree: 2, weight: 1.5, year: null, communityId: 2, hop: 1 },
    { key: "journal:1", nodeType: "journal", entityId: "1", label: "学术期刊", subject: "哲学", degree: 1, weight: 1, year: 2026, communityId: 2, hop: 1 }
  ],
  edges: [
    { source: "subject:哲学", target: "expert:1", edgeType: "subject_expert", edgeLabel: "学科专家", weight: 1, confidence: 1 },
    { source: "expert:1", target: "journal:1", edgeType: "publishes", edgeLabel: "投稿关系", weight: 0.8, confidence: 0.9 }
  ],
  clusters: [],
  stats: { returned: 3, truncated: false }
};

function procedureInput(route: Route, procedureIndex: number): { query?: string; mode?: "auto" | "local" | "global" } {
  try {
    const raw = new URL(route.request().url()).searchParams.get("input") ?? route.request().postData();
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    const indexed = parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)[String(procedureIndex)]
      : undefined;
    const findGraphInput = (value: unknown): { query?: string; mode?: "auto" | "local" | "global" } | undefined => {
      if (!value || typeof value !== "object") return undefined;
      const record = value as Record<string, unknown>;
      const query = typeof record.query === "string" ? record.query : undefined;
      const mode = record.mode === "auto" || record.mode === "local" || record.mode === "global" ? record.mode : undefined;
      if (query || mode) return { query, mode };
      for (const child of Object.values(record)) {
        const found = findGraphInput(child);
        if (found) return found;
      }
      return undefined;
    };
    return findGraphInput(indexed) ?? findGraphInput(parsed) ?? {};
  } catch {
    return {};
  }
}

function graphRagResult(query: string, requestedMode: "auto" | "local" | "global" = "auto") {
  const mode = requestedMode === "global" ? "global" as const : "local" as const;
  if (query.includes("zzzz")) {
    return {
      available: false,
      mode,
      graphVersion: VERSION,
      evidence: [],
      citations: [],
      reason: "no_relevant_graph_evidence",
      metrics: { seedCount: 0, nodeCount: 0, edgeCount: 0, communityCount: 0, contextChars: 0 }
    };
  }
  return {
    available: true,
    mode,
    graphVersion: VERSION,
    evidence: [{
      kind: mode === "global" ? "community" as const : "edge" as const,
      title: mode === "global" ? "哲学研究共同体" : "专家与期刊关联",
      text: mode === "global" ? "哲学社区汇集专家、期刊与主要研究方向。" : "专家与期刊之间存在可追溯的投稿关系。",
      sourceKeys: ["expert:1", "journal:1"],
      relation: mode === "global" ? undefined : "投稿关系",
      confidence: 0.9
    }],
    citations: [{ title: "测试专家" }],
    reason: "ok",
    metrics: { seedCount: 1, nodeCount: 2, edgeCount: 1, communityCount: mode === "global" ? 1 : 0, contextChars: 42 }
  };
}

/** Stable Graph fixtures keep UI regressions independent from a developer's local graph build state. */
export async function mockGraphApi(page: Page): Promise<void> {
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const marker = "/trpc/";
    const procedurePath = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(marker) + marker.length));
    const procedures = procedurePath.split(",");
    if (!procedures.some((procedure) => procedure.startsWith("graph."))) {
      await route.continue();
      return;
    }
    const dataFor = (procedure: string, index: number) => {
      if (procedure === "auth.oauthMe") return { user: null };
      if (procedure === "localAuth.currentUser") return null;
      if (procedure === "notifications.listMine") return [];
      if (procedure === "graph.overview") return overview;
      if (procedure === "graph.communities") return communities;
      if (procedure === "graph.neighborhood") return neighborhood;
      if (procedure === "graph.declareExport") {
        const input = JSON.parse(route.request().postData() ?? "{}")[index];
        return { recorded: true, semantics: "client_export_intent", contentVerified: false, graphVersion: input.graphVersion };
      }
      if (procedure === "graph.nodeDetail") return { summary: "固定夹具节点详情", neighborsByType: { subject: 1, journal: 1 } };
      if (procedure === "graph.ragSearch") {
        const input = procedureInput(route, index);
        return graphRagResult(input.query ?? "", input.mode);
      }
      return null;
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(procedures.map((procedure, index) => ({ result: { data: dataFor(procedure, index) } })))
    });
  });
}
