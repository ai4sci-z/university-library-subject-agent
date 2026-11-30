import type { Context, Next } from "hono";

// 公网安全基线响应头。部署在甲方服务器/公网时挡住常见攻击面：
//   · CSP：限制脚本与资源来源，缓解 XSS 与数据注入
//   · X-Content-Type-Options：禁止 MIME 嗅探
//   · X-Frame-Options / frame-ancestors：防止被嵌入他站做点击劫持
//   · Referrer-Policy：跨站跳转不泄露完整地址
//   · HSTS：仅在 HTTPS 下强制加密访问（由部署环境决定是否已启用 TLS）
export async function securityHeaders(c: Context, next: Next) {
  await next();
  const headers = c.res.headers;
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "SAMEORIGIN");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("permissions-policy", "geolocation=(), microphone=(), camera=()");
  headers.set(
    "content-security-policy",
    ["default-src 'self'", "frame-ancestors 'self'", "object-src 'none'", "base-uri 'self'"].join("; ")
  );
  if (process.env.NODE_ENV === "production" && c.req.header("x-forwarded-proto") === "https") {
    headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  }
}

// 请求体大小上限：防止超大 payload 打满内存（默认 1MB，问答上传文稿场景足够）。
// 只看 content-length 是不够的：用 Transfer-Encoding: chunked 的请求根本没有这个头，
// 声明值想写多小写多小——所以对带体请求强制要求有可信的 content-length，
// chunked 一律拒收。浏览器 fetch/axios 发 JSON 永远带 content-length，正常用户无感。
export function bodyLimit(maxBytes = Number(process.env.MAX_BODY_BYTES) || 1_048_576) {
  return async (c: Context, next: Next) => {
    const method = c.req.method.toUpperCase();
    const hasBody = method === "POST" || method === "PUT" || method === "PATCH";
    if (hasBody) {
      const transferEncoding = c.req.header("transfer-encoding");
      if (transferEncoding && /chunked/i.test(transferEncoding)) {
        return c.json({ ok: false, message: "不支持分块传输的请求。" }, 411);
      }
      const declared = Number(c.req.header("content-length") ?? 0);
      if (!Number.isFinite(declared) || declared > maxBytes) {
        return c.json({ ok: false, message: "提交内容过大，请精简后重试。" }, 413);
      }
    }
    await next();
  };
}
