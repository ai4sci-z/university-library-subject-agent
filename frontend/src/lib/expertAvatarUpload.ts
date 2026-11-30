import { API_ORIGIN } from "./api-config";
import { getStoredToken } from "./auth";

export async function uploadExpertAvatar(file: File): Promise<{ avatarUrl: string }> {
  if (!new Set(["image/png", "image/jpeg", "image/webp"]).has(file.type)) throw new Error("只支持 PNG、JPEG 或 WebP 图片");
  if (file.size <= 0 || file.size > 5 * 1024 * 1024) throw new Error("头像文件必须小于 5 MiB");
  const token = getStoredToken();
  const response = await fetch(`${API_ORIGIN}/api/expert-avatar/upload`, {
    method: "POST",
    credentials: "include",
    headers: {
      "content-type": file.type,
      "x-file-name": encodeURIComponent(file.name),
      "x-idempotency-key": crypto.randomUUID(),
      "x-license-confirmed": "true",
      ...(token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {})
    },
    body: file
  });
  const result = await response.json().catch(() => null) as { ok?: boolean; avatarUrl?: string; message?: string } | null;
  if (!response.ok || result?.ok !== true || typeof result.avatarUrl !== "string") {
    throw new Error(result?.message || "头像上传失败");
  }
  return { avatarUrl: result.avatarUrl };
}
