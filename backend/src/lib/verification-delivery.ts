import { createHmac, randomBytes } from "node:crypto";
import type { VerificationPurpose } from "./verification-token.js";

export type VerificationDeliveryChannel = "email" | "sms";
export type VerificationDeliveryErrorCode =
  | "configuration"
  | "invalid_request"
  | "provider_rejected"
  | "rate_limited"
  | "timeout"
  | "provider_unavailable";

export type VerificationDeliveryInput = {
  channel: VerificationDeliveryChannel;
  recipient: string;
  token: string;
  purpose: VerificationPurpose;
  expiresAt: Date;
  /** 仅供 server-only provider 发送，不得进入回执、日志或审计。 */
  actionUrl?: string;
};

type ProviderDeliveryInput = VerificationDeliveryInput & {
  recipientId: string;
  messageId: string;
  acceptedAt: string;
};

type ProviderSendResult =
  | { accepted: true }
  | { accepted: false; errorCode: VerificationDeliveryErrorCode };

export interface VerificationDeliveryProvider {
  readonly alias: string;
  send(input: ProviderDeliveryInput): Promise<ProviderSendResult>;
}

export type VerificationDeliveryResult =
  | {
      delivered: true;
      providerAlias: string;
      recipientId: string;
      messageId: string;
      acceptedAt: string;
    }
  | {
      delivered: false;
      providerAlias: string;
      errorCode: VerificationDeliveryErrorCode;
    };

export type CapturedVerificationDelivery = {
  providerAlias: "capture";
  recipientId: string;
  messageId: string;
  channel: VerificationDeliveryChannel;
  purpose: VerificationPurpose;
  acceptedAt: string;
};

type RuntimeEnvironment = Readonly<Record<string, string | undefined>>;

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const ERROR_CODES = new Set<VerificationDeliveryErrorCode>([
  "configuration",
  "invalid_request",
  "provider_rejected",
  "rate_limited",
  "timeout",
  "provider_unavailable"
]);
const SAFE_ALIAS = /^[a-z][a-z0-9_-]{0,31}$/;
const runtimeFingerprintSecret = randomBytes(32);
const captureRecords: CapturedVerificationDelivery[] = [];

function safeAlias(alias: string) {
  return SAFE_ALIAS.test(alias) ? alias : "unavailable";
}

function safeErrorCode(value: unknown): VerificationDeliveryErrorCode {
  return typeof value === "string" && ERROR_CODES.has(value as VerificationDeliveryErrorCode)
    ? value as VerificationDeliveryErrorCode
    : "provider_unavailable";
}

function normalizedRecipient(channel: VerificationDeliveryChannel, recipient: string) {
  const normalized = channel === "email"
    ? recipient.trim().toLowerCase()
    : recipient.replace(/[^0-9+]/g, "");
  return normalized;
}

function fingerprint(secret: string | Buffer, namespace: string, value: string) {
  return createHmac("sha256", secret).update(namespace).update("\0").update(value).digest("hex").slice(0, 24);
}

export function createVerificationDeliveryService(options: {
  provider: VerificationDeliveryProvider;
  fingerprintSecret?: string | Buffer;
  now?: () => Date;
}) {
  const secret = options.fingerprintSecret ?? runtimeFingerprintSecret;
  const now = options.now ?? (() => new Date());

  return {
    async deliver(input: VerificationDeliveryInput): Promise<VerificationDeliveryResult> {
      const providerAlias = safeAlias(options.provider.alias);
      const recipient = normalizedRecipient(input.channel, input.recipient);
      if (!recipient || !input.token || !Number.isFinite(input.expiresAt.getTime())) {
        return { delivered: false, providerAlias, errorCode: "invalid_request" };
      }
      const recipientId = `rcpt_${fingerprint(secret, `recipient:${input.channel}`, recipient)}`;
      const messageId = `msg_${fingerprint(secret, "message", `${providerAlias}\0${recipientId}\0${input.purpose}\0${input.token}`)}`;
      const acceptedAt = now().toISOString();

      try {
        const result = await options.provider.send({ ...input, recipientId, messageId, acceptedAt });
        if (result.accepted === false) {
          return { delivered: false, providerAlias, errorCode: safeErrorCode(result.errorCode) };
        }
        return { delivered: true, providerAlias, recipientId, messageId, acceptedAt };
      } catch {
        // 上游异常正文可能包含 endpoint、key、收件人、令牌或 raw body，绝不向外传播。
        return { delivered: false, providerAlias, errorCode: "provider_unavailable" };
      }
    }
  };
}

