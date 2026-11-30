import { Bar,BarChart,CartesianGrid,Legend,Line,LineChart,ResponsiveContainer,Tooltip,XAxis,YAxis } from "recharts";
import { Download } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AdminChartViewport, AdminResponsiveGrid, ChartPanel } from "@/components/admin/AdminResponsivePanels";
import { api, canUseApi } from "@/lib/api";
import "@/styles/admin-analytics.css";

function downloadAnalyticsFile(file: { body: string; contentType: string; filename: string }): void {
  const blob = new Blob([file.body], { type: file.contentType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = file.filename;
  anchor.hidden = true;
  document.body.append(anchor);
  try { anchor.click(); }
  finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

// The date window applies to registrations, resources and usage independently.
export function AdminAnalytics(){
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [metric, setMetric] = useState<"usage" | "tasks">("usage");
  const [format, setFormat] = useState<"json" | "csv">("json");
  const [exportPending, setExportPending] = useState(false);
  const [exportError, setExportError] = useState("");
  const exportEpoch = useRef(0);
  const dateError = Boolean(from && to && from > to);
  const queryInput = useMemo(() => {
    if (!from && !to && metric === "usage") return undefined;
    return { from: from || undefined, to: to || undefined, metric };
  }, [from, to, metric]);
  useEffect(() => {
    exportEpoch.current += 1;
    setExportPending(false);
    setExportError("");
    return () => { exportEpoch.current += 1; };
  }, [queryInput, format]);
  const { data, isLoading, isFetching, isError, refetch, dataUpdatedAt } = useQuery({ queryKey: ["admin-trends", queryInput], queryFn: () => queryInput ? api.analytics.trends.query(queryInput) : api.analytics.trends.query(), enabled: canUseApi() && !dateError, retry: 1, refetchInterval: 30_000 });
  const days = data?.days ?? [];
  const bySubject = data?.bySubject ?? [];
  const usageTotal = days.reduce((sum, item) => sum + item.visits + item.questions + item.favorites, 0);
  const taskTotal = days.reduce((sum, item) => sum + (item.tasks ?? 0), 0);
  const total = metric === "tasks" ? taskTotal : usageTotal;
  const exportBasicAnalysis = async () => {
    if (!data || isLoading || isFetching || isError || dateError || exportPending) return;
    const epoch = ++exportEpoch.current;
    setExportPending(true);
    setExportError("");
    try {
      const file = await api.analytics.export.query({ from: data.window.from, to: data.window.to, metric, format });
      if (epoch === exportEpoch.current) downloadAnalyticsFile(file);
    } catch {
      if (epoch === exportEpoch.current) setExportError("分析导出失败，请稍后重试。");
    } finally {
      if (epoch === exportEpoch.current) setExportPending(false);
    }
  };
  return <section className="admin-analytics">
    <div className="admin-top"><div><span>ANALYTICS</span><h1>数据分析</h1><p>按上海自然日查看注册、资源入库、使用记录与任务运行量。</p></div><div className="admin-analytics-export">
      <select aria-label="分析导出格式" value={format} onChange={(event) => setFormat(event.target.value as typeof format)}><option value="json">JSON</option><option value="csv">CSV</option></select>
      <button type="button" className="outline-btn" onClick={exportBasicAnalysis} disabled={!data || isLoading || isFetching || isError || dateError || exportPending} aria-busy={exportPending}><Download size={16} aria-hidden="true" />{exportPending ? "正在导出…" : `导出分析 ${format.toUpperCase()}`}</button>
    </div></div>
    {exportError ? <p role="alert">{exportError}</p> : null}
    <div className="admin-filter" aria-label="统计范围筛选" style={{ alignItems: "flex-end", justifyContent: "flex-start" }}>
      <label style={{ display: "grid", gap: 4, minWidth: 150 }}><span>开始日期</span><input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
      <label style={{ display: "grid", gap: 4, minWidth: 150 }}><span>结束日期</span><input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label>
      <label style={{ display: "grid", gap: 4, minWidth: 150 }}><span>统计指标</span><select value={metric} onChange={(event) => setMetric(event.target.value as typeof metric)}><option value="usage">平台使用量</option><option value="tasks">任务运行量</option></select></label>
      {dateError ? <span role="alert">结束日期不能早于开始日期。</span> : null}
    </div>
    {data && !isLoading && !isError && !dateError ? <section aria-label="区间统计" className="admin-analytics-summary">
      <p>{data.window.from} 至 {data.window.to}（北京时间）</p>
      <dl className="admin-analytics-metrics">
        <div><dt>新增注册用户</dt><dd>{data.additions.registeredUsers.toLocaleString("zh-CN")}<small>本地注册账号</small></dd></div>
        <div><dt>新增入库资源</dt><dd>{data.additions.resources.toLocaleString("zh-CN")}<small>全部审核状态</small></dd></div>
        <div><dt>新增任务</dt><dd>{taskTotal.toLocaleString("zh-CN")}<small>按任务创建时间</small></dd></div>
        <div><dt>浏览记录</dt><dd>{days.reduce((sum, item) => sum + item.visits, 0).toLocaleString("zh-CN")}<small>按最近浏览时间</small></dd></div>
      </dl>
    </section> : null}
    {dateError ? null : isError
      ? <div className="admin-empty" role="alert">统计数据读取失败，当前页面不会用零值代替真实记录。<button type="button" className="outline-btn" onClick={() => refetch()}>重新读取</button></div>
      : isLoading
      ? <p className="admin-empty">正在读取统计数据…</p>
      : total === 0
        ? <p className="admin-empty">所选日期范围内暂无{metric === "tasks" ? "任务运行" : "使用"}记录。</p>
        : <AdminResponsiveGrid variant="charts" aria-label="使用趋势与学科浏览记录图表">
          <ChartPanel title={`${metric === "tasks" ? "任务运行量" : "浏览记录、提问与收藏趋势"}（${data?.window?.days ?? 30} 天）`}><AdminChartViewport aria-label="统计趋势">
            <ResponsiveContainer width="100%" height="100%"><LineChart data={days}>
              <CartesianGrid strokeDasharray="3 3"/><XAxis dataKey="day" minTickGap={24} tickMargin={8}/><YAxis allowDecimals={false} width={34}/><Tooltip/><Legend/>
              {/* Recharts discovers series and legend entries from direct children. */}
              {metric === "tasks" ? <Line type="monotone" dataKey="tasks" name="任务量" stroke="#f0842b" strokeWidth={3} dot={false}/> : null}
              {metric === "usage" ? <Line type="monotone" dataKey="visits" name="浏览记录" stroke="#1689f5" strokeWidth={3} dot={false}/> : null}
              {metric === "usage" ? <Line type="monotone" dataKey="questions" name="智能问答" stroke="#8b5cf6" strokeWidth={3} dot={false}/> : null}
              {metric === "usage" ? <Line type="monotone" dataKey="favorites" name="收藏" stroke="#22b07d" strokeWidth={3} dot={false}/> : null}
            </LineChart></ResponsiveContainer>
          </AdminChartViewport></ChartPanel>
          <ChartPanel title={`各学科浏览记录（Top 10 · ${data?.window?.days ?? 30} 天）`}><AdminChartViewport aria-label={`${data?.window?.days ?? 30} 天各学科浏览记录`}>
            <ResponsiveContainer width="100%" height="100%"><BarChart data={bySubject} layout="vertical" margin={{ left: 4, right: 12 }}>
              <CartesianGrid strokeDasharray="3 3"/><XAxis type="number" allowDecimals={false}/><YAxis type="category" dataKey="subject" width={82}/><Tooltip/>
              <Bar dataKey="value" name="浏览记录" fill="#1689f5" radius={[0,8,8,0]}/>
            </BarChart></ResponsiveContainer>
          </AdminChartViewport></ChartPanel>
        </AdminResponsiveGrid>}
    {!isError && !dateError && dataUpdatedAt > 0 ? <p className="admin-data-freshness">数据更新于 {new Date(dataUpdatedAt).toLocaleString("zh-CN")}</p> : null}
  </section>;
}
