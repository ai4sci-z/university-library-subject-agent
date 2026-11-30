import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/hooks/useToast";

type Props = { resourceId: number; isAuthed: boolean };

/** 可嵌入资源详情页的个人标注面板；不修改资源公共内容。 */
export function ResourceAnnotationPanel({ resourceId, isAuthed }: Props) {
  const client = useQueryClient();
  const { showToast, toastNode } = useToast();
  const [content, setContent] = useState("");
  const annotations = useQuery({
    queryKey: ["resource-annotations", resourceId],
    queryFn: () => api.annotations.listMine.query({ resourceId }),
    enabled: canUseApi() && isAuthed,
    retry: 1
  });
  const create = useMutation({
    mutationFn: () => api.annotations.create.mutate({ resourceId, content }),
    onSuccess: async () => { setContent(""); await client.invalidateQueries({ queryKey: ["resource-annotations", resourceId] }); showToast("标注已保存"); },
    onError: (error) => showToast(error instanceof Error ? error.message : "标注保存失败")
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.annotations.remove.mutate({ id }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ["resource-annotations", resourceId] }); showToast("标注已删除"); },
    onError: () => showToast("标注删除失败，请稍后重试")
  });

  if (!isAuthed) return <section className="detail-section" aria-label="资源标注"><b>我的标注</b><p>登录后可以为资源添加个人标注。</p></section>;
  return <section className="detail-section" aria-label="资源标注">
    {toastNode}
    <b>我的标注</b>
    <form onSubmit={(event) => { event.preventDefault(); if (content.trim()) create.mutate(); }}>
      <textarea aria-label="标注内容" value={content} onChange={(event) => setContent(event.target.value)} maxLength={4000} rows={3} placeholder="记录这项资源对你的研究有什么帮助" />
      <button className="btn primary" type="submit" disabled={create.isPending || !content.trim()}>{create.isPending ? "保存中…" : "添加标注"}</button>
    </form>
    {annotations.isLoading ? <p>正在读取标注…</p> : null}
    {annotations.data?.items.map((item) => <article key={item.id}>
      <p>{item.content}</p>
      <small>{new Date(item.updatedAt).toLocaleString("zh-CN", { hour12: false })}</small>
      <button className="report-link" type="button" onClick={() => remove.mutate(item.id)} disabled={remove.isPending}>删除</button>
    </article>)}
  </section>;
}
