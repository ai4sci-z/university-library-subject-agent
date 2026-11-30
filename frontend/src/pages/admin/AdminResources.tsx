import { FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/components/common/Toast";
import { resourceTypes, subjects } from "@/lib/constants";
import { AdminPagination } from "@/components/common/AdminPagination";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";

const statusLabels: Record<string, string> = {
  draft: "草稿",
  pending: "待审核",
  published: "已发布",
  rejected: "已驳回",
  archived: "已归档"
};

// 筛选按钮文案 → 服务端 status 参数的映射；「全部」不传参即不过滤
const statusFilterMap = {
  全部: undefined,
  待审核: "pending",
  草稿: "draft",
  已发布: "published",
  已驳回: "rejected",
  已归档: "archived"
} as const;

export function AdminResources() {
  const { toast, toastNode } = useToast();
  const queryClient = useQueryClient();
  // 真分页：之前写死 pageSize:100 且无分页控件，库里 1314 位专家只能看到 100 位，
  // 管理员会以为平台只有这么多数据。共 N 条一律用服务端 total。
  const PAGE_SIZE = 30;
  const [page, setPage] = useState(1);

  const [keyword, setKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState<keyof typeof statusFilterMap>("全部");
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [title, setTitle] = useState("");
  const [subject, setSubject] = useState<(typeof subjects)[number]>("交叉学科");
  const [resourceType, setResourceType] = useState<(typeof resourceTypes)[number]["value"]>("paper");
  const [author, setAuthor] = useState("");
  const [description, setDescription] = useState("");
  const [url, setUrl] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [publicationYear, setPublicationYear] = useState("");
  const [isbn, setIsbn] = useState("");
  const [publisher, setPublisher] = useState("");
  const [edition, setEdition] = useState("");
  const [educationalLevel, setEducationalLevel] = useState("");
  const [tableOfContents, setTableOfContents] = useState("");
  const [catalogUrl, setCatalogUrl] = useState("");
  const [courseDurationMinutes, setCourseDurationMinutes] = useState("");
  const [courseLanguage, setCourseLanguage] = useState("");
  const [courseLevel, setCourseLevel] = useState("");
  const [courseSyllabus, setCourseSyllabus] = useState("");
  const [courseAccessMode, setCourseAccessMode] = useState<"official_external" | "institution_external">("official_external");
  const [rightsStatus, setRightsStatus] = useState<"unknown" | "official_link_only" | "open_access">("unknown");
  const [tagsText, setTagsText] = useState("");
  const [isFeatured, setIsFeatured] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{ id: number; title: string } | null>(null);

  // 搜索与状态筛选交给服务端：前端只对当前页过滤会漏掉其他页的匹配结果
  const status = statusFilterMap[statusFilter];
  const listQuery = useQuery({
    queryKey: ["admin-resources", page, keyword, status],
    queryFn: () => api.resources.adminList.query({ page, pageSize: PAGE_SIZE, keyword: keyword || undefined, status }),
    refetchInterval: 30_000,   // 管理端数据 30 秒自动对齐数据库，操作后另有 invalidate 即时刷新
    enabled: canUseApi(),
    retry: 1
  });

  const rows = listQuery.data?.items ?? [];

  // 任何写操作后统一失效相关缓存：前缀 key 覆盖所有分页/筛选组合，另刷新仪表盘统计与前台列表
  async function invalidateAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["admin-resources"] }),
      queryClient.invalidateQueries({ queryKey: ["admin-summary"] }),
      queryClient.invalidateQueries({ queryKey: ["admin-overview"] }),
      queryClient.invalidateQueries({ queryKey: ["resources"] })
    ]);
  }

  function resetForm() {
    setTitle("");
    setAuthor("");
    setDescription("");
    setUrl("");
    setSourceName("");
    setPublicationYear("");
    setIsbn("");
    setPublisher("");
    setEdition("");
    setEducationalLevel("");
    setTableOfContents("");
    setCatalogUrl("");
    setCourseDurationMinutes("");
    setCourseLanguage("");
    setCourseLevel("");
    setCourseSyllabus("");
    setCourseAccessMode("official_external");
    setRightsStatus("unknown");
    setTagsText("");
    setIsFeatured(false);
    setEditingId(null);
  }

  const createMutation = useMutation({
    mutationFn: () => {
      // 标签以逗号分隔录入，这里转数组；中英文逗号都认，避免录入习惯差异造成脏数据
      const tags = tagsText.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
      const payload = {
        title,
        subject,
        resourceType,
        author: author.trim() || undefined,
        description: description.trim() || undefined,
        url: url.trim() || undefined,
        sourceName: sourceName.trim() || undefined,
        publicationYear: publicationYear ? Number(publicationYear) : undefined,
        isbn: resourceType === "textbook" || resourceType === "reference" ? isbn.trim() || undefined : undefined,
        publisher: resourceType === "textbook" || resourceType === "reference" ? publisher.trim() || undefined : undefined,
        edition: resourceType === "textbook" || resourceType === "reference" ? edition.trim() || undefined : undefined,
        educationalLevel: resourceType === "textbook" ? educationalLevel.trim() || undefined : undefined,
        tableOfContents: resourceType === "textbook" || resourceType === "reference" ? tableOfContents.trim() || undefined : undefined,
        catalogUrl: resourceType === "textbook" || resourceType === "reference" ? catalogUrl.trim() || undefined : undefined,
        courseDurationMinutes: resourceType === "video" && courseDurationMinutes ? Number(courseDurationMinutes) : undefined,
        courseLanguage: resourceType === "video" ? courseLanguage.trim() || undefined : undefined,
        courseLevel: resourceType === "video" ? courseLevel.trim() || undefined : undefined,
        courseSyllabus: resourceType === "video" ? courseSyllabus.trim() || undefined : undefined,
        courseAccessMode: resourceType === "video" ? courseAccessMode : undefined,
        rightsStatus,
        tags: tags.length ? tags : undefined,
        isFeatured
      };
      return editingId
        ? api.resources.update.mutate({ id: editingId, ...payload })
        : api.resources.create.mutate(payload);
    },
    onSuccess: async () => {
      await invalidateAll();
      toast(editingId ? "资源修改已保存；已发布条目会同步更新。" : "资源已提交审核，通过后才会在前台展示。");
      resetForm();
      setShowForm(false);
    },
    onError: () => toast("服务暂不可用，请稍后重试。")
  });

  const removeMutation = useMutation({
    mutationFn: (id: number) => api.resources.remove.mutate({ id }),
    onSuccess: async () => {
      // 末页只剩一条时删除后回退一页，否则会停在空页
      if (rows.length === 1 && page > 1) setPage(page - 1);
      await invalidateAll();
      toast("资源已从数据库删除。");
    },
    onError: () => toast("删除失败，请确认完整开发环境正在运行。")
  });

  const reviewMutation = useMutation({
    mutationFn: ({ id, action, expectedStatus }: { id: number; action: "approve" | "reject"; expectedStatus: "draft" | "pending" | "published" | "rejected" | "archived" }) =>
      action === "approve" ? api.resources.approve.mutate({ id, expectedStatus }) : api.resources.reject.mutate({ id, expectedStatus }),
    onSuccess: async (_data, variables) => {
      await invalidateAll();
      toast(variables.action === "approve" ? "资源已通过审核，前台已可见。" : "资源已驳回，不会在前台展示。");
    },
    onError: (error) => {
      void listQuery.refetch();
      toast(error instanceof Error && error.message.includes("状态已变化") ? "该资源已被其他管理员处理，请刷新后确认最新状态。" : "审核操作失败，请稍后重试。");
    }
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim()) return;
    createMutation.mutate();
  }

  return (
    <section>
      <div className="admin-top">
        <div><span>ADMIN MODULE</span><h1>资源管理</h1><p>管理论文、教材、著作、课程、新闻及前沿资源。</p></div>
        <button onClick={() => { resetForm(); setShowForm(true); }} className="btn primary">+ 新增资源</button>
      </div>
      {toastNode}
      <ResponsiveFormDialog open={showForm} title={editingId ? "编辑资源" : "新增资源"} onClose={() => setShowForm(false)} onSubmit={submit} size="wide" actions={<><button type="button" className="btn ghost" onClick={() => setShowForm(false)}>取消</button><button className="btn primary" disabled={createMutation.isPending}>{createMutation.isPending ? "正在保存…" : editingId ? "保存修改" : "保存并提交审核"}</button></>}>
            <div className="admin-form-preview">
              <div className="form-grid">
                <label>资源标题<input required value={title} onChange={(event) => setTitle(event.target.value)} placeholder="输入资源标题" /></label>
                <label>学科分类<select value={subject} onChange={(event) => setSubject(event.target.value as (typeof subjects)[number])}>{subjects.map((item) => <option key={item}>{item}</option>)}</select></label>
                <label>资源类型<select value={resourceType} onChange={(event) => setResourceType(event.target.value as (typeof resourceTypes)[number]["value"])}>{resourceTypes.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
                <label>{resourceType === "video" ? "主讲人" : "作者"}<input value={author} onChange={(event) => setAuthor(event.target.value)} placeholder={resourceType === "video" ? "课程主讲教师或团队" : "作者或出品团队，可留空"} /></label>
                <label>{resourceType === "frontier" ? "权威来源机构" : "来源机构"}<input required={resourceType === "frontier"} value={sourceName} onChange={(event) => setSourceName(event.target.value)} placeholder={resourceType === "frontier" ? "高校、国家级研究机构或权威行业组织" : "出版社、机构或官方平台"} /></label>
                <label>出版 / 发布年份<input type="number" min={1000} max={2100} value={publicationYear} onChange={(event) => setPublicationYear(event.target.value)} placeholder="如：2026" /></label>
                <label className="form-span-full">{resourceType === "frontier" ? "专题导读" : "内容简介"}<textarea required={resourceType === "frontier"} value={description} onChange={(event) => setDescription(event.target.value)} placeholder={resourceType === "frontier" ? "说明主题背景、关键问题、适用读者及为何值得持续关注" : "说明资源内容、适用范围和价值"} /></label>
                <label>{resourceType === "frontier" ? "官方来源入口" : "官方资源入口"}<input required={resourceType === "frontier"} type="url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder={resourceType === "frontier" ? "https:// 权威机构专题页或原始发布页" : "https:// 官方页面或合法全文入口"} /></label>
                <label>访问与权利状态<select value={rightsStatus} onChange={(event) => setRightsStatus(event.target.value as typeof rightsStatus)}><option value="unknown">尚未核验（只展示书目）</option><option value="official_link_only">仅官方链接</option><option value="open_access">开放获取</option></select></label>
                <label>标签<input value={tagsText} onChange={(event) => setTagsText(event.target.value)} placeholder="多个标签用逗号分隔，如：人工智能,综述" /></label>
                {resourceType === "textbook" ? <>
                  <label>ISBN<input required value={isbn} onChange={(event) => setIsbn(event.target.value)} placeholder="如：978-7-0000-0000-0" /></label>
                  <label>出版社<input required value={publisher} onChange={(event) => setPublisher(event.target.value)} placeholder="教材出版社" /></label>
                  <label>版次<input required value={edition} onChange={(event) => setEdition(event.target.value)} placeholder="如：第3版" /></label>
                  <label>适用层次<input required value={educationalLevel} onChange={(event) => setEducationalLevel(event.target.value)} placeholder="如：本科高年级 / 研究生" /></label>
                  <label className="form-span-full">馆藏目录入口<input type="url" value={catalogUrl} onChange={(event) => setCatalogUrl(event.target.value)} placeholder="https:// 本馆 OPAC 或联合目录入口；与官方资源入口至少填写一项" /></label>
                  <label className="form-span-full">教材目录<textarea value={tableOfContents} onChange={(event) => setTableOfContents(event.target.value)} placeholder="按行填写章、节或单元；详情页会保留层级与换行" /></label>
                </> : null}
                {resourceType === "reference" ? <>
                  <label>ISBN<input required value={isbn} onChange={(event) => setIsbn(event.target.value)} placeholder="如：978-7-0000-0000-0" /></label>
                  <label>出版社<input required value={publisher} onChange={(event) => setPublisher(event.target.value)} placeholder="学术著作出版社" /></label>
                  <label>版次（选填）<input value={edition} onChange={(event) => setEdition(event.target.value)} placeholder="如：修订版" /></label>
                  <label className="form-span-full">馆藏目录入口<input type="url" value={catalogUrl} onChange={(event) => setCatalogUrl(event.target.value)} placeholder="https:// 本馆 OPAC、联合目录或出版社书目页" /></label>
                  <label className="form-span-full">著作目录<textarea required value={tableOfContents} onChange={(event) => setTableOfContents(event.target.value)} placeholder="按行填写篇、章、节；详情页会保留换行" /></label>
                </> : null}
                {resourceType === "video" ? <>
                  <label>课程总时长（分钟）<input type="number" min={1} max={60000} required value={courseDurationMinutes} onChange={(event) => setCourseDurationMinutes(event.target.value)} /></label>
                  <label>授课语言<input required value={courseLanguage} onChange={(event) => setCourseLanguage(event.target.value)} placeholder="如：中文 / 中英双语" /></label>
                  <label>课程难度<input required value={courseLevel} onChange={(event) => setCourseLevel(event.target.value)} placeholder="如：入门 / 进阶 / 研究生" /></label>
                  <label>访问方式<select value={courseAccessMode} onChange={(event) => setCourseAccessMode(event.target.value as typeof courseAccessMode)}><option value="official_external">官方课程平台</option><option value="institution_external">学校授权平台</option></select></label>
                  <label className="form-span-full">课程大纲<textarea required value={courseSyllabus} onChange={(event) => setCourseSyllabus(event.target.value)} placeholder="按行填写模块、章节或学习单元" /></label>
                </> : null}
                <label className="form-check"><input type="checkbox" checked={isFeatured} onChange={(event) => setIsFeatured(event.target.checked)} />设为精选推荐</label>
              </div>
            </div>
      </ResponsiveFormDialog>
      <div className="admin-filter">
        <div>{(Object.keys(statusFilterMap) as Array<keyof typeof statusFilterMap>).map((item) => <button key={item} className={statusFilter === item ? "active" : ""} onClick={() => { setStatusFilter(item); setPage(1); }}>{item}</button>)}</div>
        <input value={keyword} onChange={(event) => { setKeyword(event.target.value); setPage(1); }} placeholder="搜索资源名称或关键词" />
      </div>
      <section className="admin-table" aria-busy={listQuery.isPending || listQuery.isFetching}>
        <div className="panel-head"><h3>资源管理列表</h3><span>共 {listQuery.data?.total ?? 0} 条</span></div>
        {listQuery.isPending ? <div className="empty-state" role="status">读取中…</div> : null}
        {listQuery.isError ? <div className="empty-state" role="alert">加载失败，请重试。<button className="btn" onClick={() => listQuery.refetch()}>重试</button></div> : null}
        {!listQuery.isPending && !listQuery.isError && rows.length > 0 ? <table>
          <thead><tr><th>资源名称</th><th>学科</th><th>类型</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>{row.title}</td>
                <td>{row.subject}</td>
                <td>{resourceTypes.find((item) => item.value === row.resourceType)?.label ?? row.resourceType}</td>
                <td>{statusLabels[row.status] ?? row.status}</td>
                <td className="admin-ops">
                  {row.status !== "archived" && row.status !== "published" && row.status !== "rejected" ? (
                    <>
                      <button disabled={reviewMutation.isPending} onClick={() => reviewMutation.mutate({ id: Number(row.id), action: "approve", expectedStatus: row.status })}>通过</button>
                      {"　"}
                      <button disabled={reviewMutation.isPending} onClick={() => reviewMutation.mutate({ id: Number(row.id), action: "reject", expectedStatus: row.status })}>驳回</button>
                      {"　"}
                    </>
                  ) : null}
                  {row.status === "published" ? <button disabled={reviewMutation.isPending} onClick={() => reviewMutation.mutate({ id: Number(row.id), action: "reject", expectedStatus: row.status })}>下架</button> : null}
                  {row.status === "rejected" ? <><button disabled={reviewMutation.isPending} onClick={() => reviewMutation.mutate({ id: Number(row.id), action: "approve", expectedStatus: row.status })}>恢复发布</button>{"　"}</> : null}
                  <button onClick={() => {
                    setEditingId(Number(row.id));
                    setTitle(row.title);
                    setSubject(row.subject as (typeof subjects)[number]);
                    setResourceType(row.resourceType as (typeof resourceTypes)[number]["value"]);
                    setAuthor(row.author ?? "");
                    setDescription(row.description ?? "");
                    setUrl(row.url ?? "");
                    setSourceName(row.sourceName ?? "");
                    setPublicationYear(row.publicationYear ? String(row.publicationYear) : "");
                    setIsbn(row.isbn ?? "");
                    setPublisher(row.publisher ?? "");
                    setEdition(row.edition ?? "");
                    setEducationalLevel(row.educationalLevel ?? "");
                    setTableOfContents(row.tableOfContents ?? "");
                    setCatalogUrl(row.catalogUrl ?? "");
                    setCourseDurationMinutes(row.courseDurationMinutes ? String(row.courseDurationMinutes) : "");
                    setCourseLanguage(row.courseLanguage ?? "");
                    setCourseLevel(row.courseLevel ?? "");
                    setCourseSyllabus(row.courseSyllabus ?? "");
                    setCourseAccessMode((row.courseAccessMode as typeof courseAccessMode) ?? "official_external");
                    setRightsStatus((row.rightsStatus as typeof rightsStatus) ?? "unknown");
                    setTagsText(Array.isArray(row.tags) ? (row.tags as string[]).join(",") : "");
                    setIsFeatured(Boolean(row.isFeatured));
                    setShowForm(true);
                  }}>编辑</button>
                  {"　"}
                  <button disabled={removeMutation.isPending} onClick={() => setPendingDelete({ id: Number(row.id), title: row.title })}>删除</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table> : null}
        {!listQuery.isPending && !listQuery.isError && rows.length === 0 ? <div className="empty-state">{keyword || status ? "没有匹配的资源，换个关键词或筛选条件试试。" : "还没有资源，点击右上角「+ 新增资源」创建第一条。"}</div> : null}
      <AdminPagination page={page} pageSize={PAGE_SIZE} total={listQuery.data?.total ?? 0} onChange={setPage} /></section>
      <ConfirmDialog open={Boolean(pendingDelete)} title="删除资源" description={pendingDelete ? `确定删除「${pendingDelete.title}」吗？删除后前台将不再展示，且不可恢复。` : undefined} confirmText="删除" onConfirm={() => { if (pendingDelete) removeMutation.mutate(pendingDelete.id); setPendingDelete(null); }} onCancel={() => setPendingDelete(null)} />
    </section>
  );
}
