import { FormEvent, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import { api } from "@/lib/api";
import { ResearchManuscriptPanel } from "@/components/research/ResearchManuscriptPanel";
import { ResearchCorpusPanel } from "@/components/research/ResearchCorpusPanel";
import { ResearchCodeArtifactPanel } from "@/components/research/ResearchCodeArtifactPanel";
import { ResearchImagePanel } from "@/components/research/ResearchImagePanel";
import { ResearchEvalPanel } from "@/components/research/ResearchEvalPanel";
import { ResearchProjectMembersPanel } from "@/components/research/ResearchProjectMembersPanel";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";

type Author = { name?: string; orcid?: string | null; affiliations?: string[] };

export function ResearchWorkspace() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const projectId = Number(useParams().projectId);
  const [doi, setDoi] = useState("");
  const [importNotice, setImportNotice] = useState("");
  const [manuscriptNavigationPending, setManuscriptNavigationPending] = useState(false);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const [archiveRequested, setArchiveRequested] = useState(false);
  const project = useQuery({
    queryKey: ["research-project", projectId],
    queryFn: () => api.researchProjects.byId.query({ projectId }),
    enabled: Number.isInteger(projectId) && projectId > 0
  });
  const sources = useQuery({
    queryKey: ["research-sources", projectId],
    queryFn: () => api.researchSources.list.query({ projectId }),
    enabled: Number.isInteger(projectId) && projectId > 0
  });
  const importDoi = useMutation({
    mutationFn: () => api.researchSources.importDoi.mutate({ projectId, doi: doi.trim() }),
    onSuccess: async (result) => {
      setImportNotice(result.snapshotCreated
        ? `已保存《${result.title}》及不可变来源快照 ${result.contentHash.slice(0, 12)}…`
        : `该来源内容未变化，复用已有快照 ${result.contentHash.slice(0, 12)}…`);
      setDoi("");
      await queryClient.invalidateQueries({ queryKey: ["research-sources", projectId] });
    }
  });
  const archive = useMutation({
    mutationFn: () => api.researchProjects.archive.mutate({ projectId, version: project.data!.version }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["research-projects"] });
      navigate("/research");
    },
    onError: () => setArchiveRequested(false)
  });

  useEffect(() => {
    if (archiveRequested) archive.mutate();
  // archiveRequested is a one-shot transition. The mutation resets it only on failure;
  // success unmounts this workspace after the child navigation guard has been disabled.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [archiveRequested]);
  const restore = useMutation({
    mutationFn: () => api.researchProjects.restore.mutate({ projectId, version: project.data!.version }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["research-project", projectId] });
      await queryClient.invalidateQueries({ queryKey: ["research-projects"] });
    }
  });

  function submitDoi(event: FormEvent) {
    event.preventDefault();
    setImportNotice("");
    if (doi.trim()) importDoi.mutate();
  }

  if (!Number.isInteger(projectId) || projectId < 1) return <section className="container page-content"><div className="empty-state">项目地址无效。</div></section>;
  if (project.isLoading) return <section className="container page-content"><div className="empty-state">正在恢复论文项目…</div></section>;
  if (project.error || !project.data) return <section className="container page-content"><div className="empty-state" role="alert">项目不存在或无权访问。</div></section>;

  return (
    <section className="container page-content py-10" aria-labelledby="research-workspace-title">
      <Link className="text-sm text-[#1789ee] hover:underline" to="/research">← 返回论文项目</Link>
      <div className="mt-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <span className="text-sm font-semibold tracking-[0.16em] text-[#1789ee]">PROJECT #{project.data.id}</span>
          <h1 id="research-workspace-title" className="mt-2 text-3xl font-bold text-slate-900">{project.data.title}</h1>
          <p className="mt-2 max-w-3xl text-slate-600">{project.data.description || "尚未填写研究说明。"}</p>
        </div>
        {project.data.status === "active" && project.data.role === "owner" ? (
          <button className="outline-btn" type="button" disabled={archive.isPending} onClick={() => manuscriptNavigationPending ? setArchiveConfirmOpen(true) : archive.mutate()}>归档项目</button>
        ) : project.data.status === "archived" && project.data.role === "owner" ? (
          <button className="outline-btn" type="button" disabled={restore.isPending} onClick={() => restore.mutate()}>{restore.isPending ? "恢复中…" : "恢复项目"}</button>
        ) : null}
      </div>

      <div className="mt-8">
        <ResearchProjectMembersPanel
          projectId={projectId}
          role={project.data.role}
          projectStatus={project.data.status}
        />
      </div>

      <div className="mt-8">
        <ResearchCorpusPanel projectId={projectId} role={project.data.role} projectStatus={project.data.status} />
      </div>

      <div className="mt-8">
        <ResearchManuscriptPanel
          projectId={projectId}
          role={project.data.role}
          projectStatus={project.data.status}
          sources={(sources.data?.items ?? []).map((source) => ({ id: source.id, title: source.title }))}
          allowUnsafeNavigation={archiveRequested}
          onNavigationPendingChange={setManuscriptNavigationPending}
        />
      </div>

      <div className="mt-8">
        <ResearchImagePanel
          projectId={projectId}
          canWrite={project.data.status === "active" && (project.data.role === "owner" || project.data.role === "editor")}
        />
      </div>

      <div className="mt-8">
        <ResearchCodeArtifactPanel
          projectId={projectId}
          canWrite={project.data.status === "active" && (project.data.role === "owner" || project.data.role === "editor")}
        />
      </div>

      <div className="mt-8">
        <ResearchEvalPanel
          projectId={projectId}
          canWrite={project.data.status === "active" && (project.data.role === "owner" || project.data.role === "editor")}
        />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]">
        <section className="min-w-0 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex items-baseline justify-between gap-4">
            <div><h2 className="text-xl font-semibold text-slate-900">学术来源</h2><p className="mt-1 text-sm text-slate-500">每次抓取形成不可变快照；相同 DOI 和相同内容不会重复写入。</p></div>
            <span className="text-sm text-slate-500">{sources.data?.items.length ?? 0} 条</span>
          </div>
          {sources.isLoading ? <div className="empty-state">正在读取来源…</div> : null}
          {sources.error ? <div className="empty-state" role="alert">来源读取失败：{sources.error.message}</div> : null}
          <div className="mt-5 grid min-w-0 gap-3">
            {sources.data?.items.map((source) => {
              const authorRows = Array.isArray(source.authors) ? source.authors as Author[] : [];
              return (
                <article key={source.id} className="min-w-0 rounded-xl border border-slate-200 p-4 [overflow-wrap:anywhere]">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="font-semibold text-slate-900">{source.title}</h3>
                      <p className="mt-1 text-sm text-slate-600">{authorRows.length ? authorRows.slice(0, 5).map((author) => author.name).filter(Boolean).join("、") : "来源未提供作者"}</p>
                    </div>
                    <span className="rounded-full bg-blue-50 px-2 py-1 text-xs text-blue-700">{source.provider}</span>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-500">
                    <span>年份：{source.publicationYear ?? "未提供"}</span>
                    <span>DOI：{source.doi ?? "未提供"}</span>
                    <span>许可：{source.license ?? "来源未声明"}</span>
                  </div>
                  {source.url ? <a className="mt-3 inline-flex text-sm text-[#1789ee] hover:underline" href={source.url} target="_blank" rel="noreferrer">查看来源页面</a> : null}
                </article>
              );
            })}
          </div>
          {!sources.isLoading && !sources.error && sources.data?.items.length === 0 ? <div className="empty-state">尚无来源。可以从右侧导入一个 DOI。</div> : null}
        </section>

        <aside className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="text-lg font-semibold text-slate-900">导入真实论文元数据</h2>
          <p className="mt-2 text-sm leading-6 text-slate-600">当前使用 Crossref DOI 权威元数据。只保存书目信息，不复制摘要或全文；缺失字段保持“未提供”。</p>
          <form className="mt-4 grid gap-3" onSubmit={submitDoi}>
            <label className="grid gap-1 text-sm font-medium text-slate-700">DOI
              <input className="rounded-lg border border-slate-300 px-3 py-2" required disabled={project.data.status !== "active" || !["owner", "editor"].includes(project.data.role)} value={doi} onChange={(event) => setDoi(event.target.value)} placeholder="10.xxxx/xxxxx" />
            </label>
            <button className="btn primary" type="submit" disabled={project.data.status !== "active" || !["owner", "editor"].includes(project.data.role) || importDoi.isPending || !doi.trim()}>{project.data.status !== "active" ? "项目已归档" : !["owner", "editor"].includes(project.data.role) ? "当前角色只读" : importDoi.isPending ? "正在获取并校验…" : "导入并建立快照"}</button>
          </form>
          {importNotice ? <p className="mt-4 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700" role="status">{importNotice}</p> : null}
          {importDoi.error ? <p className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">{importDoi.error.message}</p> : null}
          <div className="mt-6 border-t border-slate-200 pt-4 text-xs leading-5 text-slate-500">
            <p>项目角色：{project.data.role}</p>
            <p>项目版本：v{project.data.version}</p>
            <p>项目权限不会因管理员身份自动绕过。</p>
          </div>
        </aside>
      </div>
      <ConfirmDialog
        open={archiveConfirmOpen}
        title="归档项目并放弃未保存编辑"
        description="当前文稿仍有未保存内容。确认后才会归档项目并离开；取消不会改变项目或当前编辑。"
        confirmText="确认归档并离开"
        cancelText="取消，继续编辑"
        onConfirm={() => {
          setArchiveConfirmOpen(false);
          setArchiveRequested(true);
        }}
        onCancel={() => setArchiveConfirmOpen(false)}
      />
    </section>
  );
}
