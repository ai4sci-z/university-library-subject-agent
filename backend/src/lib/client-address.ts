import { createHash } from "node:crypto";
import { isIP } from "node:net";

/**
 * 只接受受控反向代理覆盖写入的内部头。生产 backend 不发布宿主端口，Nginx 会把
 * TCP 对端的 `$remote_addr` 写入该头；浏览器伪造 CF/XFF/X-Real-IP 均不会被信任。
 * 直连开发环境默认关闭此信任，因此未知地址不会被错误归因给任意客户端输入。
 */
export function clientAddress(headers: Headers): string | null {
  if (process.env.TRUST_PROXY_CLIENT_IP !== "true") return null;
  const canonical = headers.get("x-subject-agent-client-ip")?.trim();
  return canonical && isIP(canonical) !== 0 ? canonical : null;
}

export function addressHash(address: string | null): string | null {
  if (!address) return null;
  return createHash("sha256").update(address).digest("hex");
}