function unavailableProvider(): VerificationDeliveryProvider {
  return {
    alias: "unavailable",
    async send() {
      return { accepted: false, errorCode: "configuration" };
    }
  };
}

export function createCaptureVerificationDeliveryProvider(options: {
  nodeEnv: string | undefined;
}): VerificationDeliveryProvider {
  return {
    alias: options.nodeEnv === "test" ? "capture" : "unavailable",
    async send(input) {
      if (options.nodeEnv !== "test" || process.env.NODE_ENV !== "test") {
        return { accepted: false, errorCode: "configuration" };
      }
      captureRecords.push(Object.freeze({
        providerAlias: "capture",
        recipientId: input.recipientId,
        messageId: input.messageId,
        channel: input.channel,
        purpose: input.purpose,
        acceptedAt: input.acceptedAt
      }));
      return { accepted: true };
    }
  };
}

function assertTestRuntime() {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("capture verification deliveries are available only in test runtime");
  }
}

export function readCapturedVerificationDeliveriesForTest(): CapturedVerificationDelivery[] {
  assertTestRuntime();
  return captureRecords.map((record) => ({ ...record }));
}

export function clearCapturedVerificationDeliveriesForTest() {
  assertTestRuntime();
  captureRecords.length = 0;
}

function webhookFailure(status: number): VerificationDeliveryErrorCode {
  if (status === 429) return "rate_limited";
  if ([400, 401, 403, 404, 409, 422].includes(status)) return "provider_rejected";
  return "provider_unavailable";
}

export function createWebhookVerificationDeliveryProvider(options: {
  endpoint: string;
  signatureSecret?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}): VerificationDeliveryProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    alias: "webhook",
    async send(input) {
      if (input.channel !== "email" || !input.actionUrl) {
        return { accepted: false, errorCode: "invalid_request" };
      }
      const payload = JSON.stringify({
        to: input.recipient,
        purpose: input.purpose,
        actionUrl: input.actionUrl,
        expiresAt: input.expiresAt.toISOString()
      });
      try {
        const response = await fetchImpl(options.endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(options.signatureSecret
              ? { "x-auth-delivery-signature": createHmac("sha256", options.signatureSecret).update(payload).digest("hex") }
              : {})
          },
          body: payload,
          signal: AbortSignal.timeout(options.timeoutMs ?? 8_000)
        });
        return response.ok
          ? { accepted: true }
          : { accepted: false, errorCode: webhookFailure(response.status) };
      } catch (error) {
        const name = error && typeof error === "object" && "name" in error ? String(error.name) : "";
        return { accepted: false, errorCode: name === "TimeoutError" || name === "AbortError" ? "timeout" : "provider_unavailable" };
      }
    }
  };
}

function validWebhookEndpoint(raw: string | undefined, nodeEnv: string | undefined) {
  if (!raw?.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.hash) return null;
    if (nodeEnv === "production" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * 严格解析 provider 配置。无效、冲突或生产 capture 均返回 fail-closed provider，
 * 不把配置内容放入异常或结果。
 */
export function resolveVerificationDeliveryProvider(
  runtimeEnv: RuntimeEnvironment,
  dependencies: { fetchImpl?: FetchLike } = {}
): VerificationDeliveryProvider {
  const nodeEnv = runtimeEnv.NODE_ENV ?? "development";
  if (!new Set(["development", "test", "production"]).has(nodeEnv)) return unavailableProvider();
  const rawMode = runtimeEnv.AUTH_TOKEN_DELIVERY_MODE?.trim() ?? "";
  if (!new Set(["", "disabled", "webhook", "capture", "preview"]).has(rawMode)) return unavailableProvider();

  if (rawMode === "capture") {
    return nodeEnv === "test"
      ? createCaptureVerificationDeliveryProvider({ nodeEnv })
      : unavailableProvider();
  }
  // preview 是旧的本地 API 预览能力，不是可外发 provider；生产及 provider 层均拒绝。
  if (rawMode === "preview") return unavailableProvider();

  const endpoint = validWebhookEndpoint(runtimeEnv.AUTH_EMAIL_WEBHOOK_URL, nodeEnv);
  if (rawMode === "disabled" || !endpoint) return unavailableProvider();
  return createWebhookVerificationDeliveryProvider({
    endpoint,
    signatureSecret: runtimeEnv.AUTH_EMAIL_WEBHOOK_SECRET?.trim() || undefined,
    fetchImpl: dependencies.fetchImpl
  });
}
