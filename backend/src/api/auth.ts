import { SignJWT } from "jose";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { authSecurityEvents, localUsers } from "../db/schema.js";
import { env } from "../env.js";
import { noteSessionVersion } from "../lib/session-version.js";
import { oauthConfigured } from "../oauth.js";
import { authedQuery, publicQuery, router } from "../trpc.js";

export async function signToken(
  id: number,
  role: "user" | "admin" | "expert",
  name: string,
  sessionVersion = 1,
  authMethod: "local" | "oauth" = "local"
) {
  const secret = new TextEncoder().encode(env.JWT_SECRET);
  // sv = 签发时的会话版本。鉴权时与库中最新版本比对，实现「新登录顶掉旧设备」
  // am = 令牌允许出现的认证载体。没有这项绑定，本地 JWT 被塞进 OAuth Cookie 后会绕过 sv 校验。
  const claims = authMethod === "local"
    ? { role, name, sv: sessionVersion, am: "local" as const }
    : { role, name, am: "oauth" as const };
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(id))
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(secret);
}

export const authRouter = router({
  status: publicQuery.query(() => ({
    enabled: oauthConfigured(),
    provider: env.OAUTH_PROVIDER_NAME,
    startPath: "/auth/oauth/start"
  })),
  oauthMe: publicQuery.query(({ ctx }) => ({
    user: ctx.authMethod === "oauth" ? ctx.user : null
  })),
  me: authedQuery.query(({ ctx }) => ctx.user),
  logout: authedQuery.mutation(async ({ ctx }) => {
    // 清掉浏览器里的 JWT 并不等于退出：复制到其他位置的令牌仍能使用到 7 天后。
    // 本地账号退出时推进服务端会话版本，使这个登录批次签发的所有副本立即失效。
    if (ctx.authMethod === "local") {
      const expectedVersion = ctx.user.sessionVersion ?? 0;
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion <= 0) return { ok: true };
      const nextVersion = await db.transaction(async (tx) => {
        const updated = await tx.update(localUsers)
          .set({ sessionVersion: sql`${localUsers.sessionVersion} + 1` })
          .where(and(
            eq(localUsers.userId, ctx.user.id),
            eq(localUsers.sessionVersion, expectedVersion)
          ));
        const affectedRows = Array.isArray(updated)
          ? Number((updated[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
          : Number((updated as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
        // 并发双注销或更早批次的慢请求只能有一个获胜；旧请求不能踢掉随后新登录。
        if (affectedRows !== 1) return null;
        await tx.insert(authSecurityEvents).values({
          userId: ctx.user.id,
          eventType: "logout",
          outcome: "success",
          riskLevel: "low",
          reasonCodes: ["session_invalidated"],
          ipHash: ctx.clientAddressHash ?? undefined,
          requestId: ctx.requestId
        });
        return expectedVersion + 1;
      });
      if (nextVersion !== null) noteSessionVersion(ctx.user.id, nextVersion);
    }
    return { ok: true };
  })
});
