import type { VerificationPurpose } from "./verification-token.js";
import { createVerificationDeliveryService, resolveVerificationDeliveryProvider } from "./verification-delivery.js";

type DeliveryInput = {
  email: string;
  token: string;
  purpose: VerificationPurpose;
  expiresAt: Date;
};

export type AuthTokenDelivery = {
  delivered: boolean;
  /** 仅显式启用的非生产预览环境返回；生产环境永远不会出现。 */
  previewUrl?: string;
};

function actionUrl(input: DeliveryInput, isProduction: boolean) {
  const configured = process.env.AUTH_PUBLIC_BASE_URL || process.env.FRONTEND_URL;
  if (isProduction && !configured) return null;
  try {
    const base = new URL(configured || "http://localhost:5173");
    if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.hash) return null;
    if (isProduction && base.protocol !== "https:") return null;
    base.pathname = `${base.pathname.replace(/\/$/, "")}${input.purpose === "verify_email" ? "/verify-email" : input.purpose === "reset_password" ? "/reset-password" : "/verify-login"}`;
    base.search = "";
    base.searchParams.set("token", input.token);
    return base.toString();
  } catch {
    return null;
  }
}

/**
 * 一次性令牌交付边界：生产只允许交给配置好的 HTTPS webhook；令牌不写日志。
 * 没有供应商时返回 delivered=false，由业务层走管理员线下核验兜底。
 */
export async function deliverAuthToken(input: DeliveryInput): Promise<AuthTokenDelivery> {
  const isProduction = process.env.NODE_ENV === "production";
  const url = actionUrl(input, isProduction);
  if (!url) return { delivered: false };

  // 保留现有非生产预览能力作为兼容入口；它不属于 provider contract，生产永远不可用。
  if (
    !isProduction
    && process.env.AUTH_TOKEN_DELIVERY_MODE === "preview"
    && !process.env.AUTH_EMAIL_WEBHOOK_URL
    && !process.env.AUTH_EMAIL_WEBHOOK_SECRET
  ) {
    return { delivered: true, previewUrl: url };
  }

  const provider = resolveVerificationDeliveryProvider(process.env);
  const result = await createVerificationDeliveryService({
    provider,
    fingerprintSecret: process.env.AUTH_EMAIL_WEBHOOK_SECRET?.trim() || process.env.JWT_SECRET?.trim() || undefined
  }).deliver({
    channel: "email",
    recipient: input.email,
    token: input.token,
    purpose: input.purpose,
    expiresAt: input.expiresAt,
    actionUrl: url
  });
  return { delivered: result.delivered };
}
