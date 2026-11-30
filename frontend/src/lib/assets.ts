// 静态资源基址：默认走同域，配置 VITE_CDN_BASE_URL 后图片等资源自动改走 CDN。
// 甲方提供 CDN 域名时只需设置一个环境变量重新构建，页面代码无需改动。
const CDN_BASE = (import.meta.env.VITE_CDN_BASE_URL ?? "").replace(/\/+$/, "");

export function assetUrl(path: string): string {
  if (!path) return path;
  if (/^(https?:)?\/\//.test(path) || path.startsWith("data:")) return path;
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return CDN_BASE ? `${CDN_BASE}${normalized}` : normalized;
}
