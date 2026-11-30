import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import { Link, useNavigate, useSearchParams } from "react-router";
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force";
import type { SimulationNodeDatum } from "d3-force";
import { api, canUseApi } from "@/lib/api";
import { GraphRelationEvidence } from "@/components/common/GraphRelationEvidence";
import { isSourceDetailPath } from "@/lib/citation-links";
import { createGraphRequestGuard, graphExportReadiness, performAuditedGraphDownload, type GraphExportFile } from "@/lib/graph-export";
import {
  createCsv,
  downloadTextFile,
  MAX_SAVED_GRAPH_VIEWS,
  readSavedGraphViews,
  writeSavedGraphViews,
  type GraphNodeType,
  type GraphViewSnapshot,
  type SavedGraphView
} from "@/lib/graph-portability";

// 知识图谱工作台（一期）。
//
// 布局选型：d3-force（~10KB，ISC 许可）。对比过 Cytoscape.js（~350KB，自带渲染层，
// 与 React 状态管理冲突）与 Sigma.js+Graphology（~200KB，WebGL 渲染，定制成本高）——
// 本页节点上限 300，SVG 完全够用，力导向只要布局引擎，渲染留在 React 手里最可控。
// 布局用「静态预计算」：数据到达后一次性 tick 收敛再渲染，不做持续动画（动画期会抖）。
//
// 数据全部来自物化图谱（graph.* 接口，active 版本）；后端不可用只显示明确状态，不摆假数据。

type NodeType = GraphNodeType;

interface GNode {
  key: string; nodeType: NodeType; entityId: string; label: string;
  subject: string | null; degree: number; weight: number; year: number | null;
  communityId: number | null; hop: number; detailUrl?: string;
}
interface GEdge { source: string; target: string; edgeType: string; edgeLabel: string; weight: number; confidence: number }
interface GCluster { key: string; parentKey: string; nodeType: string; count: number }
interface GCommunity { communityId: number; label: string; summary: string | null; size: number; importance: number; level: number }
interface GRagEvidence {
  kind: "node" | "edge" | "community"; title: string; text: string;
  sourceKeys: string[]; relation?: string; confidence: number;
}
interface GRagResult {
  available: boolean; mode: "local" | "global"; graphVersion: number | null;
  evidence: GRagEvidence[]; citations: { title: string; detailUrl?: string }[];
  reason: "ok" | "graph_not_ready" | "no_relevant_graph_evidence";
  metrics: { seedCount: number; nodeCount: number; edgeCount: number; communityCount: number; contextChars: number };
}
interface SimNode extends SimulationNodeDatum { key: string }

const TYPE_META: Record<NodeType, { label: string; color: string }> = {
  subject:     { label: "学科",     color: "#1789ee" },
  expert:      { label: "专家",     color: "#7c5cff" },
  journal:     { label: "期刊",     color: "#0fae8a" },
  resource:    { label: "资源",     color: "#f0842b" },
  event:       { label: "活动",     color: "#d4589e" },
  news:        { label: "前沿",     color: "#c9a227" },
  area:        { label: "研究方向", color: "#3fb0c9" },
  institution: { label: "机构",     color: "#5b6ee1" }
};
const ALL_TYPES = Object.keys(TYPE_META) as NodeType[];
const COMMUNITY_COLORS = ["#1769aa", "#8b5cf6", "#0b8f72", "#d66a1f", "#c13f81", "#9a7b00", "#087f9c", "#4f5fc4", "#b34a3c", "#587b24"];
const communityColor = (communityId: number | null) => communityId === null ? "#8497aa" : COMMUNITY_COLORS[(communityId - 1) % COMMUNITY_COLORS.length]!;
const W = 980, H = 640;
const graphDownloadFilename = (subject: string, extension: "json" | "csv") => `knowledge-graph-${subject}.${extension}`;

