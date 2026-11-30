import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { api, canUseApi } from "@/lib/api";
import { isSourceDetailPath } from "@/lib/citation-links";
import type { GraphNodeType } from "@/lib/graph-portability";

export function GraphRelationEvidence({ source, target, edgeType, version }: { source: string; target: string; edgeType: string; version: number | null }) {
  const query = useQuery({
    queryKey: ["graph-relation-evidence", version, source, target, edgeType],
    queryFn: () => {
      const [sourceType, ...sourceId] = source.split(":"), [targetType, ...targetId] = target.split(":");
      return api.graph.edgeEvidence.query({ sourceType: sourceType as GraphNodeType, sourceId: sourceId.join(":"), targetType: targetType as GraphNodeType, targetId: targetId.join(":") });
    }, enabled: canUseApi(), retry: false, staleTime: 0, gcTime: 0
  });
  const items = query.data?.items.filter((item) => item.edgeType === edgeType) ?? [];
  return <div aria-label="关系来源依据" style={{ overflowWrap: "anywhere", fontSize: 12, marginBlock: "6px 12px", lineHeight: 1.7 }}>
    {query.isFetching ? <span role="status">正在核验关系依据…</span>
      : query.isError || !items.length ? <span>来源已撤回、无权访问或关系已失效。</span>
        : items.map((item) => <div key={item.evidenceId}>
          <div>{item.evidenceType === "field_match" ? "字段匹配推断（field_match）" : "数据库字段（db_field）"} · 置信度 {Math.round(item.confidence * 100)}%</div>
          <code>{item.evidenceId}</code>
          <div>{item.evidenceText}</div>
          {isSourceDetailPath(item.detailUrl) ? <Link to={item.detailUrl}>查看来源：《{item.sourceTitle}》</Link> : <span>来源不可用</span>}
        </div>)}
  </div>;
}
