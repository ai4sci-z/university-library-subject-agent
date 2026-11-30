import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { subjects } from "@/lib/constants";
import { useAuth } from "@/hooks/useAuth";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { AdminPagination } from "@/components/common/AdminPagination";

const roleLabels = { user: "普通用户", expert: "专家", admin: "管理员" } as const;

export function AdminUsers() {
  const { user } = useAuth();
  const { toast, toastNode } = useToast();
  const client = useQueryClient();
  // 重置密码分两步：先弹确认（pendingReset），成功后把临时密码放进 tempResult 弹层。
  // 临时密码只在接口返回时出现一次，后端存的是哈希，关掉弹层就再也拿不到，所以要显式提醒管理员先抄下来。
  const [pendingReset, setPendingReset] = useState<{ userId: number; displayName: string } | null>(null);
  const [tempResult, setTempResult] = useState<{ displayName: string; tempPassword: string } | null>(null);
  const [pendingStatus, setPendingStatus] = useState<{ userId: number; displayName: string; next: "active" | "disabled" } | null>(null);
  const [pendingExpert, setPendingExpert] = useState<{ userId: number; displayName: string } | null>(null);
  const [expertTitle, setExpertTitle] = useState("");
  const [expertInstitution, setExpertInstitution] = useState("");
  const [expertSubject, setExpertSubject] = useState<(typeof subjects)[number]>("交叉学科");
  const PAGE_SIZE = 50;
  const [page, setPage] = useState(1);
  const [keyword, setKeyword] = useState("");
  const query = useQuery({
    queryKey: ["admin-users", page, keyword],
    queryFn: () => api.localAuth.listUsers.query({ keyword: keyword.trim() || undefined, page, pageSize: PAGE_SIZE }),
    enabled: canUseApi(),
    retry: 1,
    refetchInterval: 30_000
  });
  const rows = query.data?.items ?? [];
  const setRole = useMutation({
    mutationFn: (input:
      | { userId: number; role: "user" | "admin" }
      | { userId: number; role: "expert"; expertProfile?: { title: string; institution: string; subject: string } }
    ) => api.localAuth.setRole.mutate(input),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["admin-users"] });
      await client.invalidateQueries({ queryKey: ["admin-overview"] });
      setPendingExpert(null);
      setExpertTitle("");
      setExpertInstitution("");
      toast("用户角色已更新。");
    },
    onError: (error) => toast(error.message || "角色更新失败。")
  });
  const resetPassword = useMutation({
    mutationFn: (userId: number) => api.localAuth.adminResetPassword.mutate({ userId }),
    onSuccess: async (result, _userId) => {
      await client.invalidateQueries({ queryKey: ["admin-users"] });
      await client.invalidateQueries({ queryKey: ["admin-overview"] });
      setTempResult({ displayName: pendingReset?.displayName ?? "该用户", tempPassword: result.tempPassword });
      setPendingReset(null);
    },
    onError: (error) => { toast(error.message || "重置密码失败。"); setPendingReset(null); }
  });
  const verifyEmail = useMutation({
    mutationFn: (userId: number) => api.localAuth.adminVerifyEmail.mutate({ userId }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["admin-users"] }); toast("邮箱已确认，账号已激活。"); },
    onError: (error) => toast(error.message || "邮箱确认失败。")
  });
  const setStatus = useMutation({
    mutationFn: (input: { userId: number; status: "active" | "disabled" }) => api.localAuth.setStatus.mutate(input),
    onSuccess: async (_result, input) => {
      await client.invalidateQueries({ queryKey: ["admin-users"] });
      await client.invalidateQueries({ queryKey: ["admin-overview"] });
      setPendingStatus(null);
      toast(input.status === "active" ? "账号已启用，旧登录会话仍需重新登录。" : "账号已停用，旧登录会话已失效。");
    },
    onError: (error) => { toast(error.message || "账号状态更新失败。"); setPendingStatus(null); }
  });
  return <section>
    <div className="admin-top"><div><span>ADMIN MODULE</span><h1>用户管理</h1><p>查看本地与 OAuth 账号、登录状态并配置用户、专家和管理员角色。</p></div></div>
    {toastNode}
    <section className="admin-table">
      <div className="panel-head"><h3>用户账号列表</h3><span>共 {query.data?.total ?? 0} 条</span></div>
      <div className="admin-filter">
        <label htmlFor="admin-users-keyword">搜索用户</label>
        <input
          id="admin-users-keyword"
          aria-label="搜索用户名、姓名或邮箱"
          value={keyword}
          onChange={(event) => { setKeyword(event.target.value); setPage(1); }}
          placeholder="搜索用户名、姓名或邮箱"
          autoComplete="off"
        />
      </div>
      {query.isLoading ? <div className="detail-section"><p>读取中…</p></div> : null}
      {query.isError ? <div className="detail-section"><p>加载失败，请重试。</p><button type="button" onClick={() => query.refetch()}>重试</button></div> : null}
      {!query.isLoading && !query.isError && rows.length === 0 ? <div className="detail-section"><p>暂无用户账号。</p></div> : null}
      {rows.length > 0 ? <table><thead><tr><th>用户</th><th>用户名</th><th>邮箱</th><th>状态</th><th>来源</th><th>当前角色</th><th>操作</th></tr></thead><tbody>{rows.map((row) => {
        const isOauth = row.source === "oauth";
        const isCurrentAdmin = row.role === "admin" && String(row.userId) === user?.id;
        const localStatus = row.status ?? null;
        const statusLabel = isOauth
          ? "第三方认证"
          : localStatus === "pending_verification" ? "待验证"
            : localStatus === "temporarily_locked" ? "临时锁定"
              : localStatus === "disabled" ? "已停用" : "已启用";
        const nextStatus: "active" | "disabled" = localStatus === "disabled" || localStatus === "temporarily_locked" ? "active" : "disabled";
        return <tr key={row.id}>
          <td>{row.displayName}</td>
          <td>{row.username ?? "—"}</td>
          <td>{row.email}</td>
          <td>{row.emailVerifiedAt && localStatus === "active" ? "已验证" : statusLabel}</td>
          <td>{isOauth ? "OAuth" : "本地注册"}</td>
          <td>{roleLabels[row.role]}</td>
          <td className="admin-ops">
            {/* 管理员可调整所有账号的主角色；OAuth 账号没有本地密码，因此只禁用密码重置。 */}
            <select disabled={isCurrentAdmin || setRole.isPending} title={isCurrentAdmin ? "当前管理员不能给自己降级" : undefined} value={row.role} onChange={(event) => {
              const role = event.target.value as "user" | "admin" | "expert";
              if (role === "expert") {
                setPendingExpert({ userId: Number(row.userId), displayName: row.displayName });
                return;
              }
              setRole.mutate({ userId: Number(row.userId), role });
            }}>
              <option value="user">普通用户</option>
              <option value="expert">专家</option>
              <option value="admin">管理员</option>
            </select>
            <button type="button" disabled={isOauth || resetPassword.isPending} title={isOauth ? "OAuth 账号没有本地密码，无法重置" : undefined} onClick={() => setPendingReset({ userId: Number(row.userId), displayName: row.displayName })}>重置密码</button>
            {!isOauth && row.status === "pending_verification" ? <button type="button" disabled={verifyEmail.isPending} onClick={() => verifyEmail.mutate(Number(row.userId))}>确认邮箱并激活</button> : null}
            {!isOauth && row.status !== "pending_verification" ? <button
              type="button"
              disabled={isCurrentAdmin || setStatus.isPending}
              title={isCurrentAdmin ? "当前管理员不能停用自己的账号" : undefined}
              onClick={() => setPendingStatus({ userId: Number(row.userId), displayName: row.displayName, next: nextStatus })}
            >{nextStatus === "active" ? "启用账号" : "停用账号"}</button> : null}
          </td>
        </tr>;
      })}</tbody></table> : null}
      {!query.isError ? <AdminPagination page={page} pageSize={PAGE_SIZE} total={query.data?.total ?? 0} onChange={setPage} /> : null}
    </section>
    <ConfirmDialog open={Boolean(pendingReset)} title="重置用户密码" description={pendingReset ? `确定为「${pendingReset.displayName}」生成临时密码吗？该用户所有已登录设备会立即下线，需用临时密码重新登录。` : undefined} confirmText="确认重置" onConfirm={() => { if (pendingReset) resetPassword.mutate(pendingReset.userId); }} onCancel={() => setPendingReset(null)} />
    <ConfirmDialog
      open={Boolean(pendingStatus)}
      title={pendingStatus?.next === "active" ? "启用用户账号" : "停用用户账号"}
      description={pendingStatus ? (pendingStatus.next === "active"
        ? `确定启用「${pendingStatus.displayName}」吗？该账号之前的登录凭证不会恢复。`
        : `确定停用「${pendingStatus.displayName}」吗？该账号的现有登录会话将立即失效。`) : undefined}
      confirmText={pendingStatus?.next === "active" ? "确认启用" : "确认停用"}
      onConfirm={() => { if (pendingStatus) setStatus.mutate({ userId: pendingStatus.userId, status: pendingStatus.next }); }}
      onCancel={() => setPendingStatus(null)}
    />
    <ResponsiveFormDialog
      open={Boolean(pendingExpert)}
      title={`将「${pendingExpert?.displayName ?? "用户"}」设为专家`}
      description="专家账号只能从专家入口登录；确认后旧角色会话立即失效，并创建或恢复其专家档案。"
      onClose={() => setPendingExpert(null)}
      onSubmit={(event) => {
          event.preventDefault();
          if (pendingExpert) setRole.mutate({ userId: pendingExpert.userId, role: "expert", expertProfile: { title: expertTitle, institution: expertInstitution, subject: expertSubject } });
        }}
      actions={<><button type="button" className="btn ghost" onClick={() => setPendingExpert(null)}>取消</button><button className="btn primary" disabled={setRole.isPending}>{setRole.isPending ? "正在转换…" : "确认转换为专家"}</button></>}
    >
        <div className="admin-form-preview">
          <div className="form-grid">
            <label>职称<input required value={expertTitle} onChange={(event) => setExpertTitle(event.target.value)} placeholder="如：副教授" /></label>
            <label>所在机构<input required value={expertInstitution} onChange={(event) => setExpertInstitution(event.target.value)} /></label>
            <label>学科<select value={expertSubject} onChange={(event) => setExpertSubject(event.target.value as (typeof subjects)[number])}>{subjects.map((item) => <option key={item}>{item}</option>)}</select></label>
          </div>
        </div>
    </ResponsiveFormDialog>
    <ResponsiveFormDialog open={Boolean(tempResult)} title="密码已重置" description="此密码仅显示这一次，关闭后无法再次查看，请立即抄送给用户，并提醒其登录后尽快修改密码。" onClose={() => setTempResult(null)} size="compact" dismissible={false} actions={<button type="button" className="btn primary" onClick={() => setTempResult(null)}>我已记录</button>}>
      <p>「{tempResult?.displayName ?? "该用户"}」的临时密码：</p>
      <p><strong>{tempResult?.tempPassword}</strong></p>
    </ResponsiveFormDialog>
  </section>;
}
