import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Trash2 } from "lucide-react";
import { Link } from "react-router";
import { Pagination } from "@/components/common/Pagination";
import { ResponsiveFormDialog } from "@/components/common/ResponsiveFormDialog";
import { useToast } from "@/hooks/useToast";
import { api, canUseApi } from "@/lib/api";

type Annotation = Awaited<ReturnType<typeof api.annotations.listAllMine.query>>["items"][number];
const pageSize = 20;

export function PersonalAnnotations({ userId }: { userId: string | undefined }) {
  const client = useQueryClient();
  const { showToast, toastNode } = useToast();
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<Annotation | null>(null);
  const [deleting, setDeleting] = useState<Annotation | null>(null);
  const [content, setContent] = useState("");
  const notes = useQuery({
    queryKey: ["my-annotations", userId, page],
    queryFn: () => api.annotations.listAllMine.query({ page, pageSize }),
    enabled: canUseApi() && Boolean(userId), retry: 1
  });
  useEffect(() => {
    if (!notes.isSuccess || notes.isFetching || notes.isPlaceholderData || notes.data.page !== page) return;
    const lastPage = Math.max(1, Math.ceil(notes.data.total / pageSize));
    if (page > lastPage) setPage(lastPage);
  }, [notes.data, notes.isSuccess, notes.isFetching, notes.isPlaceholderData, page]);
  const refresh = async (resourceId: number) => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["my-annotations", userId] }),
      client.invalidateQueries({ queryKey: ["resource-annotations", resourceId] }),
      client.invalidateQueries({ queryKey: ["my-stats"] })
    ]);
  };
  const update = useMutation({
    mutationFn: (note: Annotation) => api.annotations.update.mutate({ id: note.id, content }),
    onSuccess: async (_result, note) => { setEditing(null); await refresh(note.resourceId); showToast("标注已保存"); },
    onError: () => showToast("标注保存失败，请稍后重试")
  });
  const remove = useMutation({
    mutationFn: (note: Annotation) => api.annotations.remove.mutate({ id: note.id }),
    onSuccess: async (_result, note) => {
      setDeleting(null);
      if (notes.data?.items.length === 1 && page > 1) setPage(page - 1);
      await refresh(note.resourceId);
      showToast("标注已删除");
    },
    onError: () => showToast("标注删除失败，请稍后重试")
  });

  return <section aria-label="个人标注" className="min-w-0">
    {toastNode}
    {notes.isLoading ? <p role="status">正在读取标注…</p> : null}
    {notes.isError ? <div role="alert"><p>个人标注暂时不可用。</p><button type="button" className="outline-btn" onClick={() => void notes.refetch()}>重试</button></div> : null}
    {!notes.isError && notes.data ? <>
      <p role="status" className="mb-3 text-sm text-gray-600">共 {notes.data.total} 条标注</p>
      {notes.data.items.length === 0 ? <p className="empty-state">还没有个人标注。</p> : null}
      <div className="divide-y divide-gray-200">
        {notes.data.items.map(note => <article key={note.id} data-testid={`annotation-${note.id}`} className="min-w-0 py-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 break-words [overflow-wrap:anywhere]">
              {note.availability === "available" ? <>
                <Link className="font-medium text-green-800 underline underline-offset-2" to={`/resources/db-resource-${note.resourceId}`}>{note.resourceTitle}</Link>
                <p className="mt-1 text-sm text-gray-600">{note.subject}</p>
              </> : <p className="font-medium text-gray-600">资源不可用</p>}
            </div>
            <div className="flex shrink-0 gap-1">
              <button type="button" className="inline-flex h-11 w-11 items-center justify-center rounded border border-gray-300 hover:bg-gray-50" aria-label="编辑标注" title="编辑标注" onClick={() => { setEditing(note); setContent(note.content); }}><Pencil size={18} aria-hidden="true" /></button>
              <button type="button" className="inline-flex h-11 w-11 items-center justify-center rounded border border-gray-300 hover:bg-gray-50" aria-label="删除标注" title="删除标注" onClick={() => setDeleting(note)}><Trash2 size={18} aria-hidden="true" /></button>
            </div>
          </div>
          <p className="mt-3 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{note.content}</p>
          <p className="mt-2 text-xs text-gray-500">{new Date(note.updatedAt).toLocaleString("zh-CN", { hour12: false })}</p>
        </article>)}
      </div>
      <Pagination page={page} pageSize={pageSize} total={notes.data.total} onChange={setPage} />
    </> : null}
    <ResponsiveFormDialog open={Boolean(editing)} title="编辑标注" testId="personal-annotation-editor" onClose={() => setEditing(null)} dismissible={!update.isPending}
      onSubmit={event => { event.preventDefault(); if (editing && content.trim()) update.mutate(editing); }}
      actions={<><button type="button" className="outline-btn" disabled={update.isPending} onClick={() => setEditing(null)}>取消</button><button type="submit" className="btn primary" disabled={update.isPending || !content.trim()}>{update.isPending ? "保存中…" : "保存标注"}</button></>}>
      <label className="report-field">标注正文<textarea rows={6} maxLength={4000} value={content} onChange={event => setContent(event.target.value)} /></label>
    </ResponsiveFormDialog>
    <ResponsiveFormDialog open={Boolean(deleting)} title="删除标注" testId="personal-annotation-delete" onClose={() => setDeleting(null)} dismissible={!remove.isPending} size="compact"
      actions={<><button type="button" className="outline-btn" disabled={remove.isPending} onClick={() => setDeleting(null)}>取消</button><button type="button" className="btn primary" disabled={remove.isPending} onClick={() => { if (deleting) remove.mutate(deleting); }}>{remove.isPending ? "删除中…" : "确认删除"}</button></>}>
      <p>删除这条个人标注后无法恢复。</p>
    </ResponsiveFormDialog>
  </section>;
}
