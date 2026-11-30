import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { api, canUseApi } from "@/lib/api";
import { useAuth } from "@/hooks/useAuth";
import { isSourceDetailPath } from "@/lib/citation-links";

export function ChatSourcePage() {
  const { sourceId = "" } = useParams();
  const { user } = useAuth();
  const valid = /^[a-f0-9]{64}$/.test(sourceId);
  const query = useQuery({
    queryKey: ["chat-source", user?.id, sourceId], queryFn: () => api.chat.source.query({ sourceId }),
    enabled: canUseApi() && Boolean(user) && valid, retry: false, staleTime: 0, gcTime: 0,
    refetchOnMount: "always", refetchOnWindowFocus: "always"
  });
  const detail = !query.isFetching && !query.isError ? query.data : undefined;
  return <main className="container page-content" style={{ overflowWrap: "anywhere" }}>
    <Link to="/chat">返回智能问答</Link>
    <h1>引用来源</h1>
    {query.isFetching ? <p role="status">正在核验来源…</p>
      : !valid || !detail ? <p role="alert">来源已撤回、无权访问或已失效。</p>
        : <article>
          <h2>{detail.title}</h2>
          {detail.locator ? <p>{detail.locator}</p> : null}
          <blockquote style={{ whiteSpace: "pre-wrap", marginInline: 0 }}>{detail.excerpt}</blockquote>
          {detail.license ? <p>许可：{detail.license}</p> : null}
          {isSourceDetailPath(detail.detailUrl) ? <Link className="outline-btn" to={detail.detailUrl}>查看来源详情</Link> : null}
        </article>}
    <p>生成式回答需要人工核验，请对照来源确认。</p>
  </main>;
}
