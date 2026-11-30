import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import { Download } from "lucide-react";
import { api, canUseApi } from "@/lib/api";

const PAGE_SIZE = 30;
const ACTOR_ROLES = { user: "用户", expert: "专家", admin: "管理员", system: "系统", anonymous: "匿名" };

export function AdminAudit() {
  const [page, setPage] = useState(1);
  const [actorId, setActorId] = useState("");
  const [actorRole, setActorRole] = useState<"" | keyof typeof ACTOR_ROLES>("");
  const [targetType, setTargetType] = useState("");
  const [action, setAction] = useState("");
  const [outcome, setOutcome] = useState<"" | "success" | "failure">("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const dateError = Boolean(from && to && from > to);
  const actorIdValue = actorId.trim() ? Number(actorId.trim()) : undefined;
  const actorIdError = actorId.trim() !== "" && (actorIdValue === undefined || !Number.isSafeInteger(actorIdValue) || actorIdValue <= 0);
  const filters = { actorId: actorIdValue, actorRole: actorRole || undefined, targetType: targetType.trim() || undefined, action: action.trim() || undefined, outcome: outcome || undefined, from: from ? `${from}T00:00:00.000+08:00` : undefined, to: to ? `${to}T23:59:59.999+08:00` : undefined };
  const query = useQuery({
    queryKey: ["admin-audit", page, filters],
    queryFn: () => api.audit.list.query({
      page,
      pageSize: PAGE_SIZE,
      ...filters
    }),
    enabled: canUseApi() && !dateError && !actorIdError,
    retry: 1
  });
  const totalPages = Math.max(1, Math.ceil((query.data?.total ?? 0) / PAGE_SIZE));
  const total = query.data?.total ?? 0;
  const firstVisible = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const lastVisible = Math.min(page * PAGE_SIZE, total);
  const exportAudit = useMutation({
    mutationFn: async () => {
      const csv = await api.audit.export.query(filters);
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "audit-log.csv";
      document.body.append(anchor);
      try { anchor.click(); }
      finally {
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    },
    retry: false
  });
  return <section>
    <div className="admin-top"><div><span>SECURITY AUDIT</span><h1>操作审计</h1></div></div>
    <section className="admin-table admin-audit-panel">
      <div className="panel-head admin-audit-head"><div><h3>审计事件</h3></div><span>共 {total} 条</span></div>
      <div className="admin-audit-toolbar" aria-label="审计事件筛选">
        <div className="admin-audit-fields">
          <label><span>操作者用户 ID</span><input inputMode="numeric" pattern="[0-9]*" value={actorId} placeholder="例如：3" aria-invalid={actorIdError} onChange={(event) => { setActorId(event.target.value); setPage(1); }} /></label>
          <label><span>操作者角色</span><select value={actorRole} onChange={(event) => { setActorRole(event.target.value as typeof actorRole); setPage(1); }}><option value="">全部角色</option>{Object.entries(ACTOR_ROLES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label><span>操作名称</span><input value={action} maxLength={64} placeholder="例如：user.role" onChange={(event) => { setAction(event.target.value); setPage(1); }} /></label>
          <label><span>目标类型</span><input value={targetType} maxLength={48} placeholder="例如：resource_export" onChange={(event) => { setTargetType(event.target.value); setPage(1); }} /></label>
          <label><span>执行结果</span><select value={outcome} onChange={(event) => { setOutcome(event.target.value as typeof outcome); setPage(1); }}><option value="">全部结果</option><option value="success">成功</option><option value="failure">失败</option></select></label>
          <label><span>开始日期</span><input type="date" value={from} onChange={(event) => { setFrom(event.target.value); setPage(1); }} /></label>
          <label><span>结束日期</span><input type="date" value={to} onChange={(event) => { setTo(event.target.value); setPage(1); }} /></label>
        </div>
        <div className="admin-audit-actions"><button type="button" className="outline-btn" onClick={() => exportAudit.mutate()} disabled={!canUseApi() || dateError || actorIdError || exportAudit.isPending}><Download size={16} aria-hidden="true" />{exportAudit.isPending ? "导出中…" : "导出 CSV"}</button><button type="button" className="outline-btn admin-audit-refresh" onClick={() => query.refetch()} disabled={!canUseApi() || dateError || actorIdError || query.isFetching}>{query.isFetching ? "刷新中…" : "刷新结果"}</button></div>
      </div>
      {dateError ? <p role="alert">结束日期不能早于开始日期。</p> : null}
      {actorIdError ? <p role="alert">操作者用户 ID 必须是正整数。</p> : null}
      {exportAudit.isError ? <p role="alert">{exportAudit.error instanceof TRPCClientError && exportAudit.error.data?.code === "BAD_REQUEST" ? exportAudit.error.message : "导出失败，请稍后重试。"}</p> : null}
      <div className="admin-audit-retention" aria-label="审计留存策略">
        <strong>留存策略</strong>
        {query.data?.retentionPolicy ? <>
          <span>当前配置 {query.data.retentionPolicy.effectiveDays} 天</span>
          <span>存储于 audit_logs</span>
          <span>自动清理未启用</span>
        </> : <span>等待服务端配置</span>}
      </div>
      {query.isLoading ? <div className="empty-state">读取审计事件中…</div> : null}
      {query.isError ? <div className="empty-state">审计事件加载失败。<button type="button" onClick={() => query.refetch()}>重试</button></div> : null}
      {query.data?.items.length ? <div className="admin-audit-results"><table><thead><tr><th>时间（北京时间）</th><th>操作者</th><th>操作</th><th>目标</th><th>结果</th><th>请求标识</th></tr></thead><tbody>
          {query.data.items.map((row) => <tr key={row.id}>
            <td>{new Date(row.createdAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</td>
            <td>{row.actorId === null ? (row.actorRole === "anonymous" ? "匿名" : "系统") : `#${row.actorId}`} · {ACTOR_ROLES[row.actorRole as keyof typeof ACTOR_ROLES] ?? row.actorRole ?? "系统"}</td>
            <td><code className="admin-audit-action">{row.action}</code></td>
            <td>{row.targetType}{row.targetId ? ` · ${row.targetId}` : ""}</td>
            <td><span className={`admin-audit-outcome ${row.outcome}`}>{row.outcome === "success" ? "成功" : "失败"}</span></td>
            <td><code className="admin-audit-request" title={row.requestId ?? undefined}>{row.requestId?.slice(0, 12) ?? "—"}</code></td>
          </tr>)}
        </tbody></table></div> : !dateError && !query.isLoading && !query.isError ? <div className="empty-state">暂无符合条件的审计事件。</div> : null}
      <div className="admin-audit-footer"><span>显示 {firstVisible}–{lastVisible} 条</span><div className="pagination"><button type="button" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>上一页</button><span>第 {page} / {totalPages} 页</span><button type="button" disabled={page >= totalPages} onClick={() => setPage((value) => value + 1)}>下一页</button></div></div>
    </section>
  </section>;
}
