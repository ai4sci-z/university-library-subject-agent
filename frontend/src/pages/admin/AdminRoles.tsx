import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { AdminActionArea, ChartPanel } from "@/components/admin/AdminResponsivePanels";
import { api, canUseApi } from "@/lib/api";

// 系统当前只有三种真实角色（localUsers.role）。这里展示面向管理员的产品能力，
// 内部 procedure 名只属于研发文档，不应出现在正式管理界面。
const roleSpecs = [
  {
    role: "user",
    badge: "USER",
    name: "普通用户",
    routes: "使用前台服务与个人中心",
    abilities: [
      "浏览资源、期刊、活动、前沿动态、专家与知识图谱",
      "登录后使用 AI 问答、收藏资源、报名活动、提交反馈",
      "提交学术成果、期刊评价与专家认证申请（均需管理员审核）"
    ]
  },
  {
    role: "expert",
    badge: "EXPERT",
    name: "专家学者",
    routes: "使用前台服务与专家工作台",
    abilities: [
      "具备普通用户的全部能力",
      "在工作台查看并回复分配给自己的咨询",
      "维护自己的专家主页、研究方向与联系信息"
    ]
  },
  {
    role: "admin",
    badge: "ADMIN",
    name: "管理员",
    routes: "使用前台服务与内容管理后台",
    abilities: [
      "管理资源、期刊、活动、前沿、专家、合作伙伴、友情链接等内容",
      "审核学术成果、期刊评价、专家认证与用户反馈",
      "管理用户账号与角色、查看统计分析、配置 AI 模型"
    ]
  }
];

const roleLabels: Record<string, string> = { user: "普通用户", expert: "专家学者", admin: "管理员" };

export function AdminRoles() {
  // 角色分布直接复用 userCenter 统计接口，保证与用户中心页看到的是同一份数据
  const query = useQuery({
    queryKey: ["admin-roles-stats"],
    queryFn: () => api.analytics.userCenter.query(),
    enabled: canUseApi(),
    retry: 1,
    refetchInterval: 30_000
  });
  const roles = query.data?.roles ?? [];
  const total = roles.reduce((sum, row) => sum + Number(row.value ?? 0), 0) || 1;

  return (
    <section>
      <AdminActionArea className="admin-top">
        <div>
          <span>ROLES</span>
          <h1>角色与权限说明</h1>
          <p>系统当前采用固定三角色模型（普通用户 / 专家学者 / 管理员）；细粒度权限配置属规划中，暂不支持自定义角色。</p>
        </div>
        <Link className="btn primary admin-responsive-primary-action" to="/admin/users">前往用户管理调整角色</Link>
      </AdminActionArea>

      <div className="admin-role-grid">
        {roleSpecs.map((spec) => (
          <article key={spec.role} className="admin-role-card">
            <header><span>{spec.name}</span><em>{spec.badge}</em></header>
            <p>{spec.routes}</p>
            <ul>
              {spec.abilities.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </article>
        ))}
      </div>

      <ChartPanel title="角色分布（实时统计）">
        {query.isLoading ? <p>读取中…</p> : null}
        {query.isError ? (
          <p>
            加载失败，请重试 <button type="button" className="btn" onClick={() => query.refetch()}>重试</button>
          </p>
        ) : null}
        {!query.isLoading && !query.isError && roles.length === 0 ? <p>暂无用户数据</p> : null}
        {roles.length > 0 ? (
          <div className="metric-bars">
            {roles.map((row) => {
              const value = Number(row.value ?? 0);
              const label = roleLabels[String(row.role ?? "")] ?? String(row.role ?? "未知");
              return (
                <div key={String(row.role)}>
                  <p><span>{label}</span><b>{value}（{Math.round((value / total) * 100)}%）</b></p>
                  <i><em style={{ width: `${Math.max(5, (value / total) * 100)}%` }} /></i>
                </div>
              );
            })}
          </div>
        ) : null}
      </ChartPanel>
    </section>
  );
}
