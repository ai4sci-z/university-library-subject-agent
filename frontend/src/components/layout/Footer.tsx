import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { api, canUseApi } from "@/lib/api";

export function Footer() {
  const friendLinksQuery = useQuery({
    queryKey: ["friend-links"],
    queryFn: () => api.friendLinks.list.query(),
    enabled: canUseApi(),
    staleTime: 60_000,
    retry: 1
  });
  const friendLinks = friendLinksQuery.data?.items ?? [];
  return (
    <footer className="footer">
      <div className="footer-inner">
        <div className="footer-brand">
          <Link className="logo footer-logo" to="/"><span>✦</span><b>学科智能体服务</b></Link>
          <p>智联学科资源，赋能学术探索。</p>
          <span>高校图书馆 · 学科服务部</span>
          <span>lib-service@university.edu.cn</span>
        </div>
        <FooterGroup title="学科导航" links={[["学科资源","/resources"],["期刊导航","/journals"],["前沿动态","/frontier"]]} />
        <FooterGroup title="支持服务" links={[["智能问答","/chat"],["专家咨询","/experts"],["帮助中心","/help"]]} />
        <FooterGroup title="关于我们" links={[["平台介绍","/about"],["合作伙伴","/#partners"],["联系我们","/about#contact"]]} />
        <FooterGroup title="隐私政策" links={[["隐私说明","/privacy"],["用户协议","/terms"],["账号安全","/privacy#account-security"]]} />
        <ExternalFooterGroup
          links={friendLinks.map((item) => [item.name, item.url])}
          loading={friendLinksQuery.isLoading}
          failed={friendLinksQuery.isError}
        />
      </div>
      <div className="copyright">© 2026 高校图书馆学科智能体平台</div>
    </footer>
  );
}

function FooterGroup({ title, links }: { title: string; links: [string, string][] }) {
  return <div><b>{title}</b>{links.map(([label, to]) => <Link key={to} to={to}>{label}</Link>)}</div>;
}

function ExternalFooterGroup({ links, loading, failed }: { links: [string, string][]; loading: boolean; failed: boolean }) {
  return <div className="footer-friend-links">
    <b>友情链接</b>
    {loading ? <span className="footer-link-state">友情链接加载中…</span> : null}
    {!loading && failed ? <span className="footer-link-state">友情链接暂时无法加载</span> : null}
    {!loading && !failed && links.length === 0 ? <span className="footer-link-state">暂无友情链接</span> : null}
    {links.map(([label, href]) => <a key={`${label}-${href}`} href={href} target="_blank" rel="noreferrer">{label}</a>)}
  </div>;
}
