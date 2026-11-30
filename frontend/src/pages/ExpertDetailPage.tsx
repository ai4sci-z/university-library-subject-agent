import { FormEvent, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link,useParams } from "react-router";
import { ExpertAvatar } from "@/components/common/ExpertAvatar";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { useAuth } from "@/hooks/useAuth";
import { useRequireAuth } from "@/hooks/useRequireAuth";
import { useToast } from "@/hooks/useToast";
import { useBrowseRecord } from "@/hooks/useBrowseRecord";
import { api, canUseApi } from "@/lib/api";
import { mapDatabaseExpert } from "@/lib/apiMappers";
import { addUserAction } from "@/lib/userActions";
import { experts } from "@/mock/experts";

const consultationTopics = ["研究方向指导", "论文写作建议", "课题申报咨询", "实验设计讨论", "学术合作洽谈"] as const;

export function ExpertDetailPage() {
  const { id } = useParams();
  const { isAuthed } = useAuth();
  const requireAuth = useRequireAuth(isAuthed);
  const { showToast, toastNode } = useToast();
  const [showConsultation, setShowConsultation] = useState(false);
  const [topic, setTopic] = useState<(typeof consultationTopics)[number]>("研究方向指导");
  const [question, setQuestion] = useState("");
  const [attachments, setAttachments] = useState<File[]>([]);
  const databaseId = id?.match(/^db-expert-(\d+)$/)?.[1];
  const databaseQuery = useQuery({
    queryKey: ["expert-detail", databaseId],
    queryFn: () => api.experts.byId.query({ id: Number(databaseId) }),
    enabled: canUseApi() && Boolean(databaseId),
    retry: 1
  });
  const item = databaseQuery.data ? mapDatabaseExpert(databaseQuery.data) : experts.find((expert) => expert.id === id);
  useBrowseRecord("专家学者", id, item?.name, item?.subject);
  const consultMutation = useMutation({
    mutationFn: () => api.experts.consult.mutate({
      id: Number(databaseId),
      topic,
      question,
      attachments: attachments.map((file) => ({ name: file.name, size: file.size, type: file.type || undefined }))
    }),
    onSuccess: () => {
      addUserAction({ kind: "专家咨询", title: item!.name, module: "专家学者", status: "待专家回复" });
      setQuestion("");
      setAttachments([]);
      setShowConsultation(false);
      showToast("咨询已发送给专家，回复会出现在个人中心「反馈记录」");
    },
    onError: () => showToast("咨询提交失败，请确认完整开发环境正在运行。")
  });
  if (databaseId && databaseQuery.isPending) return <div className="container page-content empty-state">正在读取专家详情…</div>;
  if (!item) return <div className="container page-content empty-state">专家不存在</div>;
  const expert = item;
  const bound = expert.residencyStatus === "bound";
  const residencyLabel = bound ? "已与平台专家账号绑定" : expert.residencyStatus === "claimed_pending_review"
    ? "专家账号已关联，资料仍待管理员核验"
    : "暂未入驻；本档案来自公开资料，不代表本人维护";
  const consultationAvailable = expert.consultationAvailable === true;
  const bio = expert.bio;

  function record(kind: "关注专家" | "专家咨询") {
    if (!requireAuth({ returnTo: `/experts/${id ?? ""}` })) return;
    if (kind === "专家咨询") {
      if (!consultationAvailable) {
        showToast("该专家尚未完成认证或暂未开放咨询");
        return;
      }
      setShowConsultation(true);
      return;
    }
    addUserAction({ kind, title: expert.name, module: "专家学者", status: "已关注" });
    showToast("已关注专家，进入个人中心记录");
  }

  function submitConsultation(event: FormEvent) {
    event.preventDefault();
    if (!requireAuth({ returnTo: `/experts/${id ?? ""}` })) return;
    if (!question.trim() || !consultationAvailable) return;
    if (databaseId) {
      consultMutation.mutate();
      return;
    }
    addUserAction({ kind: "专家咨询", title: expert.name, module: "专家学者", status: "离线演示" });
    setShowConsultation(false);
    showToast("咨询内容已加入离线演示记录；完整环境会发送到专家工作台。");
  }

  return <><section className="simple-hero"><div className="container"><span>EXPERT DETAIL</span><h1>{expert.name}</h1><p>{expert.title} · {expert.institution}</p></div></section><section className="container page-content"><Link className="detail-link" to={`/experts?subject=${expert.subject}`}>← 返回筛选结果</Link>{toastNode}<article className="expert-card" style={{marginTop:20}}><div className="expert-top"><ExpertAvatar name={expert.name} avatarUrl={expert.avatarUrl} /><div><h3>{expert.name} {bound ? <span aria-label="已入驻专家">◆</span> : null}</h3><p>{expert.title}</p><small>{expert.institution}</small><small>{bound ? "已入驻平台" : expert.residencyStatus === "claimed_pending_review" ? "专家账号已关联 · 资料待核验" : "公开资料档案 · 暂未入驻"}</small></div><strong className="expert-influence"><span>{expert.influence}</span><small>影响力</small></strong></div><p className="research">研究方向：{expert.researchAreas.length ? expert.researchAreas.join("、") : "未提供"}</p><div className="detail-section"><b>学术简介</b><p>{bio ?? "未提供学术简介。"}</p></div><div className="detail-section"><b>公开档案与来源</b><dl><dt>入驻状态</dt><dd>{residencyLabel}</dd><dt>资料来源</dt><dd>{expert.profileSourceName ?? "尚未标注"}</dd><dt>最后核验</dt><dd>{expert.metadataVerifiedAt ? new Date(expert.metadataVerifiedAt).toLocaleDateString("zh-CN") : "尚未核验"}</dd><dt>使用说明</dt><dd>{expert.rightsNote ?? "仅展示公开学术档案元数据；以机构官方网站为准。"}</dd></dl><div className="expert-actions">{expert.institutionHomepageUrl ? <a className="outline-btn" href={expert.institutionHomepageUrl} target="_blank" rel="noopener noreferrer">所在机构官网</a> : null}{expert.academicHomepageUrl ? <a className="outline-btn" href={expert.academicHomepageUrl} target="_blank" rel="noopener noreferrer">个人学术主页</a> : null}{expert.profileSourceUrl ? <a className="outline-btn" href={expert.profileSourceUrl} target="_blank" rel="noopener noreferrer">查看档案来源</a> : null}</div></div><div className="expert-stats"><span>论文 {typeof expert.papers === "number" ? expert.papers : "未提供"}</span><span>项目 {typeof expert.projects === "number" ? expert.projects : "未提供"}</span><span>咨询 {typeof expert.consultations === "number" ? expert.consultations : "未提供"}</span></div><div className="expert-actions">{canUseApi() ? null : <button className="outline-btn" onClick={()=>record("关注专家")}>{isAuthed?"关注专家":"登录后关注"}</button>}<button className="btn primary" disabled={consultMutation.isPending || !consultationAvailable} onClick={()=>record("专家咨询")}>{consultationAvailable ? isAuthed ? "发起咨询" : "登录后咨询" : "暂未开放咨询"}</button></div></article><ResponsiveFormDialog open={showConsultation} title="发起专家咨询" description="选择咨询主题并描述具体问题。注意：当前仅记录所选文件的名称等信息供专家参考，文件内容本身不会上传；文件上传功能将在接入学校存储服务后开通。" onClose={() => setShowConsultation(false)} onSubmit={submitConsultation} testId="expert-consultation-dialog" actions={<><button type="button" className="outline-btn" onClick={() => setShowConsultation(false)}>取消</button><button type="submit" className="btn primary" disabled={consultMutation.isPending}>{consultMutation.isPending ? "正在提交…" : "提交咨询"}</button></>}><div className="consultation-topics">{consultationTopics.map((item) => <button key={item} type="button" className={topic === item ? "active" : ""} onClick={() => setTopic(item)}>{item}</button>)}</div><label>咨询内容<textarea required rows={6} value={question} onChange={(event) => setQuestion(event.target.value)} placeholder={`请描述需要${topic}的研究背景、当前进展和具体问题`} /></label><label>相关文件（最多5个）<input type="file" multiple onChange={(event) => setAttachments(Array.from(event.target.files ?? []).slice(0, 5))} /></label>{attachments.length ? <p className="attachment-list">已选择：{attachments.map((file) => file.name).join("、")}</p> : null}</ResponsiveFormDialog></section></>;
}
