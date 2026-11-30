import { FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { api } from "@/lib/api";

export function ResearchProjects() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [showArchived, setShowArchived] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const projects = useQuery({
    queryKey: ["research-projects", showArchived],
    queryFn: () => api.researchProjects.list.query({ status: showArchived ? "all" : "active" })
  });
  const createProject = useMutation({
    mutationFn: () => api.researchProjects.create.mutate({ title: title.trim(), description: description.trim() || undefined }),
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({ queryKey: ["research-projects"] });
      navigate(`/research/${created.id}`);
    }
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    if (title.trim()) createProject.mutate();
  }

  return (
    <section className="container page-content py-10" aria-labelledby="research-projects-title">
      <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div>
          <span className="text-sm font-semibold tracking-[0.16em] text-[#1789ee]">RESEARCH WORKSPACE</span>
          <h1 id="research-projects-title" className="mt-2 text-3xl font-bold text-slate-900">论文项目工作台</h1>
          <p className="mt-2 max-w-2xl text-slate-600">项目、来源和后续文稿版本会跨会话保存；聊天不再承担全部科研状态。</p>
        </div>
        <label className="flex items-center gap-2 text-sm text-slate-600">
          <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
          显示已归档项目
        </label>
      </div>

      <form className="mb-8 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" onSubmit={submit}>
        <h2 className="text-lg font-semibold text-slate-900">新建论文项目</h2>
        <div className="mt-4 grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto]">
          <label className="grid gap-1 text-sm font-medium text-slate-700">项目名称
            <input className="rounded-lg border border-slate-300 px-3 py-2" required maxLength={255} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如：具身智能文献综述" />
          </label>
          <label className="grid gap-1 text-sm font-medium text-slate-700">研究说明（可选）
            <input className="rounded-lg border border-slate-300 px-3 py-2" maxLength={5000} value={description} onChange={(event) => setDescription(event.target.value)} placeholder="研究范围、交付物和约束" />
          </label>
          <button className="btn primary self-end" type="submit" disabled={createProject.isPending || !title.trim()}>{createProject.isPending ? "创建中…" : "创建项目"}</button>
        </div>
        {createProject.error ? <p className="mt-3 text-sm text-red-600" role="alert">{createProject.error.message}</p> : null}
      </form>

      {projects.isLoading ? <div className="empty-state">正在读取论文项目…</div> : null}
      {projects.error ? <div className="empty-state" role="alert">项目读取失败：{projects.error.message}</div> : null}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {projects.data?.items.map((project) => (
          <article key={project.id} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-lg font-semibold text-slate-900">{project.title}</h2>
              <span className={`rounded-full px-2 py-1 text-xs ${project.status === "archived" ? "bg-slate-100 text-slate-500" : "bg-emerald-50 text-emerald-700"}`}>{project.status === "archived" ? "已归档" : "进行中"}</span>
            </div>
            <p className="mt-3 min-h-12 text-sm text-slate-600">{project.description || "尚未填写研究说明。"}</p>
            <div className="mt-4 flex items-center justify-between text-xs text-slate-400">
              <span>角色：{project.role}</span>
              <span>版本 v{project.version}</span>
            </div>
            <Link className="outline-btn mt-4 inline-flex" to={`/research/${project.id}`}>进入项目</Link>
          </article>
        ))}
      </div>
      {!projects.isLoading && !projects.error && projects.data?.items.length === 0 ? <div className="empty-state">还没有论文项目，从上方创建第一个项目。</div> : null}
    </section>
  );
}
