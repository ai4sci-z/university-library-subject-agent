import { createHmac } from "node:crypto";
import { env } from "../env.js";

const PROVIDER_USER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function isolationSecret(): string {
  const dedicated = process.env.DEEPSEEK_USER_SCOPE_SECRET?.trim();
  if (dedicated !== undefined && dedicated.length < 32) {
    throw new Error("DeepSeek 用户隔离密钥长度不足");
  }
  return dedicated || env.JWT_SECRET;
}

/**
 * DeepSeek 的 user_id 只能是匿名调度标识，不能包含用户名、邮箱、项目名或会话正文。
 * HMAC 使相同部署中的用户/作用域稳定隔离，同时无法从标识反推出数据库用户 ID。
 */
export function deepSeekProviderUserId(userId: number, scope = "chat", secret = isolationSecret()): string {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error("DeepSeek 用户隔离标识需要有效的内部用户 ID");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(scope)) throw new Error("DeepSeek 用户隔离作用域不合法");
  if (secret.length < 32) throw new Error("DeepSeek 用户隔离密钥长度不足");
  const digest = createHmac("sha256", secret).update(`deepseek-user-id:v1:${scope}:${userId}`).digest("hex");
  const value = `u_${digest.slice(0, 40)}`;
  if (!PROVIDER_USER_ID_PATTERN.test(value)) throw new Error("DeepSeek 用户隔离标识生成失败");
  return value;
}
