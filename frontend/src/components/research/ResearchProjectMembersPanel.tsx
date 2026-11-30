import { FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";

type CollaboratorRole = "editor" | "reviewer" | "viewer";
type ProjectRole = "owner" | CollaboratorRole;
type ProjectMember = {
  id: number;
  userId: number;
  role: ProjectRole;
  name: string;
  username: string | null;
  createdAt: string | Date;
};

const roleLabels: Record<ProjectRole, string> = {
  owner: "所有者",
  editor: "编辑者",
  reviewer: "审阅者",
  viewer: "查看者"
};

export function ResearchProjectMembersPanel(props: {
  projectId: number;
  role: string;
  projectStatus: string;
}) {
  const queryClient = useQueryClient();
  const [username, setUsername] = useState("");
  const [inviteRole, setInviteRole] = useState<CollaboratorRole>("viewer");
  const [removeTarget, setRemoveTarget] = useState<ProjectMember | null>(null);
  const canManage = props.role === "owner" && props.projectStatus === "active";
  const queryKey = ["research-project-members", props.projectId] as const;
  const members = useQuery({
    queryKey,
    queryFn: () => api.researchProjects.members.list.query({ projectId: props.projectId })
  });
  const refresh = async () => queryClient.invalidateQueries({ queryKey });
  const invite = useMutation({
    mutationFn: () => api.researchProjects.members.add.mutate({
      projectId: props.projectId,
      username: username.trim(),
      role: inviteRole
    }),
    onSuccess: async () => {
      setUsername("");
      setInviteRole("viewer");
      await refresh();
    }
  });
  const updateRole = useMutation({
    mutationFn: (input: { memberId: number; role: CollaboratorRole }) => api.researchProjects.members.updateRole.mutate({
      projectId: props.projectId,
      ...input
    }),
    onSuccess: refresh
  });
  const remove = useMutation({
    mutationFn: (memberId: number) => api.researchProjects.members.remove.mutate({
      projectId: props.projectId,
      memberId
    }),
    onSuccess: async () => {
      setRemoveTarget(null);
      await refresh();
    }
  });

  function submitInvite(event: FormEvent) {
    event.preventDefault();
    if (canManage && username.trim()) invite.mutate();
  }

  const mutationError = invite.error ?? updateRole.error ?? remove.error;

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-labelledby="project-members-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="project-members-title" className="text-xl font-semibold text-slate-900">项目成员</h2>
          <p className="mt-1 text-sm leading-6 text-slate-500">编辑者可修改项目；审阅者和查看者仅可读取。只有所有者能邀请、调整角色或移除成员。</p>
        </div>
        <span className="rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-600">{members.data?.items.length ?? 0} 人</span>
      </div>

      {canManage ? (
        <form className="mt-5 grid gap-3 rounded-xl bg-slate-50 p-4 md:grid-cols-[minmax(0,1fr)_180px_auto]" onSubmit={submitInvite}>
          <label className="grid gap-1 text-sm font-medium text-slate-700">账号
            <input
              className="rounded-lg border border-slate-300 bg-white px-3 py-2"
              required
              minLength={2}
              maxLength={80}
              autoComplete="off"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              placeholder="输入站内用户名"
            />
          </label>
          <label className="grid gap-1 text-sm font-medium text-slate-700">初始角色
            <select className="rounded-lg border border-slate-300 bg-white px-3 py-2" value={inviteRole} onChange={(event) => setInviteRole(event.target.value as CollaboratorRole)}>
              <option value="editor">编辑者</option>
              <option value="reviewer">审阅者</option>
              <option value="viewer">查看者</option>
            </select>
          </label>
          <button className="btn primary self-end" type="submit" disabled={!username.trim() || invite.isPending}>{invite.isPending ? "邀请中…" : "邀请成员"}</button>
        </form>
      ) : (
        <p className="mt-4 rounded-xl bg-blue-50 px-4 py-3 text-sm text-blue-700" role="note">你当前是{roleLabels[props.role as ProjectRole] ?? props.role}，成员目录为只读。</p>
      )}

      {members.isLoading ? <div className="empty-state">正在读取成员…</div> : null}
      {members.error ? <div className="empty-state" role="alert">成员读取失败：{members.error.message}</div> : null}
      {mutationError ? <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">{mutationError.message}</p> : null}

      <ul className="mt-5 grid gap-3" aria-label="项目成员列表">
        {(members.data?.items as ProjectMember[] | undefined)?.map((member) => (
          <li key={member.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 px-4 py-3">
            <div className="min-w-0">
              <p className="font-medium text-slate-900">{member.name}</p>
              <p className="mt-1 truncate text-xs text-slate-500">账号：{member.username ?? "未绑定本地账号"}</p>
            </div>
            <div className="flex items-center gap-2">
              {canManage && member.role !== "owner" ? (
                <>
                  <label className="sr-only" htmlFor={`member-role-${member.id}`}>调整 {member.name} 的角色</label>
                  <select
                    id={`member-role-${member.id}`}
                    aria-label={`调整 ${member.name} 的角色`}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    value={member.role}
                    disabled={updateRole.isPending || remove.isPending}
                    onChange={(event) => updateRole.mutate({ memberId: member.id, role: event.target.value as CollaboratorRole })}
                  >
                    <option value="editor">编辑者</option>
                    <option value="reviewer">审阅者</option>
                    <option value="viewer">查看者</option>
                  </select>
                  <button className="outline-btn" type="button" disabled={updateRole.isPending || remove.isPending} onClick={() => setRemoveTarget(member)}>移除</button>
                </>
              ) : (
                <span className="rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-600">{roleLabels[member.role]}</span>
              )}
            </div>
          </li>
        ))}
      </ul>
      {!members.isLoading && !members.error && members.data?.items.length === 0 ? <div className="empty-state">项目尚无成员。</div> : null}

      <ConfirmDialog
        open={removeTarget != null}
        title="移除项目成员"
        description={removeTarget ? `确认移除“${removeTarget.name}”？该成员会立即失去项目访问权，绑定的在途任务也会被安全终止。` : undefined}
        confirmText={remove.isPending ? "移除中…" : "确认移除"}
        onConfirm={() => { if (removeTarget && !remove.isPending) remove.mutate(removeTarget.id); }}
        onCancel={() => { if (!remove.isPending) setRemoveTarget(null); }}
      />
    </section>
  );
}
