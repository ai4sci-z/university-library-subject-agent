import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { AdminResponsiveGrid } from "@/components/admin/AdminResponsivePanels";
import { api, canUseApi } from "@/lib/api";

type ExpertProfileSummary = {
  verified: boolean;
  institution: string;
};

type ConsultationSummary = {
  sessionId: string;
  role: "user" | "assistant" | "expert";
};

type ConsultationSessionSummary = {
  sessionId: string;
  status: "awaiting_reply" | "answered";
};

export function ExpertDashboard() {
  const profile = useQuery({
    queryKey: ["expert-my-profile"],
    queryFn: () => api.experts.myProfile.query(),
    enabled: canUseApi(),
    retry: 1,
    refetchInterval: 30_000
  });
  const consultations = useQuery({
    queryKey: ["expert-assigned-consultations"],
    queryFn: () => api.consultations.listAssigned.query(),
    enabled: canUseApi(),
    retry: 1,
    refetchInterval: 30_000
  });
  const profileData = profile.data as ExpertProfileSummary | undefined;
  const consultationData = consultations.data as { items?: ConsultationSummary[]; sessions?: ConsultationSessionSummary[] } | undefined;
  const consultationItems = consultationData?.items ?? [];
  const legacyLatestRole = new Map<string, ConsultationSummary["role"]>();
  for (const item of consultationItems) if (!legacyLatestRole.has(item.sessionId)) legacyLatestRole.set(item.sessionId, item.role);
  const sessionCount = consultationData?.sessions?.length ?? legacyLatestRole.size;
  const unanswered = consultationData?.sessions
    ? consultationData.sessions.filter((session) => session.status === "awaiting_reply").length
    : [...legacyLatestRole.values()].filter((role) => role !== "expert").length;
  const failed = profile.isError || consultations.isError;
  return <section>
    <div className="admin-top"><div><span>EXPERT WORKSPACE</span><h1>专家工作台</h1><p>管理分配给你的学术咨询，并维护对外展示的专家主页。</p></div></div>
    {failed ? <div className="admin-empty" role="alert">工作台数据读取不完整，页面不会把连接故障显示成零咨询或待认证。<button type="button" className="outline-btn" onClick={() => Promise.all([profile.refetch(), consultations.refetch()])}>重新读取</button></div> : null}
    <div className="admin-kpis">
      <article><span>咨询会话</span><b>{consultations.isError ? "—" : sessionCount}</b><em>{consultations.isError ? "读取失败" : consultations.data ? "30 秒自动刷新" : "读取中"}</em></article>
      <article><span>待处理咨询</span><b>{consultations.isError ? "—" : unanswered}</b><em>{consultations.isError ? "读取失败" : "等待专家回复的会话"}</em></article>
      <article><span>专家认证</span><b>{profile.isError ? "—" : profileData?.verified ? "已认证" : profile.isLoading ? "读取中" : "待确认"}</b><em>{profile.isError ? "读取失败" : profileData?.institution ?? "尚未加载专家档案"}</em></article>
    </div>
    <section className="admin-chart expert-quick-links"><h3>快捷入口</h3><AdminResponsiveGrid variant="activity" className="activity-grid"><Link to="/expert/consultations"><span>咨询管理</span><b>回复用户问题</b></Link><Link to="/expert/profile"><span>主页维护</span><b>更新研究方向</b></Link><Link to="/profile"><span>个人中心</span><b>查看个人记录</b></Link><Link to="/experts"><span>专家前台</span><b>检查展示效果</b></Link></AdminResponsiveGrid></section>
  </section>;
}
