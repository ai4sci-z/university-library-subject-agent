import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AdminResponsiveGrid, ChartPanel } from "@/components/admin/AdminResponsivePanels";
import { api, canUseApi } from "@/lib/api";

const roleLabels: Record<string, string> = { user: "普通用户", expert: "专家学者", admin: "管理员" };
type MetricRow = { value: number; role?: string | null; researchField?: string | null };

// totalOverride：研究领域这类只展示 Top 8 的分布，占比分母必须用服务端全量人数，
// 不能用可见几行的求和——否则百分比会虚高
function Bars({ rows, labelKey, totalOverride }: { rows: MetricRow[]; labelKey: "role" | "researchField"; totalOverride?: number }) {
  const total = totalOverride || rows.reduce((sum, row) => sum + Number(row.value ?? 0), 0) || 1;
  return <div className="metric-bars">{rows.map((row) => {
    const value = Number(row.value ?? 0);
    const rawLabel = String(row[labelKey] ?? "未填写");
    const label = labelKey === "role" ? roleLabels[rawLabel] ?? rawLabel : rawLabel;
    return <div key={`${label}-${value}`}><p><span>{label}</span><b>{value}（{Math.round(value / total * 100)}%）</b></p><i><em style={{ width: `${Math.max(5, value / total * 100)}%` }} /></i></div>;
  })}</div>;
}

export function AdminUserCenter() {
  const [mode, setMode] = useState<"overview" | "roles" | "subjects" | "activity">("overview");
  const query = useQuery({
    queryKey: ["admin-user-center"],
    queryFn: () => api.analytics.userCenter.query(),
    enabled: canUseApi(),
    retry: 1,
    refetchInterval: 30_000
  });
  const data = query.data;

  // 假数据清零：接口失败就明说失败并给重试，绝不用编造的分布顶替真实数据
  if (query.isLoading) return <section>
    <div className="admin-top"><div><span>USER CENTER</span><h1>用户个人中心管理</h1></div></div>
    <p className="admin-empty">读取中…</p>
  </section>;
  if (query.isError || !data) return <section>
    <div className="admin-top"><div><span>USER CENTER</span><h1>用户个人中心管理</h1></div></div>
    <p className="admin-empty">加载失败，请重试 <button type="button" className="outline-btn" onClick={() => query.refetch()}>重试</button></p>
  </section>;

  const roles = data.roles ?? [];
  const subjects = data.researchFields ?? [];
  const subjectsTotal = data.researchFieldsTotal ?? 0;
  const activity = data.activity;
  const kpis = [
    ["用户总数", String(data.totalUsers), "本地注册账号（local_users）"],
    ["活跃用户", String(data.activeUsers), "近30天有提问或浏览"],
    ["近7日新增", String(data.recentUsers), "注册用户"],
    ["待审核事项", String(data.pendingItems), "成果、专家、期刊、资源与反馈"]
  ];

  return <section>
    <div className="admin-top"><div><span>USER CENTER</span><h1>用户个人中心管理</h1><p>查看用户身份分布、研究领域、收藏、报名、反馈和咨询动态。</p></div></div>
    <div className="admin-kpis">{kpis.map(([label, value, note]) => <article key={label}><span>{label}</span><b>{value}</b><em>{note}</em></article>)}</div>
    <div className="admin-filter admin-responsive-filter"><div>{[["overview", "数据概览"], ["roles", "用户身份统计"], ["subjects", "用户研究领域"], ["activity", "用户活动统计"]].map(([value, label]) => <button key={value} className={mode === value ? "active" : ""} onClick={() => setMode(value as typeof mode)}>{label}</button>)}</div><span className="chip blue">实时统计</span></div>
    {mode === "overview" ? <AdminResponsiveGrid variant="dashboard" aria-label="用户身份与研究领域"><ChartPanel title="用户身份分布">{roles.length ? <Bars rows={roles} labelKey="role" /> : <p className="admin-empty">暂无用户身份数据</p>}</ChartPanel><ChartPanel title="用户研究领域">{subjects.length ? <><Bars rows={subjects} labelKey="researchField" totalOverride={subjectsTotal} />{data.researchFieldsOthersCategories > 0 ? <p>其余 {data.researchFieldsOthersCategories} 类 · {data.researchFieldsOthersValue} 人</p> : null}</> : <p className="admin-empty">暂无研究领域数据</p>}</ChartPanel></AdminResponsiveGrid> : null}
    {mode === "roles" ? <ChartPanel title="用户身份统计">{roles.length ? <Bars rows={roles} labelKey="role" /> : <p className="admin-empty">暂无用户身份数据</p>}</ChartPanel> : null}
    {mode === "subjects" ? <ChartPanel title="用户研究领域分布">{subjects.length ? <><Bars rows={subjects} labelKey="researchField" totalOverride={subjectsTotal} />{data.researchFieldsOthersCategories > 0 ? <p>其余 {data.researchFieldsOthersCategories} 类 · {data.researchFieldsOthersValue} 人</p> : null}</> : <p className="admin-empty">暂无研究领域数据</p>}</ChartPanel> : null}
    {mode === "activity" || mode === "overview" ? <section className="admin-table user-activity"><div className="panel-head"><h3>近期用户活动</h3></div><AdminResponsiveGrid variant="activity" className="activity-grid"><article><span>关注/收藏</span><b>{activity.favorites}</b></article><article><span>活动报名</span><b>{activity.registrations}</b></article><article><span>反馈记录</span><b>{activity.feedbacks}</b></article><article><span>专家咨询</span><b>{activity.consultations}</b></article></AdminResponsiveGrid></section> : null}
  </section>;
}
