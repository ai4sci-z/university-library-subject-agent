import { FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { useAuth } from "@/hooks/useAuth";
import { useRequireAuth } from "@/hooks/useRequireAuth";
import { useToast } from "@/hooks/useToast";
import { useBrowseRecord } from "@/hooks/useBrowseRecord";
import { api, canUseApi } from "@/lib/api";
import { addUserAction } from "@/lib/userActions";
import { resources } from "@/mock/resources";
import { resourceTypes } from "@/lib/constants";

export function ResourceDetailPage() {
  const { id } = useParams();
  const { isAuthed } = useAuth();
  const requireAuth = useRequireAuth(isAuthed);
  const queryClient = useQueryClient();
  const { showToast, toastNode } = useToast();
  const [showReport, setShowReport] = useState(false);
  const [reportReason, setReportReason] = useState("资源链接失效");
  const [reportDescription, setReportDescription] = useState("");
  const [annotationDraft, setAnnotationDraft] = useState("");
  const databaseId = id?.startsWith("db-resource-") ? Number(id.slice("db-resource-".length)) : null;
  const databaseQuery = useQuery({
    queryKey: ["resource", databaseId],
    queryFn: () => api.resources.byId.query({ id: databaseId! }),
    enabled: canUseApi() && Number.isInteger(databaseId) && Number(databaseId) > 0,
    retry: 1
  });
  const favoritesQuery = useQuery({
    queryKey: ["my-favorites"],
    queryFn: () => api.favorites.listMine.query(),
    enabled: canUseApi() && isAuthed,
    retry: 1
  });
  const isFavorite = Boolean(databaseId && favoritesQuery.data?.items.some((favorite) => favorite.resourceId === databaseId));
  const annotationsQuery = useQuery({
    queryKey: ["resource-annotations", databaseId],
    queryFn: () => api.annotations.listMine.query({ resourceId: databaseId! }),
    enabled: canUseApi() && isAuthed && Boolean(databaseId),
    retry: 1
  });
  const annotationMutation = useMutation({
    mutationFn: () => api.annotations.create.mutate({ resourceId: databaseId!, content: annotationDraft }),
    onSuccess: async () => {
      setAnnotationDraft("");
      await queryClient.invalidateQueries({ queryKey: ["resource-annotations", databaseId] });
      showToast("标注已保存");
    },
    onError: () => showToast("标注保存失败，请稍后重试")
  });
  const favoriteMutation = useMutation({
    mutationFn: () => isFavorite
      ? api.favorites.remove.mutate({ id: databaseId! })
      : api.favorites.add.mutate({ id: databaseId! }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["my-favorites"] });
      showToast(isFavorite ? "已取消收藏" : "收藏成功，可在个人中心查看");
    },
    onError: () => {
      addUserAction({ kind: "收藏资源", title: "当前资源", module: "学科资源", status: "离线收藏" });
      showToast("网络异常，本次收藏未能保存，请稍后重试");
    }
  });
  const reportMutation = useMutation({
    mutationFn: () => api.reports.submit.mutate({ resourceId: databaseId!, reason: reportReason, description: reportDescription || undefined }),
    onSuccess: () => {
      setShowReport(false);
      setReportDescription("");
      showToast("举报已提交，管理员会尽快核实处理");
    },
    onError: () => showToast("举报提交失败，请稍后重试")
  });
  const item = resources.find((resource) => resource.id === id);
  const databaseResource = databaseQuery.data;
  useBrowseRecord("学科资源", id, item?.title ?? databaseResource?.title, item?.subject ?? databaseResource?.subject);
  if (!item && !databaseResource && databaseQuery.isLoading) return <div className="container page-content empty-state">正在读取资源…</div>;
  if (!item && !databaseResource) return <div className="container page-content empty-state">资源不存在</div>;
  const resource = item ?? {
    id: `db-resource-${databaseResource!.id}`,
    title: databaseResource!.title,
    author: databaseResource!.author ?? databaseResource!.sourceName ?? "高校图书馆学科服务团队",
    subject: databaseResource!.subject,
    type: databaseResource!.resourceType === "news" ? "frontier" : databaseResource!.resourceType,
    description: databaseResource!.description ?? "暂无摘要",
    year: databaseResource!.publicationYear ?? new Date(databaseResource!.createdAt).getFullYear(),
    citations: databaseResource!.citations,
    tags: Array.isArray(databaseResource!.tags) ? databaseResource!.tags.filter((tag): tag is string => typeof tag === "string") : []
  };
  const typeLabel = resourceTypes.find((type) => type.value === resource.type)?.label ?? resource.type;
  const officialUrl = databaseResource?.url && (() => {
    try { return new URL(databaseResource.url).protocol === "https:" ? databaseResource.url : null; } catch { return null; }
  })();
  const doi = databaseResource?.doi?.trim() || null;
  const sourceName = databaseResource?.sourceName?.trim() || null;
  const isBookResource = databaseResource?.resourceType === "textbook" || databaseResource?.resourceType === "reference";
  const isbn = databaseResource?.isbn?.trim() || null;
  const publisher = databaseResource?.publisher?.trim() || null;
  const edition = databaseResource?.edition?.trim() || null;
  const educationalLevel = databaseResource?.educationalLevel?.trim() || null;
  const tableOfContents = databaseResource?.tableOfContents?.trim() || null;
  const catalogUrl = databaseResource?.catalogUrl && (() => {
    try { return new URL(databaseResource.catalogUrl).protocol === "https:" ? databaseResource.catalogUrl : null; } catch { return null; }
  })();
  const isVideoResource = databaseResource?.resourceType === "video";
  const courseDurationMinutes = databaseResource?.courseDurationMinutes ?? null;
  const courseLanguage = databaseResource?.courseLanguage?.trim() || null;
  const courseLevel = databaseResource?.courseLevel?.trim() || null;
  const courseSyllabus = databaseResource?.courseSyllabus?.trim() || null;
  const courseAccessMode = databaseResource?.courseAccessMode === "institution_external" ? "学校授权平台" : "官方课程平台";
  const verifiedAt = databaseResource?.verifiedAt ? new Date(databaseResource.verifiedAt) : null;
  const rightsText = databaseResource?.rightsStatus === "open_access"
    ? "经核验为开放获取资源，可通过下方官方入口访问。"
    : databaseResource?.rightsStatus === "official_link_only"
      ? "仅提供经过核验的官方页面、永久标识符或馆藏目录跳转，全文获取范围与使用条件以出版方说明为准。"
      : "权利与开放获取状态尚未核验，本平台仅展示书目信息。";

  function collect() {
    if (!requireAuth({ returnTo: `/resources/${id ?? ""}` })) return;
    if (databaseId && canUseApi()) {
      favoriteMutation.mutate();
      return;
    }
    if (canUseApi()) {
      showToast("该条目为示例内容，暂不支持收藏");
      return;
    }
    addUserAction({ kind: "收藏资源", title: resource.title, module: "学科资源", status: "已收藏" });
    showToast("已加入个人中心 · 收藏资源");
  }

  function submitReport(event: FormEvent) {
    event.preventDefault();
    if (!requireAuth({ returnTo: `/resources/${id ?? ""}` })) return;
    if (!databaseId) {
      showToast("该条目为示例内容，暂不支持举报");
      return;
    }
    reportMutation.mutate();
  }

  function submitAnnotation(event: FormEvent) {
    event.preventDefault();
    if (!requireAuth({ returnTo: `/resources/${id ?? ""}` })) return;
    if (!databaseId || !annotationDraft.trim()) return;
    annotationMutation.mutate();
  }

  return <><section className="page-banner"><div className="container"><span>RESOURCE DETAIL</span><h1>{resource.title}</h1><p>{resource.author} · {resource.subject}</p></div></section><section className="container page-content"><Link className="detail-link" to={`/resources?subject=${resource.subject}&type=${resource.type}`}>← 返回筛选结果</Link>{toastNode}<div className="detail-section"><b>资源摘要</b><p>{resource.description}</p></div><div className="detail-section"><b>资源信息</b><div className="resource-provenance-grid"><dl><dt>资源类型</dt><dd>{typeLabel}</dd></dl><dl><dt>出版年份</dt><dd>{resource.year}</dd></dl><dl><dt>来源 / 发表载体</dt><dd>{sourceName ?? "未提供"}</dd></dl>{isBookResource ? <><dl><dt>ISBN</dt><dd>{isbn ?? "未提供"}</dd></dl><dl><dt>出版社</dt><dd>{publisher ?? "未提供"}</dd></dl><dl><dt>版次</dt><dd>{edition ?? "未提供"}</dd></dl><dl><dt>适用层次</dt><dd>{educationalLevel ?? "未提供"}</dd></dl></> : isVideoResource ? <><dl><dt>主讲人</dt><dd>{resource.author}</dd></dl><dl><dt>总时长</dt><dd>{courseDurationMinutes ? `${courseDurationMinutes} 分钟` : "未提供"}</dd></dl><dl><dt>授课语言</dt><dd>{courseLanguage ?? "未提供"}</dd></dl><dl><dt>课程难度</dt><dd>{courseLevel ?? "未提供"}</dd></dl><dl><dt>访问方式</dt><dd>{courseAccessMode}</dd></dl></> : <dl><dt>DOI</dt><dd>{doi ?? "未提供"}</dd></dl>}<dl><dt>来源核验</dt><dd>{verifiedAt && !Number.isNaN(verifiedAt.getTime()) ? `已核验 · ${verifiedAt.toLocaleDateString("zh-CN")}` : "尚未核验"}</dd></dl><dl><dt>关键词</dt><dd>{resource.tags.join("、") || "暂无"}</dd></dl></div></div>{isBookResource && tableOfContents ? <div className="detail-section resource-contents"><b>目录</b><div>{tableOfContents}</div></div> : null}{isVideoResource && courseSyllabus ? <div className="detail-section resource-contents"><b>课程大纲</b><div>{courseSyllabus}</div></div> : null}<div className="detail-section resource-rights-section"><b>访问与权利说明</b><p>{rightsText}</p>{isVideoResource ? <p>本平台不复制或转存第三方课程视频；播放、登录与学习记录由对应课程平台负责。</p> : null}{officialUrl || doi || catalogUrl ? <div className="resource-access-actions">{officialUrl ? <a className="btn primary" href={officialUrl} target="_blank" rel="noreferrer">{isVideoResource ? `前往${courseAccessMode}` : "访问官方资源页"}</a> : null}{catalogUrl ? <a className="outline-btn" href={catalogUrl} target="_blank" rel="noreferrer">查看馆藏目录</a> : null}{doi ? <a className="outline-btn" href={`https://doi.org/${doi}`} target="_blank" rel="noreferrer">通过 DOI 查看</a> : null}</div> : <p className="resource-unavailable">暂无经过核验的站外访问入口。</p>}</div><div className="detail-actions"><button className="btn primary" disabled={favoriteMutation.isPending} onClick={collect}>{isAuthed ? isFavorite ? "取消收藏" : "收藏资源" : "登录后收藏"}</button><button className="report-link" type="button" onClick={() => { if (requireAuth({ returnTo: `/resources/${id ?? ""}` })) setShowReport(true); }}>发现问题？纠错或举报</button></div><ResponsiveFormDialog
      open={showReport}
      title="资源纠错与举报"
      onClose={() => setShowReport(false)}
      onSubmit={submitReport}
      size="compact"
      testId="resource-report-dialog"
      actions={<><button type="button" className="outline-btn" onClick={() => setShowReport(false)}>取消</button><button className="btn primary" disabled={reportMutation.isPending}>{reportMutation.isPending ? "正在提交…" : "提交"}</button></>}
    >
      <label className="report-field">问题类型<select value={reportReason} onChange={(event) => setReportReason(event.target.value)}><option>资源链接失效</option><option>内容信息错误</option><option>资源重复</option><option>版权或合规问题</option></select></label>
      <label className="report-field">具体说明（选填）<textarea rows={3} value={reportDescription} onChange={(event) => setReportDescription(event.target.value)} placeholder="请简单描述问题" /></label>
    </ResponsiveFormDialog>{databaseId ? <div className="detail-section resource-annotation-section"><b>我的标注</b>{isAuthed ? <><form className="report-field" onSubmit={submitAnnotation}><textarea rows={3} value={annotationDraft} onChange={(event) => setAnnotationDraft(event.target.value)} placeholder="记录你的阅读要点" maxLength={4000} /><button className="outline-btn" type="submit" disabled={annotationMutation.isPending || !annotationDraft.trim()}>{annotationMutation.isPending ? "保存中…" : "保存标注"}</button></form><ul>{annotationsQuery.data?.items.map((annotation) => <li key={annotation.id}>{annotation.content}</li>)}</ul></> : <p>登录后可以记录个人阅读标注。</p>}</div> : null}</section></>;
}
