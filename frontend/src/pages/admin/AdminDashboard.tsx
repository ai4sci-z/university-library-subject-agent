import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { AdminResponsiveGrid, ChartPanel } from "@/components/admin/AdminResponsivePanels";
import { api, canUseApi } from "@/lib/api";

// 概览页此前有三处数字不是从库里来的，管理员看到的和数据库对不上：
//   · 近 7 天访问趋势   —— 写死的 [45,38,62,55,76,42,36]
//   · 学科资源分布      —— 写死的「工学 22% · 医学 18% · 理学 16% · 交叉学科 12%」
//   · 最新快捷事项      —— 写死的四条，连「30分钟前」这种时间都是编的
// 现在三处全部改为查询真实聚合结果。数据取不到时显示「暂无数据」，
// 绝不再用看起来像真的假数字兜底——那比空白更有害。

/** 把时间戳说成人话：刚刚 / N 分钟前 / N 小时前 / N 天前 */
function timeAgo(iso: string | null): string {
  if (!iso) return "—";
  const diff = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diff)) return "—";
  const min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day === 1) return "昨天";
  if (day < 30) return `${day} 天前`;
  return new Date(iso).toISOString().slice(0, 10);
}

export function AdminDashboard() {
  // 概览是管理员长开的页面，定时刷新才能反映其他人刚提交的待办
  const summaryQuery = useQuery({ queryKey: ["admin-summary"], queryFn: () => api.analytics.summary.query(), enabled: canUseApi(), retry: 1, refetchInterval: 60_000 });
  const trendsQuery = useQuery({ queryKey: ["admin-trends"], queryFn: () => api.analytics.trends.query(), enabled: canUseApi(), retry: 1, refetchInterval: 60_000 });
  const overviewQuery = useQuery({ queryKey: ["admin-overview"], queryFn: () => api.analytics.overview.query(), enabled: canUseApi(), retry: 1, refetchInterval: 60_000 });

  const summary = summaryQuery.data;
  const loading = summaryQuery.isLoading || trendsQuery.isLoading || overviewQuery.isLoading;
  const failed = summaryQuery.isError || trendsQuery.isError || overviewQuery.isError;

  // 只显示真实数字。查不到就写「—」，并在副标题说明原因。
  const num = (value: number | undefined) => (typeof value === "number" ? value.toLocaleString("zh-CN") : "—");
  const kpis: [string, string, string][] = [
    ["用户总数", num(summary?.users), summary ? "本地注册账号" : loading ? "读取中" : "未连接数据库"],
    ["资源总数", num(summary?.resources), summary ? `待审 ${num(summary.pendingResources)}` : "—"],
    ["专家总数", num(summary?.experts), summary ? "已入库专家" : "—"],
    ["学术活动", num(summary?.events), summary ? "全部活动" : "—"],
    ["系统状态", summary?.status === "running" ? "运行中" : loading ? "检测中" : "未连接", summary?.database ?? "—"]
  ];

  // 近 7 天：从 30 天序列里取最后 7 天，柱高按当期最大值归一（全 0 时不画柱子）
  const last7 = (trendsQuery.data?.days ?? []).slice(-7);
  const peak = Math.max(1, ...last7.map((d) => d.visits + d.questions));
  const weekVisits = last7.reduce((sum, d) => sum + d.visits, 0);
  const weekQuestions = last7.reduce((sum, d) => sum + d.questions, 0);

  const subjects = overviewQuery.data?.subjects ?? [];
  const pending = (overviewQuery.data?.pending ?? []).filter((item) => item.count > 0);

  return (
    <section>
      <div className="admin-top">
        <div>
          <span>ADMIN CONSOLE</span>
          <h1>数据概览</h1>
          <p>以下数字全部实时取自数据库，不含示例值。</p>
        </div>
        <Link className="outline-btn" to="/">返回前台</Link>
      </div>

      {failed ? <div className="admin-empty" role="alert">概览数据读取不完整，页面不会把故障冒充为零数据。<button type="button" className="outline-btn" onClick={() => Promise.all([summaryQuery.refetch(), trendsQuery.refetch(), overviewQuery.refetch()])}>重新读取</button></div> : null}

      <div className="admin-kpis">
        {kpis.map(([label, value, trend]) => (
          <article key={label}><span>{label}</span><b>{value}</b><em>{trend}</em></article>
        ))}
      </div>

      <AdminResponsiveGrid variant="dashboard" aria-label="管理端概览图表">
        <ChartPanel title="近 7 天访问与提问">
          {last7.length === 0 ? (
            <div className="empty-state">{loading ? "读取中…" : "暂无访问记录"}</div>
          ) : weekVisits + weekQuestions === 0 ? (
            <div className="empty-state">近 7 天还没有访问或提问记录</div>
          ) : (
            <>
              <div className="line-chart">
                {last7.map((day) => (
                  <i
                    key={day.day}
                    style={{ height: `${Math.round(((day.visits + day.questions) / peak) * 100)}%` }}
                    title={`${day.day}：浏览 ${day.visits} 次，提问 ${day.questions} 条`}
                  />
                ))}
              </div>
              <p>{last7[0]?.day} 至 {last7[last7.length - 1]?.day}：浏览 {weekVisits} 次 · 提问 {weekQuestions} 条</p>
            </>
          )}
        </ChartPanel>

        <ChartPanel title="学科资源分布" className="admin-resource-distribution-panel">
          {subjects.length === 0 ? (
            <div className="empty-state">{loading ? "读取中…" : "暂无资源数据"}</div>
          ) : (
            <>
              <ul className="admin-distribution">
                {subjects.map((row) => (
                  <li key={row.subject}>
                    <span>{row.subject}</span>
                    <i style={{ width: `${Math.max(2, row.percent)}%` }} />
                    <b>{row.value.toLocaleString("zh-CN")}</b>
                    <em>{row.percent}%</em>
                  </li>
                ))}
              </ul>
              {/* 只展示前几类时补一行长尾汇总，让百分比加不满 100% 的原因一目了然 */}
              {(overviewQuery.data?.othersCategories ?? 0) > 0 ? (
                <p>其余 {overviewQuery.data?.othersCategories} 类 · {(overviewQuery.data?.othersValue ?? 0).toLocaleString("zh-CN")} 条</p>
              ) : null}
              <p>按资源表全量统计，共 {(overviewQuery.data?.subjectsTotal ?? 0).toLocaleString("zh-CN")} 条</p>
            </>
          )}
        </ChartPanel>
      </AdminResponsiveGrid>

      <section className="admin-table">
        <div className="panel-head">
          <h3>待处理事项</h3>
          {/* 跳转目标跟第一条待办保持一致，避免按钮把人带去一个没有待办的页面 */}
          <Link className="outline-btn" to={pending[0]?.to ?? "/admin/publications"}>前往处理</Link>
        </div>
        {pending.length === 0 ? (
          <div className="empty-state">{loading ? "读取中…" : "当前没有待处理事项"}</div>
        ) : (
          <table>
            <tbody>
              {pending.map((item) => (
                <tr key={item.key}>
                  <td>{item.label}</td>
                  <td>{item.module}</td>
                  <td>{item.count} 条待处理</td>
                  <td>{timeAgo(item.latest)}</td>
                  <td className="admin-ops"><Link to={item.to}>处理</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </section>
  );
}
