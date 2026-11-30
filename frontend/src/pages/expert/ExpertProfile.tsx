import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExpertAvatar } from "@/components/common/ExpertAvatar";
import { ExpertProfileEditor, type ExpertProfileDraft } from "@/components/profile/ExpertProfileEditor";
import { api, canUseApi } from "@/lib/api";
import { useToast } from "@/hooks/useToast";

export function ExpertProfile() {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const { showToast, toastNode } = useToast();
  const query = useQuery({ queryKey: ["expert-my-profile"], queryFn: () => api.experts.myProfile.query(), enabled: canUseApi(), retry: 1 });
  const save = useMutation({
    mutationFn: (draft: ExpertProfileDraft) => api.experts.updateMine.mutate({
      title: draft.title.trim(),
      institution: draft.institution.trim(),
      email: draft.email.trim(),
      bio: draft.bio.trim(),
      phone: draft.phone.trim(),
      office: draft.office.trim(),
      researchAreas: draft.researchAreas.split(/[、,，]/).map((item) => item.trim()).filter(Boolean)
    }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["expert-my-profile"] });
      setEditing(false);
      showToast("专家资料已更新");
    },
    onError: () => showToast("保存失败，请确认当前账号已绑定专家档案。")
  });
  const profile = query.data;
  return <section>
    <div className="admin-top"><div><span>EXPERT PROFILE</span><h1>专家主页维护</h1><p>查看并维护职称、机构、研究方向和本人联系方式。</p></div><button type="button" className="outline-btn" onClick={() => setEditing(true)}>编辑专家资料</button></div>
    {profile ? <article className="admin-form-preview expert-profile-summary">
      <header><ExpertAvatar name={profile.name} avatarUrl={profile.avatarUrl ?? undefined} /><div><h2>{profile.name}</h2><p>{profile.title} · {profile.institution}</p></div></header>
      <dl className="profile-fields">
        <div><dt>职称</dt><dd>{profile.title}</dd></div>
        <div><dt>所在机构</dt><dd>{profile.institution}</dd></div>
        <div><dt>邮箱</dt><dd>{profile.email || "未填写"}</dd></div>
        <div><dt>联系电话</dt><dd>{profile.phone || "未填写"}</dd></div>
        <div><dt>办公地点</dt><dd>{profile.office || "未填写"}</dd></div>
        <div><dt>研究方向</dt><dd>{Array.isArray(profile.researchAreas) && profile.researchAreas.length ? profile.researchAreas.join("、") : "未填写"}</dd></div>
      </dl>
    </article> : <p className="empty-state">正在读取专家资料…</p>}
    <ExpertProfileEditor
      open={editing}
      value={profile}
      saving={save.isPending}
      onClose={() => setEditing(false)}
      onSave={async (draft) => { await save.mutateAsync(draft); }}
      onAvatarUploaded={async () => {
        await queryClient.invalidateQueries({ queryKey: ["expert-my-profile"] });
        showToast("头像已更新");
      }}
    />
    {toastNode}
  </section>;
}
