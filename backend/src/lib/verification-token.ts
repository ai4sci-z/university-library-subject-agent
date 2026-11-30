import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, lt } from "drizzle-orm";
import { db } from "../db/client.js";
import { authVerificationTokens } from "../db/schema.js";

export type VerificationPurpose = "verify_email" | "reset_password" | "risky_login";

export function hashVerificationToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/** 签发一次性令牌；数据库只保存 SHA-256，返回的明文只在本次调用中出现。 */
export async function issueVerificationToken(input: {
  userId: number;
  purpose: VerificationPurpose;
  ttlMs: number;
  createdIpHash?: string;
}) {
  if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
    throw new RangeError("ttlMs 必须是正数");
  }
  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashVerificationToken(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + input.ttlMs);

  await db.transaction(async (tx) => {
    // 同一用户同一用途只保留最后签发的一枚有效令牌。
    await tx.update(authVerificationTokens).set({ consumedAt: now }).where(and(
      eq(authVerificationTokens.userId, input.userId),
      eq(authVerificationTokens.purpose, input.purpose),
      isNull(authVerificationTokens.consumedAt),
      gt(authVerificationTokens.expiresAt, now)
    ));
    await tx.insert(authVerificationTokens).values({
      userId: input.userId,
      purpose: input.purpose,
      tokenHash,
      expiresAt,
      createdIpHash: input.createdIpHash
    });
  });

  return { token, expiresAt };
}

/** 原子消费令牌；并发请求中只有一个能把 consumed_at 从 NULL 改为当前时间。 */
export async function consumeVerificationToken(input: {
  token: string;
  purpose: VerificationPurpose;
  maxAttempts?: number;
  onConsume?: (tx: any, userId: number) => Promise<void>;
}) {
  const tokenHash = hashVerificationToken(input.token);
  const now = new Date();
  const maxAttempts = input.maxAttempts ?? 5;
  return db.transaction(async (tx) => {
    const [result] = await tx.update(authVerificationTokens)
      .set({ consumedAt: now })
      .where(and(
        eq(authVerificationTokens.tokenHash, tokenHash),
        eq(authVerificationTokens.purpose, input.purpose),
        isNull(authVerificationTokens.consumedAt),
        gt(authVerificationTokens.expiresAt, now),
        lt(authVerificationTokens.attempts, maxAttempts)
      ));
    if (!(result as { affectedRows?: number }).affectedRows) return null;
    const [consumed] = await tx.select({ id: authVerificationTokens.id, userId: authVerificationTokens.userId, purpose: authVerificationTokens.purpose, consumedAt: authVerificationTokens.consumedAt })
      .from(authVerificationTokens).where(eq(authVerificationTokens.tokenHash, tokenHash)).limit(1);
    if (!consumed) return null;
    await input.onConsume?.(tx, consumed.userId);
    return consumed;
  });
}
