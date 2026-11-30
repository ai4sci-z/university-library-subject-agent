import { FormEvent, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/useToast";
import { api, canUseApi } from "@/lib/api";
import { subjects } from "@/lib/constants";
import { actionsByKind } from "@/lib/userActions";
import { SubmissionResults } from "@/components/profile/SubmissionResults";
import { ExpertAvatar } from "@/components/common/ExpertAvatar";
import { ExpertProfileEditor, type ExpertProfileDraft } from "@/components/profile/ExpertProfileEditor";
import { ProfileEditDialog } from "@/components/profile/ProfileEditDialog";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { UserStatsSummary } from "@/components/profile/UserStatsSummary";
import { PersonalAnnotations } from "@/components/profile/PersonalAnnotations";
import { RegistrationList } from "@/components/registrations/RegistrationList";
import { consultationAttachmentSummary, formatConsultationTime, groupConsultationMessages, type ConsultationMessage } from "@/lib/consultation";

const fallbackData = {
  个人信息: [["用户ID","1"],["用户名","用户1"],["身份","普通用户"],["所属学院","未填写"],["专业领域","未填写"],["年级","未填写"],["研究方向","未填写"]],
  学术成果: [["成果标题","生成式AI辅助学科服务综述"],["成果类型","课程论文"],["审核状态","待完善"]],
  浏览记录: [["最近浏览","期刊导航 · 哲学研究"],["最近浏览","专家学者 · 张立群"],["记录来源","前台访问行为"]],
  收藏资源: [["收藏资源","生成式人工智能赋能高校图书馆智慧服务研究"],["同步位置","管理端用户个人中心管理"]],
  个人标注: [],
  报名活动: [],
  反馈记录: [["反馈主题","希望增加更多真实期刊数据"],["处理状态","已受理"]]
} as const;
type ProfileTab = keyof typeof fallbackData;
const identityLabels: Record<string, string> = { student: "学生", teacher: "教师", researcher: "研究人员", other: "其他" };
const statusLabels: Record<string, string> = { pending: "待审核", published: "已通过", rejected: "已驳回", open: "待处理", processing: "处理中", resolved: "已解决", closed: "已关闭", approved: "已通过" };
const expertApplicationStatusLabels: Record<string, string> = { pending: "待审核", reviewing: "审核中", approved: "已通过", rejected: "已驳回" };

function dynamicRows(tab: ProfileTab): [string, string][] {
  if (tab === "收藏资源") return actionsByKind("收藏资源").flatMap((item) => [["新增收藏", item.title], ["收藏状态", `${item.status} · ${item.time}`]] as [string, string][]);
  if (tab === "反馈记录") return [...actionsByKind("投稿评价"), ...actionsByKind("专家咨询")].flatMap((item) => [["新增记录", `${item.module} · ${item.title}`], ["处理状态", `${item.status} · ${item.time}`]] as [string, string][]);
  if (tab === "浏览记录") return actionsByKind("关注专家").flatMap((item) => [["关注专家", item.title], ["关注状态", `${item.status} · ${item.time}`]] as [string, string][]);
  return [];
}

export function Profile() {
  const { user } = useAuth();
  const location = useLocation();
  const client = useQueryClient();
  // 支持 ?tab= 深链：站内通知点击后要能直达对应标签页（如反馈记录）
  const tabFromUrl = new URLSearchParams(window.location.search).get("tab") as ProfileTab | null;
  const validTabs: ProfileTab[] = ["个人信息", "浏览记录", "收藏资源", "个人标注", "报名活动", "反馈记录", "学术成果"];
  const [tab, setTab] = useState<ProfileTab>(tabFromUrl && validTabs.includes(tabFromUrl) ? tabFromUrl : "个人信息");
  useEffect(() => {
    const next = new URLSearchParams(location.search).get("tab") as ProfileTab | null;
    if (next && validTabs.includes(next)) setTab(next);
  }, [location.search]);
  const [showEdit, setShowEdit] = useState(false);
  const [showPublication, setShowPublication] = useState(false);
  const [showExpertApplication, setShowExpertApplication] = useState(false);
  const { showToast, toastNode } = useToast();
  // 编辑表单字段。后端 updateProfile 支持学校/学院/专业/年级/身份/手机号/研究方向，
  // 之前表单只放了学校和研究方向——「个人信息」里展示着专业、手机号却没有任何地方能填，
  // 用户只能看着一排「未填写」干着急。现在补齐。
  const [school, setSchool] = useState("");
  const [college, setCollege] = useState("");
  const [major, setMajor] = useState("");
  const [year, setYear] = useState("");
  const [phone, setPhone] = useState("");
  const [identity, setIdentity] = useState<"student" | "teacher" | "researcher" | "other" | "">("");
  const [researchField, setResearchField] = useState("");
  const [publicationTitle, setPublicationTitle] = useState("");
  const [publicationType, setPublicationType] = useState("论文");
  const [publicationSubject, setPublicationSubject] = useState("交叉学科");
  const [publicationAuthors, setPublicationAuthors] = useState(user?.name ?? "");
  const [publicationJournal, setPublicationJournal] = useState("");
  const [publicationYear, setPublicationYear] = useState(String(new Date().getFullYear()));
  const [publicationDoi, setPublicationDoi] = useState("");
  const [publicationUrl, setPublicationUrl] = useState("");
  const [publicationDescription, setPublicationDescription] = useState("");
  const [expertTitle, setExpertTitle] = useState("");
  const [expertInstitution, setExpertInstitution] = useState("");
  const [expertSubject, setExpertSubject] = useState<(typeof subjects)[number]>("交叉学科");
  const [expertEmail, setExpertEmail] = useState("");
  const [expertPhone, setExpertPhone] = useState("");
  const [expertBio, setExpertBio] = useState("");
  const [expertResearchAreas, setExpertResearchAreas] = useState("");
  const profileQuery = useQuery({ queryKey: ["my-profile"], queryFn: () => api.localAuth.profile.query(), enabled: canUseApi(), retry: 1 });
  const expertProfileQuery = useQuery({ queryKey: ["expert-my-profile"], queryFn: () => api.experts.myProfile.query(), enabled: canUseApi() && user?.role === "expert", retry: 1 });
  const expertApplicationsQuery = useQuery({ queryKey: ["my-expert-applications"], queryFn: () => api.expertApplications.listMine.query(), enabled: canUseApi() && user?.role === "user", retry: 1 });
  const publicationsQuery = useQuery({ queryKey: ["my-publications"], queryFn: () => api.publications.listMine.query(), enabled: canUseApi(), retry: 1 });
  const favoritesQuery = useQuery({ queryKey: ["my-favorites"], queryFn: () => api.favorites.listMine.query(), enabled: canUseApi(), retry: 1 });
  const feedbackQuery = useQuery({ queryKey: ["my-feedback"], queryFn: () => api.feedback.listMine.query(), enabled: canUseApi(), retry: 1 });
  const reportsQuery = useQuery({ queryKey: ["my-resource-reports"], queryFn: () => api.reports.listMine.query(), enabled: canUseApi(), retry: 1 });
  const journalReviewsQuery = useQuery({ queryKey: ["my-journal-reviews"], queryFn: () => api.journalReviews.listMine.query(), enabled: canUseApi(), retry: 1 });
  const browseQuery = useQuery({ queryKey: ["my-browse"], queryFn: () => api.browse.listMine.query(), enabled: canUseApi(), retry: 1 });
  const consultationsQuery = useQuery({ queryKey: ["my-consultations"], queryFn: () => api.consultations.listMine.query(), enabled: canUseApi(), retry: 1 });
  const consultationSessions = useMemo(() => groupConsultationMessages(
    (consultationsQuery.data?.items ?? []) as ConsultationMessage[]
  ), [consultationsQuery.data]);
  const updateProfile = useMutation({
    mutationFn: () => api.localAuth.updateProfile.mutate({
      school: school || undefined,
      college: college || undefined,
      major: major || undefined,
      year: year || undefined,
      phone: phone || undefined,
      identity: identity || undefined,
      researchField: researchField || undefined
    }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["my-profile"] }); setShowEdit(false); showToast("个人资料已保存"); },
    onError: () => showToast("保存失败，请稍后重试")
  });
  const updateExpertProfile = useMutation({
    mutationFn: (draft: ExpertProfileDraft) => api.experts.updateMine.mutate({
      title: draft.title.trim(), institution: draft.institution.trim(), email: draft.email.trim(),
      phone: draft.phone.trim(), office: draft.office.trim(), bio: draft.bio.trim(),
      researchAreas: draft.researchAreas.split(/[、,，]/).map((item) => item.trim()).filter(Boolean)
    }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["expert-my-profile"] }); setShowEdit(false); showToast("专家资料已保存"); },
    onError: () => showToast("保存失败，请稍后重试")
  });
  const submitPublication = useMutation({
    mutationFn: () => api.publications.submit.mutate({
      title: publicationTitle, publicationType: "论文", subject: publicationSubject,
      authors: publicationAuthors, journal: publicationJournal,
      publicationYear: Number(publicationYear), doi: publicationDoi,
      url: publicationUrl, description: publicationDescription
    }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["my-publications"] });
      setPublicationTitle(""); setPublicationAuthors(user?.name ?? ""); setPublicationJournal("");
      setPublicationDoi(""); setPublicationUrl(""); setPublicationDescription("");
      setShowPublication(false); showToast("学术成果已提交，等待管理员核验来源后公开。");
    },
    onError: () => showToast("提交失败，请稍后重试")
  });
  const submitExpertApplication = useMutation({
    mutationFn: () => api.expertApplications.submit.mutate({
      name: user?.name ?? "",
      title: expertTitle,
      institution: expertInstitution,
      subject: expertSubject,
      email: expertEmail,
      phone: expertPhone || undefined,
      bio: expertBio || undefined,
      researchAreas: expertResearchAreas.split(/[、,，]/).map((item) => item.trim()).filter(Boolean)
    }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["my-expert-applications"] });
      setShowExpertApplication(false);
      showToast("专家入驻申请已提交，请等待管理员审核。");
    },
    onError: (error) => showToast(error instanceof Error ? error.message : "申请提交失败，请稍后重试")
  });
  const databaseRows = useMemo<Record<ProfileTab, [string, string][]>>(() => {
    const profile = profileQuery.data?.profile;
    const expert = expertProfileQuery.data;
    const publicationRows = publicationsQuery.data?.items.flatMap((item) => [
      ["成果标题", item.title],
      ["成果类型 / 状态", `${item.publicationType} · ${statusLabels[item.status] ?? item.status}`],
      ...(item.adminNotes ? [[item.status === "rejected" ? "管理员驳回原因" : "管理员审核说明", item.adminNotes] as [string, string]] : [])
    ] as [string, string][]) ?? [];
    const favoriteRows = favoritesQuery.data?.items.flatMap((item) => [["收藏资源", item.title], ["学科 / 类型", `${item.subject} · ${item.resourceType}`]] as [string, string][]) ?? [];
    const browseRows = browseQuery.data?.items.flatMap((item) => [["最近浏览", `${item.module} · ${item.title}`], ["浏览时间", new Date(item.createdAt).toLocaleString("zh-CN", { hour12: false })]] as [string, string][]) ?? [];
    const consultationRows = [...(consultationsQuery.data?.items ?? [])]
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
      .map((item) => [item.role === "expert" ? "专家回复" : "我的咨询", item.content] as [string, string]);
    return {
      个人信息: user?.role === "expert" ? [["用户名", user?.name ?? "-"], ["职称", expert?.title ?? "未填写"], ["所在机构", expert?.institution ?? "未填写"], ["邮箱", expert?.email ?? "未填写"], ["联系电话", expert?.phone ?? "未填写"], ["办公地点", expert?.office ?? "未填写"], ["研究方向", Array.isArray(expert?.researchAreas) && expert.researchAreas.length ? expert.researchAreas.join("、") : "未填写"]] : [["用户ID", String(user?.id ?? "-")], ["用户名", user?.name ?? "-"], ["账号角色", user?.role ?? "-"], ["身份类型", identityLabels[profile?.identity ?? ""] ?? "未填写"], ["手机号", profile?.phone ?? "未填写"], ["学校", profile?.school ?? "未填写"], ["学院", profile?.college ?? "未填写"], ["专业", profile?.major ?? "未填写"], ["年级", profile?.year ?? "未填写"], ["研究方向", profile?.researchField ?? "未填写"]],
      学术成果: publicationRows,
      浏览记录: browseRows,
      收藏资源: favoriteRows,
      个人标注: [],
      报名活动: [],
      反馈记录: consultationRows
    };
  }, [profileQuery.data, expertProfileQuery.data, publicationsQuery.data, favoritesQuery.data, consultationsQuery.data, browseQuery.data, user]);
  // 在线时只显示数据库真实记录，没有就诚实显示空状态；演示垫底数据仅用于离线单文件预览
  const rows = canUseApi()
    ? databaseRows[tab]
    : [...dynamicRows(tab), ...fallbackData[tab].map(([label, value]) => [label, value] as [string, string])];
  const emptyHints: Record<ProfileTab, string> = {
    个人信息: "暂无资料",
    学术成果: "还没有提交过学术成果，点击右上角「提交成果」即可登记。",
    浏览记录: "还没有浏览记录，浏览学科资源、期刊、活动、专家或前沿动态后会自动记录在这里。",
    收藏资源: "还没有收藏，进入资源详情页点击「收藏资源」即可加入。",
    个人标注: "还没有个人标注。",
    报名活动: "还没有报名活动，去「学术活动」选择感兴趣的活动报名吧。",
    反馈记录: "还没有反馈或咨询记录。"
  };
  function openEdit() {
    const profile = profileQuery.data?.profile;
    // 回填当前值，用户改哪项存哪项，而不是每次都从空白填起
    setSchool(profile?.school ?? "");
    setCollege(profile?.college ?? "");
    setMajor(profile?.major ?? "");
    setYear(profile?.year ?? "");
    setPhone(profile?.phone ?? "");
    setIdentity((profile?.identity as typeof identity) ?? "");
    setResearchField(profile?.researchField ?? "");
    setShowEdit(true);
    setTab("个人信息");   // 编辑的是个人信息，就把用户带到个人信息标签
  }
  function switchTab(next: ProfileTab) {
    setTab(next);
    // 信息架构：编辑表单只属于「个人信息」标签。
    // 之前它独立于标签渲染，切到「浏览记录」它还杵在页面上，层级混乱。
    if (next !== "个人信息") setShowEdit(false);
    if (next !== "学术成果") setShowPublication(false);
    if (next !== "个人信息") setShowExpertApplication(false);
  }
  function saveProfile(event: FormEvent) { event.preventDefault(); updateProfile.mutate(); }
  function savePublication(event: FormEvent) { event.preventDefault(); if (publicationTitle.trim()) submitPublication.mutate(); }
  function openExpertApplication() {
    const profile = profileQuery.data?.profile;
    setExpertTitle(latestExpertApplication?.title ?? "");
    setExpertInstitution(latestExpertApplication?.institution ?? profile?.school ?? "");
    setExpertEmail(latestExpertApplication?.email ?? "");
    setExpertPhone(latestExpertApplication?.phone ?? profile?.phone ?? "");
    setExpertBio(latestExpertApplication?.bio ?? "");
    const initialResearchAreas = Array.isArray(latestExpertApplication?.researchAreas)
      ? latestExpertApplication.researchAreas.join("、")
      : profile?.researchField ?? "";
    setExpertResearchAreas(initialResearchAreas);
    const matchedSubject = subjects.find((item) => item === (latestExpertApplication?.subject ?? profile?.researchField));
    if (matchedSubject) setExpertSubject(matchedSubject);
    setShowExpertApplication(true);
  }
  function saveExpertApplication(event: FormEvent) {
    event.preventDefault();
    submitExpertApplication.mutate();
  }
  const latestExpertApplication = expertApplicationsQuery.data?.items[0];
  const canSubmitExpertApplication = expertApplicationsQuery.isSuccess
    && user?.role === "user"
    && (!latestExpertApplication || latestExpertApplication.status === "rejected");
  return <section className="profile-page"><div className="container">
    <div className="profile-card">{user?.role === "expert" ? <ExpertAvatar name={expertProfileQuery.data?.name ?? user?.name ?? "专家"} avatarUrl={expertProfileQuery.data?.avatarUrl ?? undefined} /> : <div className="big-avatar">{user?.name.slice(0,1)}</div>}<div><h2>{user?.name} <span>{user?.role === "admin" ? "管理员" : user?.role === "expert" ? "认证专家" : "学术用户"}</span></h2><p>{user?.role === "expert" ? `${expertProfileQuery.data?.title ?? "职称未填写"} · ${expertProfileQuery.data?.institution ?? "机构未填写"}` : `${profileQuery.data?.profile?.school ?? "未设置学校"} · ${profileQuery.data?.profile?.major ?? "未设置专业"}`}</p></div><div className="profile-card-actions"><Link className="outline-btn" to="/research">论文项目</Link><button className="outline-btn" onClick={() => (showEdit ? setShowEdit(false) : openEdit())}>{showEdit ? "收起编辑" : "编辑信息"}</button></div></div>
    {toastNode}
    {user?.role === "expert" ? <ExpertProfileEditor open={showEdit && tab === "个人信息"} value={expertProfileQuery.data} saving={updateExpertProfile.isPending} onClose={() => setShowEdit(false)} onSave={async (draft) => { await updateExpertProfile.mutateAsync(draft); }} onAvatarUploaded={async () => { await client.invalidateQueries({ queryKey: ["expert-my-profile"] }); showToast("头像已更新"); }} /> : <ProfileEditDialog open={showEdit && tab === "个人信息"} title="编辑个人资料" onClose={() => setShowEdit(false)} onSubmit={saveProfile} actions={<><button type="button" className="outline-btn" onClick={() => setShowEdit(false)}>取消</button><button className="btn primary" disabled={updateProfile.isPending}>{updateProfile.isPending ? "保存中…" : "保存资料"}</button></>}><div className="admin-form-preview admin-modal-form"><div className="form-grid">
      <label>学校<input value={school} onChange={(event) => setSchool(event.target.value)} placeholder="如：北京大学" /></label>
      <label>学院<input value={college} onChange={(event) => setCollege(event.target.value)} placeholder="如：信息管理系" /></label>
      <label>专业<input value={major} onChange={(event) => setMajor(event.target.value)} placeholder="如：图书馆学" /></label>
      <label>年级<input value={year} onChange={(event) => setYear(event.target.value)} placeholder="如：2024 级 / 博二" /></label>
      <label>身份<select value={identity} onChange={(event) => setIdentity(event.target.value as typeof identity)}><option value="">请选择</option><option value="student">学生</option><option value="teacher">教师</option><option value="researcher">科研人员</option><option value="other">其他</option></select></label>
      <label>手机号<input value={phone} onChange={(event) => setPhone(event.target.value.replace(/\D/g, "").slice(0, 11))} placeholder="11 位手机号" inputMode="numeric" /></label>
      <label>研究方向<input value={researchField} onChange={(event) => setResearchField(event.target.value)} placeholder="如：数字人文" /></label>
    </div></div></ProfileEditDialog>}
    <ResponsiveFormDialog open={showExpertApplication && user?.role === "user"} title={latestExpertApplication?.status === "rejected" ? "重新提交专家入驻申请" : "申请专家入驻"} description="请填写可由学校管理员核验的真实信息。待审核期间仍以普通用户身份登录查看进度。" onClose={() => setShowExpertApplication(false)} onSubmit={saveExpertApplication} formClassName="admin-form-preview admin-modal-form" size="wide" testId="expert-application-dialog" actions={<><button type="button" className="outline-btn" onClick={() => setShowExpertApplication(false)}>取消</button><button className="btn primary" disabled={submitExpertApplication.isPending}>{submitExpertApplication.isPending ? "提交中…" : "提交申请"}</button></>}>
      <div className="form-grid">
        <label>申请人<input value={user?.name ?? ""} disabled /></label>
        <label>职称<input required maxLength={120} value={expertTitle} onChange={(event) => setExpertTitle(event.target.value)} placeholder="如：副教授、研究员" /></label>
        <label>所在机构<input required maxLength={160} value={expertInstitution} onChange={(event) => setExpertInstitution(event.target.value)} placeholder="用于学校管理员核验" /></label>
        <label>所属学科<select value={expertSubject} onChange={(event) => setExpertSubject(event.target.value as (typeof subjects)[number])}>{subjects.map((subject) => <option key={subject}>{subject}</option>)}</select></label>
        <label>联系邮箱<input required type="email" maxLength={160} value={expertEmail} onChange={(event) => setExpertEmail(event.target.value)} placeholder="用于审核联系" /></label>
        <label>联系电话<input maxLength={40} value={expertPhone} onChange={(event) => setExpertPhone(event.target.value)} placeholder="选填" /></label>
        <label className="form-span-full">研究方向<input maxLength={1200} value={expertResearchAreas} onChange={(event) => setExpertResearchAreas(event.target.value)} placeholder="多个方向请用逗号分隔" /></label>
        <label className="form-span-full">学术简介<textarea maxLength={4000} rows={5} value={expertBio} onChange={(event) => setExpertBio(event.target.value)} placeholder="简要说明研究经历与代表方向（选填）" /></label>
      </div>
    </ResponsiveFormDialog>
    {canUseApi() && tab === "个人信息" ? <UserStatsSummary /> : null}
    {canUseApi() && tab === "个人信息" && user?.role === "user" ? <section className="profile-application-status" aria-label="专家入驻申请状态"><div className="panel-head"><div><h3>专家入驻申请</h3><span>{expertApplicationsQuery.data?.items.length ? `共 ${expertApplicationsQuery.data.items.length} 条记录` : "普通用户可提交一次申请，审核结果会保留在这里"}</span></div>{canSubmitExpertApplication ? <button className="outline-btn" onClick={openExpertApplication}>{latestExpertApplication?.status === "rejected" ? "补充材料重新申请" : "申请专家入驻"}</button> : null}</div>{expertApplicationsQuery.isPending ? <p className="empty-state">正在读取申请记录…</p> : expertApplicationsQuery.isError ? <p className="empty-state" role="alert">申请记录加载失败，请稍后重试。</p> : expertApplicationsQuery.data?.items.length ? <div className="profile-application-list">{expertApplicationsQuery.data.items.map((item) => <article key={item.id} className="profile-application-item"><div><strong>{item.name}</strong><span>{item.title} · {item.institution} · {item.subject}</span></div><div><b className={`profile-application-badge profile-application-badge--${item.status}`}>{expertApplicationStatusLabels[item.status] ?? item.status}</b><time dateTime={new Date(item.createdAt).toISOString()}>{new Date(item.createdAt).toLocaleString("zh-CN", { hour12: false })}</time></div>{item.adminNotes ? <p><b>{item.status === "rejected" ? "驳回原因" : "审核说明"}：</b>{item.adminNotes}</p> : <p className="profile-application-muted">管理员尚未填写审核说明。</p>}</article>)}</div> : <p className="empty-state">还没有专家入驻申请记录。完成邮箱验证后，可在这里提交申请。</p>}</section> : null}
    <div className="profile-tabs">{(Object.keys(fallbackData) as ProfileTab[]).map((item)=><button key={item} onClick={()=>switchTab(item)} className={item===tab?"active":""}>{item}</button>)}</div>
    <div className="profile-content"><div className="panel-head"><h3>{tab}</h3>{tab === "学术成果" ? <button className="outline-btn" onClick={() => setShowPublication(true)}>提交成果</button> : null}</div><ResponsiveFormDialog open={showPublication && tab === "学术成果"} title="登记论文成果" description="仅登记可由 DOI 与 HTTPS 官方落地页核验的论文；平台不代替出版方提供全文。" onClose={() => setShowPublication(false)} onSubmit={savePublication} formClassName="admin-form-preview publication-submit-form" size="wide" testId="publication-submit-dialog" actions={<><button type="button" className="outline-btn" onClick={() => setShowPublication(false)}>取消</button><button className="btn primary" disabled={submitPublication.isPending}>{submitPublication.isPending ? "提交中…" : "提交审核"}</button></>}><div className="admin-form-preview publication-submit-form"><div className="form-grid">
      <label>成果标题<input required maxLength={255} value={publicationTitle} onChange={(event) => setPublicationTitle(event.target.value)} /></label>
      <label>成果类型<select value={publicationType} onChange={(event) => setPublicationType(event.target.value)} disabled><option>论文</option></select></label>
      <label>学科领域<select value={publicationSubject} onChange={(event) => setPublicationSubject(event.target.value)}>{subjects.map((item) => <option key={item}>{item}</option>)}</select></label>
      <label>作者<input required maxLength={500} value={publicationAuthors} onChange={(event) => setPublicationAuthors(event.target.value)} /></label>
      <label>发表载体 / 来源<input required maxLength={255} value={publicationJournal} onChange={(event) => setPublicationJournal(event.target.value)} placeholder="期刊、会议论文集或机构仓储" /></label>
      <label>出版年份<input required type="number" min="1900" max="2200" value={publicationYear} onChange={(event) => setPublicationYear(event.target.value)} /></label>
      <label>DOI<input required maxLength={160} pattern="10\.\d{4,9}/\S+" value={publicationDoi} onChange={(event) => setPublicationDoi(event.target.value)} placeholder="10.xxxx/xxxxx" /></label>
      <label>官方落地页<input required type="url" maxLength={500} pattern="https://.*" value={publicationUrl} onChange={(event) => setPublicationUrl(event.target.value)} placeholder="https://…" /></label>
      <label className="form-span-full">成果摘要<textarea required minLength={20} maxLength={5000} rows={4} value={publicationDescription} onChange={(event) => setPublicationDescription(event.target.value)} /></label>
    </div></div></ResponsiveFormDialog>{tab === "反馈记录" && canUseApi() ? <>
      <SubmissionResults
        feedback={feedbackQuery.data?.items ?? []}
        reports={reportsQuery.data?.items ?? []}
        journalReviews={journalReviewsQuery.data?.items ?? []}
        loading={feedbackQuery.isLoading || reportsQuery.isLoading || journalReviewsQuery.isLoading}
        error={feedbackQuery.isError || reportsQuery.isError || journalReviewsQuery.isError}
      />
      <section className="consultation-profile-section" data-testid="profile-consultations"><div className="panel-head"><div><h3>专家咨询</h3><p>按咨询会话保留你的提问、主题、附件和专家回复。</p></div></div>{consultationsQuery.isLoading ? <p className="empty-state">正在读取咨询记录…</p> : null}{consultationsQuery.isError ? <div className="empty-state" role="alert">咨询记录加载失败，请重试。<button type="button" className="outline-btn" onClick={() => consultationsQuery.refetch()}>重试</button></div> : null}{consultationsQuery.isSuccess && consultationSessions.length === 0 ? <p className="empty-state">还没有专家咨询记录。</p> : null}<div className="consultation-profile-list">{consultationSessions.map((session) => <article className="consultation-thread" key={session.sessionId}><header className="consultation-thread-head"><div><span>咨询会话</span><h3>{session.topic ?? "专家咨询"}</h3></div><div className="consultation-thread-actions"><span className={`consult-badge ${session.status === "answered" ? "done" : "waiting"}`}>{session.status === "answered" ? "已回复" : "待回复"}</span><small>{formatConsultationTime(session.latestAt)}</small></div></header>{session.attachments.length ? <dl className="consultation-profile-meta"><div><dt>附件</dt><dd>{consultationAttachmentSummary(session.attachments)}</dd></div></dl> : null}<div className="consultation-message-list" role="list" aria-label={`${session.topic ?? "专家咨询"}的对话记录`}>{session.messages.map((message) => <div className={`consultation-message from-${message.role}`} key={message.id} role="listitem"><div><strong>{message.role === "expert" ? "专家回复" : message.role === "user" ? "我的提问" : "系统消息"}</strong><small>{formatConsultationTime(message.createdAt)}</small></div><p>{message.content}</p></div>)}</div></article>)}</div></section>
    </> : tab === "报名活动" ? <RegistrationList key={user?.id} userId={user?.id} /> : tab === "个人标注" && canUseApi() ? <PersonalAnnotations key={user?.id} userId={user?.id} /> : <div className="profile-fields">{rows.map(([label,value],index)=><label key={`${label}-${index}`}>{label}<span>{value}</span></label>)}{rows.length === 0 ? <p className="empty-state">{emptyHints[tab]}</p> : null}</div>}</div>
  </div></section>;
}
