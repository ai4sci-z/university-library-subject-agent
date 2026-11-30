import { FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { subjects } from "@/lib/constants";
import { AdminPagination } from "@/components/common/AdminPagination";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";

export function AdminExperts() {
  const { toast, toastNode } = useToast();
  const queryClient = useQueryClient();
  // 真分页：之前写死 pageSize:100 且无分页控件，库里 1314 位专家只能看到 100 位，
  // 管理员会以为平台只有这么多数据。共 N 条一律用服务端 total。
  const PAGE_SIZE = 30;
  const [page, setPage] = useState(1);

  const [showForm, setShowForm] = useState(false);
  // editingId 区分「新增」与「编辑」：编辑时表单回填现有专家资料，提交走 update 而非 create。
  const [editingId, setEditingId] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [institution, setInstitution] = useState("");
  const [title, setTitle] = useState("");
  const [verified, setVerified] = useState(false);
  const [subject, setSubject] = useState<(typeof subjects)[number]>("交叉学科");
  const [bio, setBio] = useState("");
  const [researchAreas, setResearchAreas] = useState("");
  const [institutionHomepageUrl, setInstitutionHomepageUrl] = useState("");
  const [academicHomepageUrl, setAcademicHomepageUrl] = useState("");
  const [profileSourceName, setProfileSourceName] = useState("");
  const [profileSourceUrl, setProfileSourceUrl] = useState("");
  const [rightsNote, setRightsNote] = useState("");
  // 停用是管理员的破坏性操作，先弹确认再执行，避免手滑直接下线专家。
  const [pendingDelete, setPendingDelete] = useState<{ id: number; name: string } | null>(null);
  const [pendingReview, setPendingReview] = useState<{
    id: number;
    name: string;
    action: "approve" | "reject";
  } | null>(null);
  const [reviewNotes, setReviewNotes] = useState("");
  const query = useQuery({
    queryKey: ["admin-experts", page],
    queryFn: () => api.experts.adminList.query({ page, pageSize: PAGE_SIZE }),
    refetchInterval: 30_000,   // 管理端数据 30 秒自动对齐数据库，操作后另有 invalidate 即时刷新
    enabled: canUseApi(),
    retry: 1
  });
  const applicationsQuery = useQuery({
    queryKey: ["admin-expert-applications"],
    queryFn: () => api.expertApplications.list.query(),
    enabled: canUseApi(),
    retry: 1,
    refetchInterval: 30_000
  });
  // 不再保留演示数据兜底：管理端必须呈现真实库存，接口失败就明确报错让人重试。
  const rows = query.data?.items ?? [];
  // 操作会同时影响列表任意页与总览统计，所以用前缀 key 一并失效，而不是只刷当前页。
  async function invalidateAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["admin-experts"] }),
      queryClient.invalidateQueries({ queryKey: ["admin-overview"] }),
      queryClient.invalidateQueries({ queryKey: ["experts"] })
    ]);
  }
  function resetForm() { setEditingId(null); setName(""); setInstitution(""); setTitle(""); setVerified(false); setSubject("交叉学科"); setBio(""); setResearchAreas(""); setInstitutionHomepageUrl(""); setAcademicHomepageUrl(""); setProfileSourceName(""); setProfileSourceUrl(""); setRightsNote(""); }
  const save = useMutation({
    mutationFn: () => {
      // 职称与认证由管理员如实填写，不再写死「教授 · 博士生导师」和默认已认证，避免造假档案。
      const payload = { name, subject, institution, title, bio: bio || undefined, researchAreas: researchAreas.split(/[、,，]/).map((item) => item.trim()).filter(Boolean), institutionHomepageUrl: institutionHomepageUrl || undefined, academicHomepageUrl: academicHomepageUrl || undefined, profileSourceName: profileSourceName || undefined, profileSourceUrl: profileSourceUrl || undefined, rightsNote: rightsNote || undefined, metadataVerifiedAt: profileSourceUrl ? new Date() : undefined, verified };
      return editingId === null ? api.experts.create.mutate(payload) : api.experts.update.mutate({ id: editingId, ...payload });
    },
    onSuccess: async () => { await invalidateAll(); resetForm(); setShowForm(false); toast("专家已保存。"); },
    onError: () => toast("保存失败，请确认完整开发环境正在运行。")
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.experts.remove.mutate({ id }),
    onSuccess: async () => {
      await invalidateAll();
      // 末页只剩这一条被停用时回退一页，否则会停在一个空页上让人误以为没数据。
      if (rows.length === 1 && page > 1) setPage(page - 1);
      toast("专家已停用。");
    },
    onError: () => toast("停用失败。")
  });
  const restore = useMutation({
    mutationFn: (id: number) => api.experts.update.mutate({ id, isActive: true }),
    onSuccess: async () => {
      await invalidateAll();
      toast("专家已恢复展示。");
    },
    onError: () => toast("恢复展示失败。")
  });
  const reviewApplication = useMutation({
    mutationFn: ({ id, approved, adminNotes }: { id: number; approved: boolean; adminNotes?: string }) =>
      approved
        ? api.expertApplications.approve.mutate({ id, ...(adminNotes ? { adminNotes } : {}) })
        : api.expertApplications.reject.mutate({ id, adminNotes: adminNotes ?? "" }),
    onSuccess: async () => {
      await Promise.all([applicationsQuery.refetch(), invalidateAll()]);
      setPendingReview(null);
      setReviewNotes("");
      toast("专家入驻审核结果已保存；通过后已同步专家档案，并要求申请人从专家入口重新登录。");
    },
    // 失败时不关闭弹窗、不清空输入，便于管理员修正说明后重试。
    onError: (error: unknown) => toast(`专家入驻审核失败：${error instanceof Error ? error.message : "请确认完整开发环境正在运行。"}`)
  });
  function submit(event: FormEvent) { event.preventDefault(); if (name.trim() && institution.trim() && title.trim()) save.mutate(); }
  function openEdit(row: (typeof rows)[number]) {
    setEditingId(Number(row.id));
    setName(row.name);
    setInstitution(row.institution);
    setTitle(row.title ?? "");
    setVerified(Boolean(row.verified));
    setSubject((subjects as readonly string[]).includes(row.subject) ? (row.subject as (typeof subjects)[number]) : "交叉学科");
    setBio(row.bio ?? "");
    setResearchAreas(Array.isArray(row.researchAreas) ? row.researchAreas.filter((item): item is string => typeof item === "string").join("、") : "");
    setInstitutionHomepageUrl(row.institutionHomepageUrl ?? "");
    setAcademicHomepageUrl(row.academicHomepageUrl ?? "");
    setProfileSourceName(row.profileSourceName ?? "");
    setProfileSourceUrl(row.profileSourceUrl ?? "");
    setRightsNote(row.rightsNote ?? "");
    setShowForm(true);
  }
  function openReview(row: { id: number; name: string }, action: "approve" | "reject") {
    setPendingReview({ id: Number(row.id), name: row.name, action });
    setReviewNotes("");
  }
  function submitReview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pendingReview || reviewApplication.isPending) return;
    const adminNotes = reviewNotes.trim();
    if (pendingReview.action === "reject" && !adminNotes) {
      toast("请填写驳回原因。");
      return;
    }
    reviewApplication.mutate({
      id: pendingReview.id,
      approved: pendingReview.action === "approve",
      adminNotes: adminNotes || undefined
    });
  }
  return <section>
    <div className="admin-top"><div><span>ADMIN MODULE</span><h1>专家管理</h1><p>管理专家资料、认证状态、研究方向与展示信息。</p></div><button className="btn primary" onClick={() => { resetForm(); setShowForm(true); }}>+ 新增专家</button></div>
    {toastNode}
    <ResponsiveFormDialog
      open={showForm}
      title={editingId === null ? "新增专家" : "编辑专家"}
      description="新增公开档案不等于专家本人入驻；账号绑定仅由专家注册审核或用户管理完成。"
      onClose={() => setShowForm(false)}
      onSubmit={submit}
      size="wide"
      testId="admin-expert-form-dialog"
      actions={<>
        <button type="button" className="btn ghost" onClick={() => setShowForm(false)}>取消</button>
        <button className="btn primary" disabled={save.isPending}>{save.isPending ? "保存中…" : "保存"}</button>
      </>}
    >
      <div className="admin-form-preview">
        <div className="form-grid">
          <label>姓名<input required value={name} onChange={(event) => setName(event.target.value)} /></label>
          <label>职称<input required placeholder="如：教授 · 博士生导师" value={title} onChange={(event) => setTitle(event.target.value)} /></label>
          <label>学科<select value={subject} onChange={(event) => setSubject(event.target.value as (typeof subjects)[number])}>{subjects.map((item) => <option key={item}>{item}</option>)}</select></label>
          <label>所在机构<input required value={institution} onChange={(event) => setInstitution(event.target.value)} /></label>
          <label>研究方向<input value={researchAreas} onChange={(event) => setResearchAreas(event.target.value)} placeholder="使用顿号分隔" /></label>
          <label>机构官网<input type="url" value={institutionHomepageUrl} onChange={(event) => setInstitutionHomepageUrl(event.target.value)} placeholder="https://…" /></label>
          <label>个人学术主页<input type="url" value={academicHomepageUrl} onChange={(event) => setAcademicHomepageUrl(event.target.value)} placeholder="https://…" /></label>
          <label>档案来源名称<input value={profileSourceName} onChange={(event) => setProfileSourceName(event.target.value)} /></label>
          <label>档案来源链接<input type="url" value={profileSourceUrl} onChange={(event) => setProfileSourceUrl(event.target.value)} placeholder="https://…" /></label>
          <label className="form-span">学术简介<textarea rows={4} value={bio} onChange={(event) => setBio(event.target.value)} /></label>
          <label className="form-span">公开资料使用说明<textarea rows={3} value={rightsNote} onChange={(event) => setRightsNote(event.target.value)} /></label>
          <label className="checkbox-label"><input type="checkbox" checked={verified} onChange={(event) => setVerified(event.target.checked)} />资料已由管理员核验（没有绑定专家账号时仍显示“暂未入驻”）</label>
        </div>
      </div>
    </ResponsiveFormDialog>
    <section className="admin-table"><div className="panel-head"><h3>专家列表</h3><span>共 {query.data?.total ?? 0} 条</span></div><table><thead><tr><th>专家</th><th>学科</th><th>机构</th><th>入驻</th><th>资料核验</th><th>状态</th><th>操作</th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}><td>{row.name}</td><td>{row.subject}</td><td>{row.institution}</td><td>{row.userId != null && row.verified ? "已入驻" : "暂未入驻"}</td><td>{row.metadataVerifiedAt ? "已核验" : "未核验"}</td><td>{row.isActive ? "展示中" : "已归档"}</td><td className="admin-ops"><button onClick={() => openEdit(row)}>编辑</button>　{row.isActive ? <button disabled={remove.isPending} onClick={() => setPendingDelete({ id: Number(row.id), name: row.name })}>停用</button> : <button disabled={restore.isPending} onClick={() => restore.mutate(Number(row.id))}>恢复展示</button>}</td></tr>)}</tbody></table>
    {query.isLoading ? <div className="empty-state">读取中…</div> : null}
    {query.isError ? <div className="empty-state">加载失败，请重试　<button className="btn" onClick={() => query.refetch()}>重试</button></div> : null}
    {query.data && rows.length === 0 ? <div className="empty-state">暂无专家档案，点击「+ 新增专家」创建第一位专家。</div> : null}
    <AdminPagination page={page} pageSize={PAGE_SIZE} total={query.data?.total ?? 0} onChange={setPage} /></section>
    <section className="admin-table"><div className="panel-head"><h3>专家入驻申请审核</h3><span>共 {applicationsQuery.data?.items.length ?? 0} 条 · 30 秒自动刷新</span></div><table><thead><tr><th>申请人</th><th>职称 / 机构</th><th>学科</th><th>账号核验</th><th>状态</th><th>审核说明</th><th>操作</th></tr></thead><tbody>{applicationsQuery.data?.items.map((row) => <tr key={row.id}><td>{row.name}</td><td>{row.title}<br />{row.institution}</td><td>{row.subject}</td><td>{row.accountStatus === "active" && row.emailVerifiedAt ? "邮箱已核验，待专家审核" : "账号尚未完成邮箱核验"}</td><td>{({ pending: "待审核", reviewing: "审核中", approved: "已通过", rejected: "已驳回" } as Record<string, string>)[row.status] ?? row.status}</td><td className="admin-application-notes">{row.adminNotes ?? "未填写"}</td><td className="admin-ops">{row.canApprove ? (<>
                  <button title="通过后同步专家档案并升级账号角色" disabled={reviewApplication.isPending} onClick={() => openReview(row, "approve")}>通过</button>
                  <button disabled={reviewApplication.isPending} onClick={() => openReview(row, "reject")}>驳回</button>
                </>) : row.status === "pending" || row.status === "reviewing" ? <span className="admin-ops-done">暂不可审核</span> : <span className="admin-ops-done">已处理</span>}</td></tr>)}</tbody></table>{applicationsQuery.data && applicationsQuery.data.items.length === 0 ? <div className="empty-state">暂无专家入驻申请。</div> : null}</section>
    <ResponsiveFormDialog
      open={Boolean(pendingReview)}
      title={pendingReview?.action === "reject" ? "填写驳回原因" : "填写审核说明"}
      description={pendingReview ? `申请人：${pendingReview.name}` : undefined}
      onClose={() => {
        if (!reviewApplication.isPending) {
          setPendingReview(null);
          setReviewNotes("");
        }
      }}
      dismissible={!reviewApplication.isPending}
      onSubmit={submitReview}
      size="compact"
      testId="expert-application-review-dialog"
      actions={<>
        <button type="button" className="btn ghost" disabled={reviewApplication.isPending} onClick={() => { setPendingReview(null); setReviewNotes(""); }}>取消</button>
        <button type="submit" className="btn primary" disabled={reviewApplication.isPending || (pendingReview?.action === "reject" && !reviewNotes.trim())}>
          {reviewApplication.isPending ? "正在保存…" : pendingReview?.action === "reject" ? "确认驳回" : "确认通过"}
        </button>
      </>}
    >
      <label>
        <span>{pendingReview?.action === "reject" ? "驳回原因" : "审核说明（可选）"}</span>
        <textarea
          rows={5}
          maxLength={2000}
          required={pendingReview?.action === "reject"}
          value={reviewNotes}
          onChange={(event) => setReviewNotes(event.target.value)}
          placeholder={pendingReview?.action === "reject" ? "请填写申请人可理解的补充材料或修改原因" : "可填写核验依据或入驻说明"}
        />
      </label>
    </ResponsiveFormDialog>
    <ConfirmDialog open={Boolean(pendingDelete)} title="停用专家" description={pendingDelete ? `确定停用专家「${pendingDelete.name}」吗？停用后前台将不再展示该专家。` : undefined} confirmText="停用" onConfirm={() => { if (pendingDelete) remove.mutate(pendingDelete.id); setPendingDelete(null); }} onCancel={() => setPendingDelete(null)} />
  </section>;
}