export function Graph() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const initialSavedViews = useMemo(() => readSavedGraphViews(), []);
  const restoredView = useMemo(() => {
    const requestedViewId = params.get("view");
    return requestedViewId ? initialSavedViews.find((view) => view.id === requestedViewId) ?? null : null;
  }, [initialSavedViews, params]);
  // 兼容旧链接 ?subject=哲学；新格式 ?center=expert:42
  const initialCenter = (() => {
    if (restoredView) return restoredView.center;
    const c = params.get("center");
    if (c && c.includes(":")) { const [t, ...rest] = c.split(":"); return { type: t as NodeType, id: rest.join(":") }; }
    const s = params.get("subject");
    return { type: "subject" as NodeType, id: s && s !== "全部学科" ? s : "哲学" };
  })();

  const [center, setCenter] = useState<{ type: NodeType; id: string }>(initialCenter);
  const [depth, setDepth] = useState(restoredView?.depth ?? 2);
  const [minDegree, setMinDegree] = useState(restoredView?.minDegree ?? 1);
  const [activeTypes, setActiveTypes] = useState<Set<NodeType>>(new Set(restoredView?.activeTypes ?? ALL_TYPES));
  const [colorMode, setColorMode] = useState<"community" | "type">(restoredView?.colorMode ?? "community");
  const [hiddenCommunities, setHiddenCommunities] = useState<Set<number>>(new Set(restoredView?.hiddenCommunities ?? []));
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [pathMode, setPathMode] = useState(false);
  const [pathResult, setPathResult] = useState<{ nodes: GNode[]; edges: GEdge[] } | null>(null);
  const [expansion, setExpansion] = useState<{ token: number; nodes: GNode[]; edges: GEdge[] } | null>(null);
  const [expansionBusy, setExpansionBusy] = useState(false);
  const expansionInFlight = useRef(false);
  const [searchText, setSearchText] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>(new Map());
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [ragText, setRagText] = useState("");
  const [ragMode, setRagMode] = useState<"auto" | "local" | "global">(restoredView?.ragMode ?? "auto");
  const [ragResult, setRagResult] = useState<GRagResult | null>(null);
  const [ragResultQuery, setRagResultQuery] = useState("");
  const [ragRequestedMode, setRagRequestedMode] = useState<"auto" | "local" | "global">(restoredView?.ragMode ?? "auto");
  const [ragBusy, setRagBusy] = useState(false);
  const [ragError, setRagError] = useState("");
  const [ragResultToken, setRagResultToken] = useState<number | null>(null);
  const ragInFlight = useRef(false);
  const [exportPending, setExportPending] = useState(false);
  const [exportError, setExportError] = useState("");
  const exportInFlight = useRef(false);
  const graphDataGuard = useRef(createGraphRequestGuard());
  const readGuard = useRef(createGraphRequestGuard());
  const exportGuard = useRef(createGraphRequestGuard());
  const [savedViews, setSavedViews] = useState<SavedGraphView[]>(initialSavedViews);
  const [activeSavedViewId, setActiveSavedViewId] = useState(restoredView?.id ?? "");
  const [viewName, setViewName] = useState("");
  const [portabilityNotice, setPortabilityNotice] = useState(restoredView ? `已从本机恢复视图「${restoredView.name}」。` : "");

  const overviewQuery = useQuery({ queryKey: ["graph-overview"], queryFn: () => api.graph.overview.query(), enabled: canUseApi(), staleTime: 60_000 });
  const communitiesQuery = useQuery({
    queryKey: ["graph-communities"],
    queryFn: () => api.graph.communities.query({ minSize: 1, limit: 500 }),
    enabled: canUseApi() && Boolean(overviewQuery.data?.ready), staleTime: 60_000
  });
  const graphQuery = useQuery({
    queryKey: ["graph-hood", center.type, center.id, depth, minDegree, overviewQuery.data?.version],
    queryFn: () => api.graph.neighborhood.query({ centerType: center.type, centerId: center.id, depth, minDegree, maxNodes: 160 }),
    enabled: canUseApi() && Boolean(overviewQuery.data?.ready)
  });
  const detailQuery = useQuery({
    queryKey: ["graph-detail", selectedKey],
    queryFn: () => {
      const [t, ...rest] = selectedKey!.split(":");
      return api.graph.nodeDetail.query({ nodeType: t as NodeType, entityId: rest.join(":") });
    },
    enabled: canUseApi() && Boolean(selectedKey)
  });
  const searchQuery = useQuery({
    queryKey: ["graph-search", searchText],
    queryFn: () => api.graph.searchNodes.query({ query: searchText, limit: 8 }),
    enabled: canUseApi() && searchText.trim().length >= 1
  });

  const readiness = graphExportReadiness(overviewQuery, graphQuery);
  graphDataGuard.current.update([center.type, center.id, depth, minDegree, graphQuery.data, graphQuery.dataUpdatedAt,
    graphQuery.isFetching, graphQuery.isError, overviewQuery.data?.version, overviewQuery.dataUpdatedAt,
    overviewQuery.isFetching, overviewQuery.isError]);
  const graphDataToken = graphDataGuard.current.capture();
  readGuard.current.update([graphDataToken, [...activeTypes].sort().join(","), [...hiddenCommunities].sort().join(","), ragMode]);
  const readToken = readGuard.current.capture();
  const extraNodes = expansion?.token === graphDataToken ? expansion.nodes : [];
  const extraEdges = expansion?.token === graphDataToken ? expansion.edges : [];

  // Display filters and retrieval modes keep fetched graph data; refreshes replace its snapshot.
  useEffect(() => {
    setExpansion(null);
    setPathResult(null); setSelectedKey(null);
  }, [graphDataToken]);
  useEffect(() => {
    setExpansionBusy(false); expansionInFlight.current = false;
    setRagResult(null); setRagResultToken(null); setRagResultQuery(""); setRagError("");
    setRagBusy(false); ragInFlight.current = false;
    setExportError("");
  }, [readToken]);
  useEffect(() => () => { graphDataGuard.current.invalidate(); readGuard.current.invalidate(); exportGuard.current.invalidate(); }, []);

  // 合并主查询与增量展开的节点/边；类型过滤在前端即时生效（0 延迟反馈）
  const centerKey = `${center.type}:${center.id}`;
  const merged = useMemo(() => {
    const base = graphQuery.data;
    if (!base) return { nodes: [] as GNode[], edges: [] as GEdge[], clusters: [] as GCluster[] };
    const nodeMap = new Map<string, GNode>();
    for (const n of base.nodes as GNode[]) nodeMap.set(n.key, n);
    for (const n of extraNodes) if (!nodeMap.has(n.key)) nodeMap.set(n.key, n);
    const visible = new Set([...nodeMap.keys()].filter((k) => {
      const node = nodeMap.get(k)!;
      return k === centerKey || (activeTypes.has(node.nodeType) && (node.communityId === null || !hiddenCommunities.has(node.communityId)));
    }));
    const edges = [...new Map([...(base.edges as GEdge[]), ...extraEdges]
      .filter((e) => visible.has(e.source) && visible.has(e.target))
      .map((edge) => [[edge.source, edge.target].sort().join("~") + ":" + edge.edgeType, edge])).values()];
    return {
      nodes: [...visible].map((k) => nodeMap.get(k)!),
      edges,
      clusters: (base.clusters as GCluster[]).filter((c) => visible.has(c.parentKey) && activeTypes.has(c.nodeType as NodeType))
    };
  }, [graphQuery.data, expansion, graphDataToken, activeTypes, hiddenCommunities, centerKey]);

  // 力导向静态布局：数据变化时一次性收敛；旧坐标作为新布局初值，减少跳变
  useEffect(() => {
    if (!merged.nodes.length) { setPositions(new Map()); return; }
    setPositions((prev) => {
      const simNodes: SimNode[] = merged.nodes.map((n, i) => ({
        key: n.key,
        x: prev.get(n.key)?.x ?? W / 2 + Math.sin(i * 2.4) * (90 + (i % 5) * 24),
        y: prev.get(n.key)?.y ?? H / 2 + Math.cos(i * 2.4) * (80 + (i % 4) * 22)
      }));
      for (const sn of simNodes) if (sn.key === centerKey) { sn.fx = W / 2; sn.fy = H / 2; }
      const maxDegree = Math.max(1, ...merged.nodes.map((n) => n.degree));
      const degreeOf = new Map(merged.nodes.map((n) => [n.key, n.degree]));
      const sim = forceSimulation(simNodes)
        .force("link", forceLink(merged.edges.map((e) => ({ source: e.source, target: e.target, weight: e.weight })))
          .id((d) => (d as SimNode).key)
          .distance((l) => 62 + 90 / (((l as unknown as { weight: number }).weight) || 1))
          .strength(0.35))
        .force("charge", forceManyBody().strength(-150).theta(0.9))
        .force("collide", forceCollide((d) => 6 + 12 * Math.sqrt((degreeOf.get((d as SimNode).key) ?? 1) / maxDegree) + 7))
        .force("x", forceX(W / 2).strength(0.05))
        .force("y", forceY(H / 2).strength(0.065))
        .stop();
      const ticks = Math.min(220, 90 + merged.nodes.length);
      for (let i = 0; i < ticks; i++) sim.tick();
      return new Map(simNodes.map((sn) => [sn.key, { x: sn.x ?? W / 2, y: sn.y ?? H / 2 }]));
    });
  }, [merged, centerKey]);

  // 平移缩放（滚轮以指针为锚点）与节点拖拽
  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<{ mode: "pan" | "node"; key?: string; startX: number; startY: number; ox: number; oy: number; moved: boolean } | null>(null);
  const onWheel = useCallback((event: React.WheelEvent) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const px = (event.clientX - rect.left) * (W / rect.width);
    const py = (event.clientY - rect.top) * (H / rect.height);
    setView((v) => {
      const k = Math.min(3, Math.max(0.35, v.k * (event.deltaY < 0 ? 1.12 : 0.89)));
      const gx = (px - v.x) / v.k, gy = (py - v.y) / v.k;
      return { k, x: px - gx * k, y: py - gy * k };
    });
  }, []);
  const onPointerDownBg = (event: React.PointerEvent) => {
    dragRef.current = { mode: "pan", startX: event.clientX, startY: event.clientY, ox: view.x, oy: view.y, moved: false };
  };
  const onPointerDownNode = (event: React.PointerEvent, k: string) => {
    event.stopPropagation();
    const p = positions.get(k); if (!p) return;
    dragRef.current = { mode: "node", key: k, startX: event.clientX, startY: event.clientY, ox: p.x, oy: p.y, moved: false };
  };
  const onPointerMove = (event: React.PointerEvent) => {
    const d = dragRef.current; if (!d || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const dx = (event.clientX - d.startX) * (W / rect.width);
    const dy = (event.clientY - d.startY) * (H / rect.height);
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    if (d.mode === "pan") setView((v) => ({ ...v, x: d.ox + dx, y: d.oy + dy }));
    else if (d.key) setPositions((prev) => { const next = new Map(prev); next.set(d.key!, { x: d.ox + dx / view.k, y: d.oy + dy / view.k }); return next; });
  };
  const onPointerUp = () => { setTimeout(() => { dragRef.current = null; }, 0); };

  // 点击节点：常规=选中；路径模式=以先前选中为起点求最短路径
  const clickNode = async (n: GNode) => {
    if (dragRef.current?.moved) return;   // 拖拽结束不当作点击
    if (pathMode && selectedKey && selectedKey !== n.key) {
      const [ft, ...fr] = selectedKey.split(":");
      const token = readGuard.current.capture();
      try {
        const result = await api.graph.shortestPath.query({ fromType: ft as NodeType, fromId: fr.join(":"), toType: n.nodeType, toId: n.entityId });
        if (!readGuard.current.isCurrent(token)) return;
        setPathResult(result.found ? { nodes: result.nodes as GNode[], edges: result.edges as GEdge[] } : null);
        setPathMode(false);
        if (!result.found) window.alert("这两个实体在图谱中没有找到关联路径。");
      } catch {
        if (readGuard.current.isCurrent(token)) setPortabilityNotice("关联路径读取失败，请重试。");
      }
      return;
    }
    setSelectedKey(n.key);
    setPathResult(null);
  };
  const expandClusterNodes = async (c: GCluster) => {
    if (!readiness.ready || expansionInFlight.current) return;
    const token = readGuard.current.capture();
    expansionInFlight.current = true; setExpansionBusy(true);
    const [pt, ...pr] = c.parentKey.split(":");
    const already = extraNodes.filter((n) => n.nodeType === c.nodeType).length;
    try {
      const result = await api.graph.expandCluster.query({ graphVersion: readiness.version!, parentType: pt as NodeType, parentId: pr.join(":"), nodeType: c.nodeType as NodeType, offset: 15 + already, limit: 12 });
      if (!readGuard.current.isCurrent(token)) return;
      if (result.version !== readiness.version) throw new Error("Graph expansion version mismatch");
      setExpansion((prev) => {
        const previous = prev?.token === graphDataToken ? prev : { token: graphDataToken, nodes: [], edges: [] };
        const nodes = [...new Map([...previous.nodes, ...result.nodes as GNode[]].map((node) => [node.key, node])).values()];
        const edges = [...new Map([...previous.edges, ...result.edges as GEdge[]].map((edge) => [[edge.source, edge.target].sort().join("~") + ":" + edge.edgeType, edge])).values()];
        return { token: graphDataToken, nodes, edges };
      });
    } catch {
      if (readGuard.current.isCurrent(token)) {
        setExpansion(null);
        setExportError("展开失败或图谱已变化，请重新加载后导出。");
      }
    } finally {
      if (readGuard.current.isCurrent(token)) { expansionInFlight.current = false; setExpansionBusy(false); }
    }
  };

  const maxDegree = Math.max(1, ...merged.nodes.map((n) => n.degree));
  const nodeR = (n: GNode) => 6 + 12 * Math.sqrt(n.degree / maxDegree);
  const pathEdgeSet = useMemo(() => new Set((pathResult?.edges ?? []).map((e) => [e.source, e.target].sort().join("~"))), [pathResult]);
  const pathNodeSet = useMemo(() => new Set((pathResult?.nodes ?? []).map((n) => n.key)), [pathResult]);
  const neighborSet = useMemo(() => {
    if (!hoverKey) return null;
    const set = new Set([hoverKey]);
    for (const e of merged.edges) { if (e.source === hoverKey) set.add(e.target); if (e.target === hoverKey) set.add(e.source); }
    return set;
  }, [hoverKey, merged.edges]);

  const selected = selectedKey ? merged.nodes.find((n) => n.key === selectedKey) ?? null : null;
  const selectedEdges = useMemo(() => selectedKey ? merged.edges.filter((e) => e.source === selectedKey || e.target === selectedKey).slice(0, 8) : [], [selectedKey, merged.edges]);
  const overview = overviewQuery.data;
  const communities = (communitiesQuery.data?.items ?? []) as GCommunity[];
  const communityById = useMemo(() => new Map(communities.map((community) => [community.communityId, community])), [communities]);
  const toggleCommunity = (communityId: number) => setHiddenCommunities((previous) => {
    const next = new Set(previous);
    if (next.has(communityId)) next.delete(communityId); else next.add(communityId);
    return next;
  });
  const runGraphRag = async (event: React.FormEvent) => {
    event.preventDefault();
    const query = ragText.trim();
    if (query.length < 2 || ragInFlight.current || !readiness.ready) return;
    const token = readGuard.current.capture();
    ragInFlight.current = true;
    const requestedMode = ragMode;
    setRagBusy(true); setRagError(""); setRagResult(null); setRagResultQuery("");
    try {
      const result = await api.graph.ragSearch.query({
        query, mode: ragMode,
        ...(center.type === "subject" ? { subject: center.id } : {})
      });
      if (!readGuard.current.isCurrent(token)) return;
      if (result.graphVersion !== readiness.version) {
        setRagError("图谱检索版本已过期，请重新加载后重试。");
        setExportError("图谱版本已变化，请重新加载后检索或导出。");
        return;
      }
      setRagResult(result as GRagResult);
      setRagResultToken(token);
      setRagResultQuery(query);
      setRagRequestedMode(requestedMode);
    } catch {
      if (!readGuard.current.isCurrent(token)) return;
      setRagResult(null);
      setRagError("图谱检索暂时失败，请稍后重试。");
    } finally {
      if (readGuard.current.isCurrent(token)) { setRagBusy(false); ragInFlight.current = false; }
    }
  };
  const focusEvidenceEntity = (sourceKey: string) => {
    const [type, ...rest] = sourceKey.split(":");
    if (!ALL_TYPES.includes(type as NodeType) || !rest.length) return;
    const id = rest.join(":");
    setCenter({ type: type as NodeType, id });
    setActiveSavedViewId("");
    navigate(`/graph?center=${encodeURIComponent(`${type}:${id}`)}`, { replace: true });
  };

  const currentSnapshot = (): GraphViewSnapshot => ({
    center,
    depth,
    minDegree,
    activeTypes: ALL_TYPES.filter((type) => activeTypes.has(type)),
    colorMode,
    hiddenCommunities: [...hiddenCommunities].sort((a, b) => a - b),
    ragMode
  });
  const persistSavedViews = (next: SavedGraphView[]): boolean => {
    try {
      writeSavedGraphViews(next);
      setSavedViews(next);
      return true;
    } catch {
      setPortabilityNotice("浏览器未能写入本地存储，视图没有保存；请检查隐私模式或存储空间。");
      return false;
    }
  };
  const saveCurrentView = () => {
    const name = viewName.trim();
    if (!name) { setPortabilityNotice("请先填写视图名称，再保存当前筛选条件。"); return; }
    if (name.length > 40) { setPortabilityNotice("视图名称不能超过 40 个字符。"); return; }
    const existing = savedViews.find((view) => view.name === name);
    if (!existing && savedViews.length >= MAX_SAVED_GRAPH_VIEWS) {
      setPortabilityNotice(`本机最多保存 ${MAX_SAVED_GRAPH_VIEWS} 个视图，请先删除不再使用的视图。`);
      return;
    }
    const id = existing?.id ?? (window.crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const nextView: SavedGraphView = {
      schemaVersion: 1,
      id,
      name,
      graphVersion: readiness.version,
      savedAt: new Date().toISOString(),
      ...currentSnapshot()
    };
    const next = existing
      ? savedViews.map((view) => view.id === existing.id ? nextView : view)
      : [nextView, ...savedViews];
    if (!persistSavedViews(next)) return;
    setActiveSavedViewId(id);
    setViewName("");
    setPortabilityNotice(existing ? `已更新本机视图「${name}」。` : `已保存本机视图「${name}」。`);
    navigate(`/graph?center=${encodeURIComponent(`${center.type}:${center.id}`)}&view=${encodeURIComponent(id)}`, { replace: true });
  };
  const loadSavedView = (saved: SavedGraphView) => {
    setCenter(saved.center);
    setDepth(saved.depth);
    setMinDegree(saved.minDegree);
    setActiveTypes(new Set(saved.activeTypes));
    setColorMode(saved.colorMode);
    setHiddenCommunities(new Set(saved.hiddenCommunities));
    setRagMode(saved.ragMode);
    setRagText(""); setRagResult(null); setRagResultQuery(""); setRagRequestedMode(saved.ragMode); setRagError("");
    setView({ x: 0, y: 0, k: 1 });
    setActiveSavedViewId(saved.id);
    setPortabilityNotice(`已加载本机视图「${saved.name}」。`);
    navigate(`/graph?center=${encodeURIComponent(`${saved.center.type}:${saved.center.id}`)}&view=${encodeURIComponent(saved.id)}`, { replace: true });
  };
  const deleteSavedView = (saved: SavedGraphView) => {
    const next = savedViews.filter((view) => view.id !== saved.id);
    if (!persistSavedViews(next)) return;
    if (activeSavedViewId === saved.id) {
      setActiveSavedViewId("");
      navigate(`/graph?center=${encodeURIComponent(`${center.type}:${center.id}`)}`, { replace: true });
    }
    setPortabilityNotice(`已从本机删除视图「${saved.name}」。`);
  };

  const exportAvailable = Boolean(canUseApi() && readiness.ready && !expansionBusy && !exportPending && !exportError);
  const graphDataAvailable = exportAvailable && merged.nodes.length > 0;
  const relationDataAvailable = graphDataAvailable && merged.edges.length > 0;
  const evidenceDataAvailable = Boolean(exportAvailable && !ragBusy && ragResultToken === readToken
    && ragResult?.available && ragResult.graphVersion === readiness.version && ragResult.evidence.length > 0);
  exportGuard.current.update([readToken, merged, ragResult, ragBusy, expansionBusy, colorMode, activeSavedViewId, savedViews]);
  const downloadGraph = async (file: GraphExportFile, subject: string, notice: string) => {
    if (exportInFlight.current) return;
    const token = exportGuard.current.capture();
    exportInFlight.current = true; setExportPending(true); setExportError("");
    try {
      const downloaded = await performAuditedGraphDownload(file, {
        isCurrent: () => exportGuard.current.isCurrent(token),
        audit: (input) => api.graph.declareExport.mutate(input),
        download: () => downloadTextFile(graphDownloadFilename(subject, file.format), file.text, file.format === "json" ? "application/json" : "text/csv")
      });
      if (downloaded) setPortabilityNotice(notice);
      else setPortabilityNotice("视图或数据已变化，本次未下载，请重新导出。");
    } catch (error) {
      if (exportGuard.current.isCurrent(token)) setExportError(error instanceof TRPCClientError && ["CONFLICT", "BAD_REQUEST"].includes(error.data?.code ?? "")
        ? error.message : "导出确认失败，本次未下载，请重试。");
    } finally {
      exportInFlight.current = false; setExportPending(false);
    }
  };
  const loadedSavedView = savedViews.find((saved) => saved.id === activeSavedViewId) ?? null;
  const activeSavedViewModified = Boolean(loadedSavedView && (
    loadedSavedView.center.type !== center.type
    || loadedSavedView.center.id !== center.id
    || loadedSavedView.depth !== depth
    || loadedSavedView.minDegree !== minDegree
    || loadedSavedView.colorMode !== colorMode
    || loadedSavedView.ragMode !== ragMode
    || loadedSavedView.activeTypes.length !== activeTypes.size
    || loadedSavedView.activeTypes.some((type) => !activeTypes.has(type))
    || loadedSavedView.hiddenCommunities.length !== hiddenCommunities.size
    || loadedSavedView.hiddenCommunities.some((communityId) => !hiddenCommunities.has(communityId))
  ));
  // 一旦用户手动改变任一保存字段，导出不再挂旧视图名，避免制造错误的来源元数据。
  const activeSavedView = activeSavedViewModified ? null : loadedSavedView;
  const exportVisibleGraphJson = () => {
    if (!graphDataAvailable) { setPortabilityNotice("当前没有可见子图，未生成导出文件。"); return; }
    const payload = {
      schemaVersion: 1,
      kind: "visible-subgraph",
      exportedAt: new Date().toISOString(),
      graphVersion: readiness.version,
      savedViewName: activeSavedView?.name ?? null,
      view: currentSnapshot(),
      counts: { nodes: merged.nodes.length, edges: merged.edges.length },
      nodes: merged.nodes.map((node) => ({
        ...node,
        position: positions.has(node.key)
          ? { x: Math.round(positions.get(node.key)!.x * 100) / 100, y: Math.round(positions.get(node.key)!.y * 100) / 100 }
          : null
      })),
      edges: merged.edges
    };
    void downloadGraph({ text: `${JSON.stringify(payload, null, 2)}\n`, kind: "visible-subgraph", format: "json",
      graphVersion: readiness.version!, nodeCount: merged.nodes.length, edgeCount: merged.edges.length, evidenceCount: 0 },
    "visible-subgraph", `已导出 ${merged.nodes.length} 个可见实体和 ${merged.edges.length} 条关系。`);
  };
  const exportRelationsCsv = () => {
    if (!relationDataAvailable) { setPortabilityNotice("当前可见子图没有关系，未生成 CSV 文件。"); return; }
    const exportedAt = new Date().toISOString();
    const labels = new Map(merged.nodes.map((node) => [node.key, node.label]));
    const rows = merged.edges.map((edge) => [
      activeSavedView?.name ?? "", edge.source, labels.get(edge.source) ?? "", edge.target, labels.get(edge.target) ?? "",
      edge.edgeType, edge.edgeLabel, edge.weight, edge.confidence, readiness.version, exportedAt
    ]);
    void downloadGraph({ text: createCsv(["view_name", "source_key", "source_label", "target_key", "target_label", "edge_type", "edge_label", "weight", "confidence", "graph_version", "exported_at"], rows),
      kind: "visible-relations", format: "csv", graphVersion: readiness.version!, nodeCount: 0, edgeCount: merged.edges.length, evidenceCount: 0 },
    "visible-relations", `已导出当前可见子图的 ${merged.edges.length} 条关系。`);
  };
  const evidencePayload = () => ragResult ? {
    schemaVersion: 1,
    kind: "graphrag-evidence",
    exportedAt: new Date().toISOString(),
    graphVersion: ragResult.graphVersion,
    query: ragResultQuery,
    requestedMode: ragRequestedMode,
    resultMode: ragResult.mode,
    reason: ragResult.reason,
    metrics: ragResult.metrics,
    evidence: ragResult.evidence,
    citations: ragResult.citations
  } : null;
  const exportEvidenceJson = () => {
    const payload = evidencePayload();
    if (!evidenceDataAvailable || !payload) { setPortabilityNotice("当前没有检索证据，未生成导出文件。"); return; }
    void downloadGraph({ text: `${JSON.stringify(payload, null, 2)}\n`, kind: "search-evidence", format: "json",
      graphVersion: ragResult!.graphVersion!, nodeCount: 0, edgeCount: 0, evidenceCount: ragResult!.evidence.length },
    "search-evidence", `已导出本次检索的 ${ragResult!.evidence.length} 条证据。`);
  };
  const exportEvidenceCsv = () => {
    if (!evidenceDataAvailable || !ragResult) { setPortabilityNotice("当前没有检索证据，未生成 CSV 文件。"); return; }
    const exportedAt = new Date().toISOString();
    const rows = ragResult.evidence.map((item) => [
      ragResultQuery, item.kind, item.title, item.text, item.relation ?? "", item.confidence,
      item.sourceKeys.join(" | "), ragResult.graphVersion ?? "", exportedAt
    ]);
    void downloadGraph({ text: createCsv(["query", "kind", "title", "text", "relation", "confidence", "source_keys", "graph_version", "exported_at"], rows),
      kind: "search-evidence", format: "csv", graphVersion: ragResult.graphVersion!, nodeCount: 0, edgeCount: 0, evidenceCount: ragResult.evidence.length },
    "search-evidence", `已导出本次检索的 ${ragResult.evidence.length} 条证据记录。`);
  };
  const graphExportHint = exportPending ? "正在确认导出…"
    : exportError ? "导出暂不可用，请处理下方错误后重试。"
    : readiness.reason === "version" ? "图谱版本已变化，请重新加载后导出。"
    : expansionBusy ? "正在展开图谱，完成前暂不可导出。"
    : overviewQuery.isFetching || graphQuery.isFetching || overviewQuery.isLoading || graphQuery.isLoading
    ? "图谱仍在加载，加载完成前不会导出不完整数据。"
    : overviewQuery.isError
      ? "图谱概况加载失败，视图保存与子图导出已禁用。"
      : !overview?.ready
        ? "当前没有可用的图谱数据，视图保存与子图导出已禁用。"
        : graphQuery.isError
          ? "当前子图加载失败，视图保存与子图导出已禁用，请重试数据加载。"
          : !merged.nodes.length
            ? "当前筛选下没有可见实体，视图保存与子图导出已禁用。"
            : !merged.edges.length
              ? "当前仅有可见实体但没有关系；子图 JSON 可导出，关系 CSV 已禁用。"
              : `当前可导出 ${merged.nodes.length} 个可见实体和 ${merged.edges.length} 条关系。`;
  const evidenceExportHint = !readiness.ready || exportPending || expansionBusy || exportError ? graphExportHint
    : ragBusy
    ? "正在检索关联证据，完成前不会导出旧结果。"
    : !ragResult
      ? "完成一次有证据的关联检索后，可导出证据 JSON 或 CSV。"
      : !evidenceDataAvailable
        ? "本次检索没有命中证据，证据导出已禁用，不会生成空文件。"
        : `当前可导出 ${ragResult.evidence.length} 条检索证据。`;

  return <>
    <section className="simple-hero graph-hero"><div className="container"><span>KNOWLEDGE GRAPH</span><h1>知识图谱工作台</h1><p>从任一实体出发，探索专家、期刊、资源与研究方向之间可追溯的真实关联</p></div></section>
    <section className="container page-content graph-workbench">
      {!canUseApi() ? <p className="graph-state">离线预览模式不提供图谱数据，请通过正式部署访问。</p> : null}
      {overviewQuery.isError ? <p className="graph-state">图谱概况加载失败。<button className="outline-btn" onClick={() => overviewQuery.refetch()}>重试</button></p> : null}
      {canUseApi() && overview && !overview.ready ? (
        <p className="graph-state">知识关系数据暂未就绪，请稍后再试或联系管理员。</p>
      ) : null}
      {graphQuery.isError ? <p className="graph-state">图谱数据加载失败。<button className="outline-btn" onClick={() => graphQuery.refetch()}>重试</button></p> : null}

      <div className="graph-layout">
        {/* 主画布 */}
        <div className="graph-canvas-wrap">
          {graphQuery.isLoading && overview?.ready ? <p className="graph-state">图谱计算中…</p> : null}
          {graphQuery.data && merged.nodes.length === 0 && !graphQuery.isLoading ? <p className="graph-state">当前筛选条件下没有可显示的实体，请降低「节点规模」或勾选更多类型。</p> : null}
          <svg
            ref={svgRef} viewBox={`0 0 ${W} ${H}`} className="graph-svg"
            role="img" aria-label={`知识图谱画布，当前显示 ${merged.nodes.length} 个节点，${merged.edges.length} 条关系${colorMode === "community" ? "，按社区着色" : "，按实体类型着色"}`}
            onWheel={onWheel} onPointerDown={onPointerDownBg} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerLeave={onPointerUp}
          >
            <defs>
              <filter id="nodeGlow" x="-60%" y="-60%" width="220%" height="220%">
                <feGaussianBlur stdDeviation="3.2" result="blur" /><feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
              </filter>
            </defs>
            <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
              {merged.edges.map((e) => {
                const a = positions.get(e.source), b = positions.get(e.target);
                if (!a || !b) return null;
                const onPath = pathEdgeSet.has([e.source, e.target].sort().join("~"));
                const dimmed = neighborSet ? !(neighborSet.has(e.source) && neighborSet.has(e.target)) : false;
                return (
                  <line key={`${e.source}~${e.target}~${e.edgeType}`}
                    x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                    className={`graph-edge${onPath ? " on-path" : ""}`}
                    strokeWidth={onPath ? 3 : 1 + Math.log(e.weight + 1)}
                    strokeOpacity={dimmed ? 0.05 : onPath ? 0.95 : 0.24 + e.confidence * 0.22}
                  >
                    <title>{e.edgeLabel}{e.confidence < 1 ? `（推断关系，置信度 ${Math.round(e.confidence * 100)}%）` : ""}</title>
                  </line>
                );
              })}
              {merged.clusters.map((c) => {
                const p = positions.get(c.parentKey);
                if (!p) return null;
                return (
                  <g key={c.key} className="graph-cluster" transform={`translate(${p.x + 34},${p.y + 26})`}
                    role="button" aria-label={`展开${TYPE_META[c.nodeType as NodeType]?.label ?? c.nodeType}`} aria-disabled={!readiness.ready || expansionBusy}
                    tabIndex={readiness.ready && !expansionBusy ? 0 : -1}
                    onClick={() => { if (readiness.ready && !expansionBusy) void expandClusterNodes(c); }}
                    onKeyDown={(event) => { if ((event.key === "Enter" || event.key === " ") && readiness.ready && !expansionBusy) { event.preventDefault(); void expandClusterNodes(c); } }}>
                    <circle r={13} /><text dy="4">+{Math.min(99, c.count)}</text>
                    <title>{!readiness.ready ? "图谱尚未就绪，暂不可展开" : expansionBusy ? "正在展开，请稍候" : `还有 ${c.count} 个${TYPE_META[c.nodeType as NodeType]?.label}，点击展开下一批`}</title>
                  </g>
                );
              })}
              {merged.nodes.map((n) => {
                const p = positions.get(n.key);
                if (!p) return null;
                const isCenter = n.key === centerKey;
                const onPath = pathNodeSet.has(n.key);
                const dimmed = neighborSet ? !neighborSet.has(n.key) : false;
                const r = nodeR(n);
                const community = n.communityId === null ? undefined : communityById.get(n.communityId);
                const fill = colorMode === "community" ? communityColor(n.communityId) : TYPE_META[n.nodeType].color;
                return (
                  <g key={n.key} transform={`translate(${p.x},${p.y})`}
                    data-community-id={n.communityId ?? "unassigned"}
                    className={`graph-node${isCenter ? " center" : ""}${selectedKey === n.key ? " selected" : ""}${onPath ? " on-path" : ""}`}
                    opacity={dimmed ? 0.13 : 1}
                    role="button" tabIndex={0} aria-label={`${n.label}，${TYPE_META[n.nodeType].label}，${n.degree} 个关联${community ? `，属于社区 ${community.label}` : ""}`}
                    onPointerDown={(event) => onPointerDownNode(event, n.key)}
                    onPointerEnter={() => setHoverKey(n.key)} onPointerLeave={() => setHoverKey(null)}
                    onClick={() => void clickNode(n)}
                    onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void clickNode(n); } }}
                  >
                    <circle r={isCenter ? r + 4 : r} fill={fill} filter={isCenter || onPath ? "url(#nodeGlow)" : undefined} fillOpacity={0.94 - n.hop * 0.13} />
                    {isCenter ? <circle r={r + 9} className="center-ring" /> : null}
                    <text dy={r + 13}>{n.label.length > 9 ? `${n.label.slice(0, 9)}…` : n.label}</text>
                    <title>{n.label}（{TYPE_META[n.nodeType].label} · {n.degree} 个关联{community ? ` · ${community.label}` : ""}）</title>
                  </g>
                );
              })}
            </g>
          </svg>
          <div className="graph-canvas-tools">
            <button type="button" onClick={() => setView({ x: 0, y: 0, k: 1 })}>复位视图</button>
            {graphQuery.data?.stats.truncated ? <span className="graph-truncated">节点较多，已按关联数优先显示前 {merged.nodes.length} 个</span> : null}
          </div>
        </div>

        {/* 右栏：详情与证据 */}
        <aside className="graph-detail-panel">
          {!selected ? (
            <div className="graph-detail-empty">
              <b>点击任一节点查看详情</b>
              <p>拖拽移动节点，滚轮缩放画布，悬停高亮邻居。点击「+N」气泡可展开更多同类实体。</p>
            </div>
          ) : (
            <div className="graph-detail-card">
              <span className="graph-detail-type" style={{ background: TYPE_META[selected.nodeType].color }}>{TYPE_META[selected.nodeType].label}</span>
              <h3>{selected.label}</h3>
              {detailQuery.data?.summary ? <p className="graph-detail-summary">{detailQuery.data.summary}</p> : null}
              <p className="graph-detail-stat">{selected.degree} 个关联{selected.year ? ` · ${selected.year} 年` : ""}{selected.subject ? ` · ${selected.subject}` : ""}</p>
              {selected.communityId !== null && communityById.get(selected.communityId) ? (
                <div className="graph-detail-community">
                  <i style={{ background: communityColor(selected.communityId) }} />
                  <span><b>{communityById.get(selected.communityId)!.label}</b>{communityById.get(selected.communityId)!.summary}</span>
                </div>
              ) : null}
              {detailQuery.data?.neighborsByType ? (
                <p className="graph-detail-neighbors">
                  {Object.entries(detailQuery.data.neighborsByType).map(([t, v]) => `${TYPE_META[t as NodeType]?.label ?? t} ${v}`).join(" · ")}
                </p>
              ) : null}
              <div className="graph-detail-actions">
                <button type="button" className="btn primary" onClick={() => { setCenter({ type: selected.nodeType, id: selected.entityId }); setActiveSavedViewId(""); navigate(`/graph?center=${encodeURIComponent(selected.key)}`, { replace: true }); }}>设为中心</button>
                <button type="button" className={`outline-btn${pathMode ? " active" : ""}`} onClick={() => { setPathMode((v) => !v); setPathResult(null); }}>{pathMode ? "请点击目标节点…" : "查找关联路径"}</button>
                {selected.detailUrl ? <Link className="outline-btn" to={selected.detailUrl}>查看详情页</Link> : null}
              </div>
              {selectedEdges.length ? (
                <div className="graph-evidence">
                  <b>关联与证据</b>
                  {selectedEdges.map((e) => {
                    const otherKey = e.source === selected.key ? e.target : e.source;
                    const other = merged.nodes.find((n) => n.key === otherKey);
                    return (
                      <div key={`${selected.key}~${e.source}~${e.target}~${e.edgeType}`}>
                        <em>{e.edgeLabel}</em> {other?.label ?? otherKey}
                        <GraphRelationEvidence source={e.source} target={e.target} edgeType={e.edgeType} version={graphQuery.data?.version ?? null} />
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          )}
          {pathResult ? (
            <div className="graph-path-card">
              <b>关联路径（{pathResult.nodes.length - 1} 步）</b>
              <p>{pathResult.nodes.map((n) => n.label).join(" → ")}</p>
              <button type="button" className="outline-btn" onClick={() => setPathResult(null)}>清除高亮</button>
            </div>
          ) : null}
        </aside>

        {/* 高频搜索与视图筛选位于主画布之后，保持探索优先。 */}
        <aside className="graph-controls" aria-label="图谱筛选">
          <div className="graph-search" data-graph-search>
            <input
              value={searchText}
              placeholder="搜索实体：专家 / 期刊 / 方向…"
              onChange={(event) => { setSearchText(event.target.value); setSearchOpen(true); }}
              onFocus={() => setSearchOpen(true)}
              onBlur={() => window.setTimeout(() => setSearchOpen(false), 180)}
            />
            {searchOpen && searchText.trim() && (searchQuery.data?.items.length ?? 0) > 0 ? (
              <div className="graph-search-results">
                {searchQuery.data!.items.map((item) => (
                  <button key={item.key} type="button" onClick={() => { setCenter({ type: item.nodeType as NodeType, id: item.entityId }); setActiveSavedViewId(""); setSearchOpen(false); setSearchText(""); navigate(`/graph?center=${encodeURIComponent(item.key)}`, { replace: true }); }}>
                    <i style={{ background: TYPE_META[item.nodeType as NodeType]?.color }} />
                    <span>{item.label}</span>
                    <em>{TYPE_META[item.nodeType as NodeType]?.label} · {item.degree} 关联</em>
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="graph-field">
            <b>关联深度</b>
            <div className="graph-seg">
              {[1, 2, 3].map((d) => <button key={d} type="button" className={depth === d ? "active" : ""} onClick={() => setDepth(d)}>{d} 跳</button>)}
            </div>
            <small>从中心实体出发的关系步数：1 跳=直接关联，2 跳=关联的关联</small>
          </div>

          <div className="graph-field">
            <b>节点规模 <em>≥{minDegree} 个关联</em></b>
            <input type="range" min={1} max={10} value={minDegree} onChange={(event) => setMinDegree(Number(event.target.value))} />
            <small>只显示关联数不低于该值的实体；当前显示 {merged.nodes.length} 个节点</small>
          </div>

          <div className="graph-field">
            <b>实体类型</b>
            <div className="graph-types">
              {ALL_TYPES.map((t) => (
                <label key={t} className={activeTypes.has(t) ? "on" : ""}>
                  <input type="checkbox" checked={activeTypes.has(t)} onChange={() => setActiveTypes((prev) => { const next = new Set(prev); if (next.has(t)) next.delete(t); else next.add(t); return next; })} />
                  <i style={{ background: TYPE_META[t].color }} />
                  <span className="graph-type-label">{TYPE_META[t].label}</span>
                  {overview?.ready ? <em className="graph-type-count">{(overview.nodesByType as Record<string, number>)[t] ?? 0}</em> : null}
                </label>
              ))}
            </div>
          </div>

          {communities.length ? (
            <div className="graph-field graph-community-field" aria-label="社区视图控制">
              <b>社区视图 <em>{communities.length} 个社区</em></b>
              <div className="graph-seg graph-color-mode" aria-label="节点着色方式">
                <button type="button" className={colorMode === "community" ? "active" : ""} aria-pressed={colorMode === "community"} onClick={() => setColorMode("community")}>按社区</button>
                <button type="button" className={colorMode === "type" ? "active" : ""} aria-pressed={colorMode === "type"} onClick={() => setColorMode("type")}>按类型</button>
              </div>
              <div className="graph-community-list" aria-label="社区筛选列表">
                {communities.map((community) => {
                  const visible = !hiddenCommunities.has(community.communityId);
                  return (
                    <button key={community.communityId} type="button" className={visible ? "on" : ""} data-community-id={community.communityId}
                      aria-pressed={visible} aria-label={`${visible ? "隐藏" : "显示"}社区：${community.label}，${community.size} 个实体`}
                      title={community.summary ?? community.label} onClick={() => toggleCommunity(community.communityId)}>
                      <i style={{ background: communityColor(community.communityId) }} />
                      <span>{community.label}</span><em>{community.size}</em>
                    </button>
                  );
                })}
              </div>
              {hiddenCommunities.size ? <button type="button" className="graph-show-all" onClick={() => setHiddenCommunities(new Set())}>显示全部社区</button> : null}
              <small>点击社区可折叠或恢复其节点；中心节点始终保留，避免丢失当前位置。</small>
            </div>
          ) : null}

          {overview?.ready ? <p className="graph-version">图谱概况 · {overview.nodeCount} 实体 / {Math.round(overview.edgeCount / 2)} 关系 / {overview.communityCount ?? 0} 社区</p> : null}
        </aside>
      </div>

      <section className="graph-rag-panel" aria-label="关联证据检索">
        <div className="graph-rag-head">
          <div><span>EVIDENCE SEARCH</span><h2>检索可追溯的关联证据</h2><p>局部模式聚焦实体与关系，全局模式梳理学科社区格局；结果只使用已收录的图谱关系。</p></div>
        </div>
        <form className="graph-rag-form" onSubmit={(event) => void runGraphRag(event)}>
          <label>
            <span className="sr-only">图谱研究问题</span>
            <input value={ragText} minLength={2} maxLength={200} placeholder="例如：哲学领域的整体格局与主要方向是什么？"
              onChange={(event) => setRagText(event.target.value)} disabled={!readiness.ready || ragBusy} />
          </label>
          <div className="graph-rag-modes" role="group" aria-label="图谱检索模式">
            {(["auto", "local", "global"] as const).map((mode) => <button key={mode} type="button" className={ragMode === mode ? "active" : ""}
              aria-pressed={ragMode === mode} onClick={() => setRagMode(mode)}>{mode === "auto" ? "自动" : mode === "local" ? "局部" : "全局"}</button>)}
          </div>
          <button className="btn primary" type="submit" disabled={!readiness.ready || ragBusy || ragText.trim().length < 2}>{ragBusy ? "检索中…" : "检索证据"}</button>
        </form>
        {ragError ? <p className="graph-rag-error" role="alert">{ragError}</p> : null}
        {!readiness.ready ? <p className="graph-rag-error">{readiness.reason === "loading" ? "图谱正在加载，暂不可检索。" : "图谱尚未就绪，请重新加载后检索。"}</p> : null}
        {ragResult ? (
          <div className="graph-rag-result" aria-live="polite">
            <div className="graph-rag-result-head">
              <b>{ragResult.available ? `已找到 ${ragResult.evidence.length} 条图谱证据` : "没有找到相关图谱证据"}</b>
              <span>{ragResult.mode === "local" ? "局部关联" : "全局格局"} · {ragResult.metrics.nodeCount} 实体 / {ragResult.metrics.edgeCount} 关系 / {ragResult.metrics.communityCount} 社区</span>
            </div>
            {ragResult.available ? <div className="graph-rag-evidence-list">
              {ragResult.evidence.map((item, index) => <article key={`${item.kind}-${item.title}-${index}`}>
                <div><span>{item.kind === "community" ? "社区" : item.kind === "edge" ? "关系" : "实体"}</span><strong>{item.title}</strong><em>置信度 {Math.round(item.confidence * 100)}%</em></div>
                <p>{item.text}</p>
                <footer>
                  <small>来源实体：{item.sourceKeys.join("、")}</small>
                  {item.sourceKeys.map((key) => {
                    const type = key.split(":", 1)[0] as NodeType;
                    return ALL_TYPES.includes(type) ? <button key={key} type="button" onClick={() => focusEvidenceEntity(key)}>在图中定位</button> : null;
                  })}
                </footer>
              </article>)}
            </div> : <p className="graph-rag-empty">当前问题没有命中已收录的实体、关系或社区摘要；系统不会用相似名称拼接答案。</p>}
            {ragResult.citations.length ? <p className="graph-rag-citations">引用实体：{ragResult.citations.map((item, index) => <span key={`${item.detailUrl}-${index}`}>{isSourceDetailPath(item.detailUrl) ? <Link to={item.detailUrl}>《{item.title}》</Link> : <span>《{item.title}》（来源不可用）</span>}{" "}</span>)}</p> : null}
          </div>
        ) : null}
      </section>

      <section className="graph-portability-panel" aria-label="图谱视图与证据导出">
        <div className="graph-portability-head">
          <div><span>WORKSPACE</span><h2>保存视图与导出证据</h2><p>视图只保存在当前浏览器；导出文件只包含当前可见子图或本次实际命中的图谱证据。</p></div>
          <em>{savedViews.length} / {MAX_SAVED_GRAPH_VIEWS} 个本机视图</em>
        </div>
        <div className="graph-portability-grid">
          <div className="graph-view-manager">
            <h3>命名视图</h3>
            <form onSubmit={(event) => { event.preventDefault(); saveCurrentView(); }}>
              <label>
                <span className="sr-only">视图名称</span>
                <input aria-label="视图名称" value={viewName} maxLength={40} disabled={!graphDataAvailable}
                  placeholder="例如：哲学社区全局视图" onChange={(event) => setViewName(event.target.value)} />
              </label>
              <button type="submit" className="outline-btn" disabled={!graphDataAvailable}>保存当前视图</button>
            </form>
            {savedViews.length ? (
              <div className="graph-saved-view-list" aria-label="已保存图谱视图">
                {savedViews.map((saved) => (
                  <article key={saved.id} className={activeSavedViewId === saved.id ? (activeSavedViewModified ? "modified" : "active") : ""}>
                    <div><b>{saved.name}{activeSavedViewId === saved.id && activeSavedViewModified ? <em>已修改</em> : null}</b><small>{saved.depth} 跳 · 规模 ≥{saved.minDegree} · {saved.activeTypes.length} 类 · {saved.colorMode === "community" ? "社区着色" : "类型着色"} · {saved.ragMode === "auto" ? "自动检索" : saved.ragMode === "local" ? "局部检索" : "全局检索"}</small></div>
                    <button type="button" disabled={!overview?.ready} onClick={() => loadSavedView(saved)} aria-label={`加载视图：${saved.name}`}>加载</button>
                    <button type="button" className="danger" onClick={() => deleteSavedView(saved)} aria-label={`删除视图：${saved.name}`}>删除</button>
                  </article>
                ))}
              </div>
            ) : <p className="graph-portability-empty">尚未保存视图。保存后可在刷新页面后恢复相同的中心、筛选与检索模式。</p>}
          </div>
          <div className="graph-export-manager">
            <h3>结构化导出</h3>
            <div className="graph-export-group" aria-label="可见子图导出">
              <button type="button" className="outline-btn" disabled={!graphDataAvailable} onClick={exportVisibleGraphJson}>导出子图 JSON</button>
              <button type="button" className="outline-btn" disabled={!relationDataAvailable} onClick={exportRelationsCsv}>导出关系 CSV</button>
            </div>
            <p>{graphExportHint}</p>
            {exportError || readiness.reason === "version" ? <p role="alert">{exportError || "图谱版本不一致。"} <button type="button" className="detail-link" disabled={exportPending || overviewQuery.isFetching || graphQuery.isFetching} onClick={() => {
              setExportError(""); void overviewQuery.refetch(); void graphQuery.refetch();
            }}>重新加载</button></p> : null}
            <div className="graph-export-group" aria-label="检索证据导出">
              <button type="button" className="outline-btn" disabled={!evidenceDataAvailable} onClick={exportEvidenceJson}>导出证据 JSON</button>
              <button type="button" className="outline-btn" disabled={!evidenceDataAvailable} onClick={exportEvidenceCsv}>导出证据 CSV</button>
            </div>
            <p>{evidenceExportHint}</p>
          </div>
        </div>
        {portabilityNotice ? <p className="graph-portability-notice" role="status">{portabilityNotice}</p> : null}
      </section>
    </section>
  </>;
}
