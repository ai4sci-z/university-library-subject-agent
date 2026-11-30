import { FormEvent, useEffect, useState } from "react";
import { uploadExpertAvatar } from "@/lib/expertAvatarUpload";
import { ProfileEditDialog } from "./ProfileEditDialog";

export interface ExpertProfileDraft {
  title: string;
  institution: string;
  email: string;
  phone: string;
  office: string;
  researchAreas: string;
  bio: string;
}

export interface ExpertProfileValue {
  title: string;
  institution: string;
  email?: string | null;
  phone?: string | null;
  office?: string | null;
  researchAreas?: unknown;
  bio?: string | null;
}

function fromValue(value: ExpertProfileValue | undefined): ExpertProfileDraft {
  return {
    title: value?.title ?? "",
    institution: value?.institution ?? "",
    email: value?.email ?? "",
    phone: value?.phone ?? "",
    office: value?.office ?? "",
    researchAreas: Array.isArray(value?.researchAreas)
      ? value.researchAreas.filter((item): item is string => typeof item === "string").join("、") : "",
    bio: value?.bio ?? ""
  };
}

export function ExpertProfileEditor(props: {
  open: boolean;
  value?: ExpertProfileValue;
  saving?: boolean;
  onClose: () => void;
  onSave: (draft: ExpertProfileDraft) => Promise<void> | void;
  onAvatarUploaded?: (avatarUrl: string) => Promise<void> | void;
}) {
  const [draft, setDraft] = useState<ExpertProfileDraft>(() => fromValue(props.value));
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  useEffect(() => {
    if (props.open) setDraft(fromValue(props.value));
    // 只在明确打开编辑器时回填。后台刷新/头像上传完成不能覆盖用户尚未保存的输入。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open]);
  const set = (field: keyof ExpertProfileDraft, value: string) => setDraft((current) => ({ ...current, [field]: value }));
  async function submit(event: FormEvent) {
    event.preventDefault();
    await props.onSave({ ...draft });
  }
  async function upload(file: File | undefined) {
    if (!file) return;
    setUploadError("");
    setUploading(true);
    try {
      const result = await uploadExpertAvatar(file);
      await props.onAvatarUploaded?.(result.avatarUrl);
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : "头像上传失败");
    } finally {
      setUploading(false);
    }
  }
  return <ProfileEditDialog
    open={props.open}
    title="编辑专家资料"
    onClose={props.onClose}
    onSubmit={submit}
    testId="expert-profile-editor"
    actions={<>
      <button type="button" className="outline-btn" onClick={props.onClose}>取消</button>
      <button className="btn primary" disabled={props.saving || uploading}>{props.saving ? "正在保存…" : uploading ? "头像处理中…" : "保存专家资料"}</button>
    </>}
  >
    <div className="admin-form-preview admin-modal-form">
      <div className="form-grid">
        <label>职称<input required maxLength={120} value={draft.title} onChange={(event) => set("title", event.target.value)} /></label>
        <label>所在机构<input required maxLength={160} value={draft.institution} onChange={(event) => set("institution", event.target.value)} /></label>
        <label>邮箱<input required type="email" maxLength={254} value={draft.email} onChange={(event) => set("email", event.target.value)} /></label>
        <label>联系电话<input maxLength={40} value={draft.phone} onChange={(event) => set("phone", event.target.value)} /></label>
        <label>办公地点<input maxLength={200} value={draft.office} onChange={(event) => set("office", event.target.value)} /></label>
        <label>研究方向<input maxLength={2500} value={draft.researchAreas} onChange={(event) => set("researchAreas", event.target.value)} placeholder="使用顿号分隔" /></label>
        <label className="form-span-full">上传头像<input aria-label="上传头像" type="file" accept="image/png,image/jpeg,image/webp" disabled={uploading} onChange={(event) => void upload(event.target.files?.[0])} /><span className="form-helper">支持 PNG、JPEG、WebP；系统会安全清洗并统一为 PNG。</span></label>
        <label className="form-span-full">专家简介<textarea rows={5} maxLength={5000} value={draft.bio} onChange={(event) => set("bio", event.target.value)} /></label>
      </div>
      {uploadError ? <p className="form-error" role="alert">{uploadError}</p> : null}
    </div>
  </ProfileEditDialog>;
}
