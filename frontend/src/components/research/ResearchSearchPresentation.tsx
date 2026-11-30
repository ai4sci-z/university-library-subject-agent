import type { api } from "@/lib/api";

type SearchResult = Awaited<ReturnType<typeof api.researchCorpora.chunks.search.query>>;
type SearchItem = SearchResult["items"][number];

const fallbackReasons: Record<string, string> = {
  not_configured: "向量服务尚未配置",
  no_ready_embeddings: "检索范围内暂无可用向量索引",
  rate_limit: "向量服务暂时限流",
  server_error: "向量服务暂时不可用",
  timeout: "向量检索超时",
  network: "暂时无法连接向量服务",
  auth: "向量服务认证失败",
  quota: "向量服务额度不足",
  bad_request: "向量请求未被服务接受",
  bad_response: "向量服务响应无效"
};

export function ResearchSearchMode({ result, scope }: { result: SearchResult; scope: string }) {
  const hybrid = result.mode === "hybrid";
  // Only display known, user-safe reasons; never echo provider messages or endpoints.
  const reason = !hybrid && result.degradedReason ? fallbackReasons[result.degradedReason] : undefined;
  return <div className="min-w-0 max-w-full text-xs leading-5 [overflow-wrap:anywhere]" role="status" aria-label="检索模式">
    <span className={`inline-block max-w-full rounded-full px-2 py-1 ${hybrid ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700"}`}>
      {hybrid ? "关键词 + 向量混合检索" : "关键词检索（向量暂时降级）"}
    </span>
    <p className="mt-1 text-slate-500">范围：{scope}{reason ? ` · ${reason}` : ""}</p>
  </div>;
}

function searchLocator(item: SearchItem) {
  const { locator } = item;
  const parts = [`快照 #${item.snapshotId}`, `chunk ${locator.ordinal + 1}`];
  if (locator.pageStart !== null) parts.push(locator.pageEnd !== null && locator.pageEnd !== locator.pageStart
    ? `pp. ${locator.pageStart}-${locator.pageEnd}` : `p. ${locator.pageStart}`);
  const section = Array.isArray(item.section)
    ? item.section.filter((part): part is string => typeof part === "string" && part.trim().length > 0).join(" › ")
    : "";
  if (section) parts.push(`§ ${section}`);
  if (locator.startOffset !== null && locator.endOffset !== null) parts.push(`chars ${locator.startOffset}-${locator.endOffset}`);
  return parts.join(" · ");
}

export function ResearchSearchSource({ item }: { item: SearchItem }) {
  return <div className="min-w-0 max-w-full [overflow-wrap:anywhere]" aria-label="分片来源">
    <p className="font-medium text-slate-800">{item.sourceTitle.trim() || "未命名文献"}</p>
    <p className="mt-1 text-xs leading-5 text-slate-500">文件：{item.originalFilename.trim() || "未知文件"}</p>
    <p className="mt-1 text-xs leading-5 text-slate-500">{searchLocator(item)}</p>
  </div>;
}
