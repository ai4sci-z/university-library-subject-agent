import { promisify } from "node:util";
import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, isNull, like, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, authSecurityEvents, authVerificationTokens, expertApplications, experts, localUsers, userProfiles, users } from "../db/schema.js";
import { adminProcedure, authedProcedure, publicProcedure, router } from "../trpc.js";
import { notifyUser } from "../db/notify.js";
import { buildAuditRecord } from "../lib/audit.js";
import { signToken } from "./auth.js";
import { invalidateCurrentRole, noteSessionState, noteSessionVersion } from "../lib/session-version.js";
import { consumeRateLimit } from "../lib/distributed-rate-limit.js";
import { consumeVerificationToken, issueVerificationToken } from "../lib/verification-token.js";
import { deliverAuthToken } from "../lib/auth-token-delivery.js";

const scryptAsync = promisify(scrypt);
const LOGIN_MAX_FAILURES = Number(process.env.LOGIN_MAX_FAILURES) || 5;
const LOGIN_LOCK_MS = Number(process.env.LOGIN_LOCK_MS) || 10 * 60_000;
const DUMMY_PASSWORD_HASH = `${"0".repeat(32)}:${"0".repeat(128)}`;

const listUsersInput = z.object({
  keyword: z.string().trim().max(160).optional(),
  page: z.number().int().positive().default(1),
  pageSize: z.number().int().min(1).max(100).default(50)
}).default({ page: 1, pageSize: 50 });

const registrationBaseInput = z.object({
  username: z.string().min(2).max(80),
  displayName: z.string().min(1).max(80).optional(),
  password: z.string().min(8).max(128),
  email: z.string().email(),
  school: z.string().max(160).optional(),
  college: z.string().max(160).optional(),
  major: z.string().max(160).optional(),
  year: z.string().max(80).optional(),
  identity: z.enum(["student", "teacher", "researcher", "other"]).optional(),
  phone: z.string().regex(/^1\d{10}$/, "手机号需为11位数字").optional(),
  researchField: z.string().max(255).optional(),
  advisor: z.string().max(120).optional(),
  bio: z.string().optional()
});

const registrationInput = z.discriminatedUnion("registrationRole", [
  registrationBaseInput.extend({ registrationRole: z.literal("user") }),
  registrationBaseInput.extend({
    registrationRole: z.literal("expert"),
    expertApplication: z.object({
      title: z.string().trim().min(1).max(120),
      institution: z.string().trim().min(1).max(160),
      subject: z.string().trim().min(1).max(40),
      bio: z.string().trim().max(4_000).optional(),
      researchAreas: z.array(z.string().trim().min(1).max(120)).max(20).optional()
    })
  })
]);

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString("hex")}`;
}

async function verifyPassword(password: string, stored: string) {
  const [salt, encoded] = stored.split(":");
  if (!salt || !encoded) return false;
  const expected = Buffer.from(encoded, "hex");
  const actual = (await scryptAsync(password, salt, expected.length)) as Buffer;
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function identifierHash(username: string) {
  return createHash("sha256").update(username.trim().toLowerCase()).digest("hex");
}

async function recordLoginEvent(input: {
  userId?: number;
  outcome: "success" | "failure" | "locked";
  reason: string;
  username: string;
  riskLevel?: "low" | "medium" | "high";
  ipHash?: string | null;
}) {
  await db.insert(authSecurityEvents).values({
    userId: input.userId,
    eventType: "login",
    outcome: input.outcome,
    riskLevel: input.riskLevel ?? (input.outcome === "success" ? "low" : "medium"),
    reasonCodes: [input.reason],
    ipHash: input.ipHash ?? undefined,
    metadata: { identifierHash: identifierHash(input.username) }
  });
}

export const localAuthRouter = router({
  register: publicProcedure
    .input(registrationInput)
    .mutation(async ({ input, ctx }) => {
      const [existing] = await db
        .select({ id: localUsers.id })
        .from(localUsers)
        .where(or(eq(localUsers.username, input.username), eq(localUsers.email, input.email)))
        .limit(1);
      if (existing) throw new TRPCError({ code: "CONFLICT", message: "用户名或邮箱已被使用" });

      const passwordHash = await hashPassword(input.password);
      const result = await db.transaction(async (tx) => {
        const [userResult] = await tx.insert(users).values({
          name: input.displayName ?? input.username,
          email: input.email,
          role: "user"
        });
        const userId = Number(userResult.insertId);
        await tx.insert(localUsers).values({
          userId,
          username: input.username,
          displayName: input.displayName ?? input.username,
          email: input.email,
          role: "user",
          passwordHash,
          status: "pending_verification"
        });
        await tx.insert(userProfiles).values({
          userId,
          school: input.school,
          college: input.college,
          major: input.major,
          year: input.year,
          identity: input.identity,
          phone: input.phone,
          researchField: input.researchField,
          advisor: input.advisor,
          bio: input.bio
        });
        if (input.registrationRole === "expert") {
          await tx.insert(expertApplications).values({
            userId,
            name: input.displayName ?? input.username,
            title: input.expertApplication.title,
            institution: input.expertApplication.institution,
            subject: input.expertApplication.subject,
            bio: input.expertApplication.bio ?? input.bio,
            researchAreas: input.expertApplication.researchAreas
              ?? (input.researchField ? [input.researchField] : [input.expertApplication.subject]),
            email: input.email,
            phone: input.phone
          });
        }
        return { id: userId, name: input.displayName ?? input.username, role: "user" as const };
      });
      const issued = await issueVerificationToken({ userId: result.id, purpose: "verify_email", ttlMs: 24 * 60 * 60_000, createdIpHash: ctx.clientAddressHash ?? undefined });
      const delivery = await deliverAuthToken({ email: input.email, token: issued.token, purpose: "verify_email", expiresAt: issued.expiresAt });
      if (!delivery.delivered) {
        const admins = await db.select({ userId: localUsers.userId }).from(localUsers).where(eq(localUsers.role, "admin"));
        for (const admin of admins) await notifyUser(admin.userId, "新账号邮箱待人工核验", `账号「${input.username}」的邮箱交付通道不可用，请线下核验后在用户管理页确认。`, "security");
      }
      return {
        ok: true,
        requiresVerification: true,
        registrationRole: input.registrationRole,
        message: input.registrationRole === "expert"
          ? (delivery.delivered
              ? "专家账号申请已提交，请先查收验证邮件；学校审核通过后将开通专家身份。"
              : "专家账号申请已提交，邮箱与专家资料待学校管理员核验。")
          : (delivery.delivered ? "注册成功，请查收验证邮件后登录。" : "注册成功，邮箱待管理员核验。"),
        ...(delivery.previewUrl ? { verificationUrl: delivery.previewUrl } : {})
      };
    }),
  verifyEmail: publicProcedure.input(z.object({ token: z.string().min(20).max(512) })).mutation(async ({ input }) => {
    const consumed = await consumeVerificationToken({ token: input.token, purpose: "verify_email", onConsume: async (tx, userId) => {
      const [updated] = await tx.update(localUsers).set({ status: "active", emailVerifiedAt: new Date() }).where(and(eq(localUsers.userId, userId), eq(localUsers.status, "pending_verification")));
      if (!(updated as { affectedRows?: number }).affectedRows) throw new TRPCError({ code: "BAD_REQUEST", message: "账号已验证或不可用" });
      await tx.insert(authSecurityEvents).values({ userId, eventType: "email_verification", outcome: "success", riskLevel: "low", reasonCodes: ["token_verified"] });
    } });
    if (!consumed) throw new TRPCError({ code: "BAD_REQUEST", message: "验证链接无效或已过期" });
    return { ok: true, message: "邮箱验证成功，现在可以登录。" };
  }),
  resendVerification: publicProcedure.input(z.object({ username: z.string().min(2), email: z.string().email() })).mutation(async ({ input, ctx }) => {
    const decision = await consumeRateLimit(`verify-resend:${identifierHash(`${input.username}:${input.email}`)}`, 3, 30 * 60_000);
    if (!decision.allowed) return { ok: true, message: "如果信息匹配，我们会发送新的验证链接。" };
    const [account] = await db.select().from(localUsers).where(eq(localUsers.username, input.username)).limit(1);
    let previewUrl: string | undefined;
    if (account?.status === "pending_verification" && account.email.toLowerCase() === input.email.toLowerCase()) {
      const issued = await issueVerificationToken({ userId: account.userId, purpose: "verify_email", ttlMs: 24 * 60 * 60_000, createdIpHash: ctx.clientAddressHash ?? undefined });
      const delivery = await deliverAuthToken({ email: account.email, token: issued.token, purpose: "verify_email", expiresAt: issued.expiresAt });
      previewUrl = delivery.previewUrl;
    }
    return { ok: true, message: "如果信息匹配，我们会发送新的验证链接。", ...(previewUrl ? { verificationUrl: previewUrl } : {}) };
  }),
  resetPassword: publicProcedure
    .input(z.object({
      username: z.string().min(2),
      email: z.string().email()
    }))
    .mutation(async ({ input, ctx }) => {
      const decision = await consumeRateLimit(`password-reset:${identifierHash(`${input.username}:${input.email}`)}`, 3, 30 * 60_000);
      if (!decision.allowed) return { ok: true, message: "如果账号信息匹配，我们会发送密码重置链接。" };
      const [account] = await db.select().from(localUsers).where(eq(localUsers.username, input.username)).limit(1);
      let previewUrl: string | undefined;
      if (account && account.email.toLowerCase() === input.email.toLowerCase()) {
        const issued = await issueVerificationToken({ userId: account.userId, purpose: "reset_password", ttlMs: 30 * 60_000, createdIpHash: ctx.clientAddressHash ?? undefined });
        const delivery = await deliverAuthToken({ email: account.email, token: issued.token, purpose: "reset_password", expiresAt: issued.expiresAt });
        previewUrl = delivery.previewUrl;
        if (!delivery.delivered) {
          const admins = await db.select({ userId: localUsers.userId }).from(localUsers).where(eq(localUsers.role, "admin"));
          for (const admin of admins) await notifyUser(admin.userId, "密码重置申请待处理", `用户「${account.displayName}」（${account.username}）申请重置密码，请线下核实后执行管理员重置。`, "security");
        }
      }
      return { ok: true, message: "如果账号信息匹配，我们会发送密码重置链接。", ...(previewUrl ? { resetUrl: previewUrl } : {}) };
    }),
  confirmPasswordReset: publicProcedure.input(z.object({ token: z.string().min(20).max(512), newPassword: z.string().min(8).max(128) })).mutation(async ({ input }) => {
    const passwordHash = await hashPassword(input.newPassword);
    let nextVersion: number | null = null;
    let resetUserId: number | null = null;
    const consumed = await consumeVerificationToken({ token: input.token, purpose: "reset_password", onConsume: async (tx, userId) => {
      const [account] = await tx.select().from(localUsers).where(eq(localUsers.userId, userId)).for("update").limit(1);
      if (!account || account.status === "disabled") throw new TRPCError({ code: "BAD_REQUEST", message: "无法重置此账号" });
      resetUserId = account.userId;
      await tx.update(localUsers).set({ passwordHash, passwordChangedAt: new Date(), sessionVersion: sql`${localUsers.sessionVersion} + 1`, failedLoginCount: 0, lastFailedLoginAt: null, lockedUntil: null, status: account.status === "temporarily_locked" ? "active" : account.status }).where(eq(localUsers.id, account.id));
      const [fresh] = await tx.select({ version: localUsers.sessionVersion }).from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
      if (!fresh) throw new TRPCError({ code: "BAD_REQUEST", message: "无法重置此账号" });
      nextVersion = fresh.version;
      await tx.insert(authSecurityEvents).values({ userId: account.userId, eventType: "password_reset", outcome: "success", riskLevel: "medium", reasonCodes: ["token_verified", "sessions_invalidated"] });
    } });
    if (!consumed) throw new TRPCError({ code: "BAD_REQUEST", message: "重置链接无效或已过期" });
    if (resetUserId && nextVersion) noteSessionVersion(resetUserId, nextVersion);
    return { ok: true, message: "密码已重置，请使用新密码登录。" };
  }),

  // 管理员代重置：生成临时密码并把该用户所有设备踢下线
  adminResetPassword: adminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      // 临时密码：满足复杂度要求，管理员线下告知用户，用户登录后自行修改
      // 密码学安全随机源：Math.random 可被预测，临时密码必须用 crypto
      const tempPassword = `Tmp${randomBytes(4).toString("hex")}!${randomInt(10, 99)}`;
      const passwordHash = await hashPassword(tempPassword);
      let nextVersion: number | null = null;
      await db.transaction(async (tx) => {
        const [account] = await tx.select().from(localUsers).where(eq(localUsers.userId, input.userId)).for("update").limit(1);
        if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "用户不存在" });
        await tx.update(localUsers)
          .set({ passwordHash, passwordChangedAt: new Date(), sessionVersion: sql`${localUsers.sessionVersion} + 1` })
          .where(eq(localUsers.id, account.id));
        const [fresh] = await tx.select({ version: localUsers.sessionVersion }).from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
        if (!fresh) throw new TRPCError({ code: "NOT_FOUND", message: "用户不存在" });
        nextVersion = fresh.version;
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user, context: ctx, action: "user.password.admin_reset", targetType: "user", targetId: account.userId,
          before: { sessionVersion: account.sessionVersion }, after: { sessionVersion: fresh.version, sessionsInvalidated: true }
        }));
      });
      if (nextVersion === null) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "密码重置失败" });
      noteSessionVersion(input.userId, nextVersion);   // 旧设备立即失效
      await notifyUser(input.userId, "账号密码已由管理员重置", "你的登录密码已由管理员重置，请向管理员获取临时密码并尽快登录修改。", "security");
      return { ok: true, tempPassword };
    }),
  login: publicProcedure
    .input(z.object({
      username: z.string().min(1),
      password: z.string().min(1),
      expectedRole: z.enum(["user", "expert", "admin"])
    }))
    .mutation(async ({ input, ctx }) => {
      const windowMs = Number(process.env.LOGIN_RATE_WINDOW_MS) || 10 * 60_000;
      const checks = [
        consumeRateLimit(`login:account:${identifierHash(input.username)}`, Number(process.env.LOGIN_RATE_ACCOUNT_MAX) || 10, windowMs),
        ...(ctx.clientAddressHash
          ? [consumeRateLimit(`login:ip:${ctx.clientAddressHash}`, Number(process.env.LOGIN_RATE_IP_MAX) || 30, windowMs)]
          : [])
      ];
      const decisions = await Promise.all(checks);
      const rejected = decisions.find((decision) => !decision.allowed);
      if (rejected) {
        await recordLoginEvent({ outcome: "locked", reason: "distributed_rate_limit", username: input.username, riskLevel: "high", ipHash: ctx.clientAddressHash });
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `登录请求过于频繁，请 ${Math.max(1, Math.ceil(rejected.retryAfterSeconds / 60))} 分钟后再试。`
        });
      }
      let [account] = await db.select().from(localUsers).where(eq(localUsers.username, input.username)).limit(1);
      const now = new Date();

      // 锁定状态必须以数据库为准，确保进程重启和多实例部署时策略仍一致。
      if (account?.status === "temporarily_locked") {
        if (account.lockedUntil && account.lockedUntil.getTime() > now.getTime()) {
          await recordLoginEvent({ userId: account.userId, outcome: "locked", reason: "account_locked", username: input.username, riskLevel: "high", ipHash: ctx.clientAddressHash });
          const remainingMinutes = Math.max(1, Math.ceil((account.lockedUntil.getTime() - now.getTime()) / 60_000));
          throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: `登录失败次数过多，请 ${remainingMinutes} 分钟后再试。` });
        }
        await db.update(localUsers).set({ status: "active", failedLoginCount: 0, lastFailedLoginAt: null, lockedUntil: null })
          .where(eq(localUsers.id, account.id));
        account = { ...account, status: "active", failedLoginCount: 0, lastFailedLoginAt: null, lockedUntil: null };
      }

      // 不存在的账号也执行同等成本的 scrypt，降低通过响应时间枚举账号的风险。
      const passwordMatches = await verifyPassword(input.password, account?.passwordHash ?? DUMMY_PASSWORD_HASH);
      if (account?.status === "pending_verification" && passwordMatches) {
        throw new TRPCError({ code: "FORBIDDEN", message: "邮箱尚未验证，请先完成验证。" });
      }
      if (!account || account.status !== "active" || !passwordMatches) {
        if (account && account.status === "active") {
          await db.update(localUsers).set({
            failedLoginCount: sql`${localUsers.failedLoginCount} + 1`,
            lastFailedLoginAt: now
          }).where(eq(localUsers.id, account.id));
          const [failedState] = await db.select({ count: localUsers.failedLoginCount })
            .from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
          await recordLoginEvent({ userId: account.userId, outcome: "failure", reason: "invalid_credentials", username: input.username, ipHash: ctx.clientAddressHash });
          if ((failedState?.count ?? 0) >= LOGIN_MAX_FAILURES) {
            await db.update(localUsers).set({
              status: "temporarily_locked",
              lockedUntil: new Date(now.getTime() + LOGIN_LOCK_MS),
              sessionVersion: sql`${localUsers.sessionVersion} + 1`
            })
              .where(eq(localUsers.id, account.id));
            const [lockedAccount] = await db.select({ version: localUsers.sessionVersion })
              .from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
            if (lockedAccount) noteSessionState(account.userId, lockedAccount.version, "temporarily_locked");
            await recordLoginEvent({ userId: account.userId, outcome: "locked", reason: "failure_threshold_reached", username: input.username, riskLevel: "high", ipHash: ctx.clientAddressHash });
          }
        } else {
          await recordLoginEvent({ userId: account?.userId, outcome: "failure", reason: "invalid_credentials", username: input.username, ipHash: ctx.clientAddressHash });
        }
        throw new TRPCError({ code: "UNAUTHORIZED", message: "用户名或密码错误" });
      }
      // 待审核申请人仍然是普通用户：允许从普通用户入口登录，才能在
      // 个人中心查看申请状态和审核说明；只有专家入口需要继续拒绝。
      const [pendingExpertApplication] = input.expectedRole === "expert" && account.role === "user"
        ? await db.select({ id: expertApplications.id }).from(expertApplications).where(and(
            eq(expertApplications.userId, account.userId),
            or(eq(expertApplications.status, "pending"), eq(expertApplications.status, "reviewing"))
          )).limit(1)
        : [];
      if (pendingExpertApplication) {
        await recordLoginEvent({
          userId: account.userId,
          outcome: "failure",
          reason: "expert_registration_pending",
          username: input.username,
          riskLevel: "low",
          ipHash: ctx.clientAddressHash
        });
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "专家账号资料正在等待学校审核，审核通过后请从专家入口登录。"
        });
      }
      // 三个入口不是视觉标签：必须在服务端与数据库当前角色精确匹配。
      // 角色不匹配发生在密码校验之后，既不向陌生人泄露账号角色，也绝不签发会话。
      if (account.role !== input.expectedRole) {
        await recordLoginEvent({
          userId: account.userId,
          outcome: "failure",
          reason: "role_entry_mismatch",
          username: input.username,
          riskLevel: "medium",
          ipHash: ctx.clientAddressHash
        });
        const expectedLabel = account.role === "admin" ? "管理员" : account.role === "expert" ? "专家" : "普通用户";
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `登录入口与账号身份不匹配，请从${expectedLabel}入口登录。`
        });
      }
      // 最近一次成功登录地址与本次不同，且本次有可信来源地址哈希时，触发邮件二次验证。
      // 只比较不可逆哈希，不保存原始 IP。首次登录或代理未提供地址时不误判。
      const [lastSuccessfulLogin] = ctx.clientAddressHash ? await db.select({ ipHash: authSecurityEvents.ipHash })
        .from(authSecurityEvents)
        .where(and(eq(authSecurityEvents.userId, account.userId), eq(authSecurityEvents.eventType, "login"), eq(authSecurityEvents.outcome, "success")))
        .orderBy(desc(authSecurityEvents.createdAt)).limit(1) : [];
      if (ctx.clientAddressHash && lastSuccessfulLogin?.ipHash && lastSuccessfulLogin.ipHash !== ctx.clientAddressHash) {
        const riskLimit = await consumeRateLimit(`risky-login:${account.userId}`, 3, 30 * 60_000);
        if (!riskLimit.allowed) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "二次验证请求过于频繁，请稍后再试。" });
        const issued = await issueVerificationToken({ userId: account.userId, purpose: "risky_login", ttlMs: 10 * 60_000, createdIpHash: ctx.clientAddressHash });
        const delivery = await deliverAuthToken({ email: account.email, token: issued.token, purpose: "risky_login", expiresAt: issued.expiresAt });
        if (delivery.delivered) {
          await db.insert(authSecurityEvents).values({ userId: account.userId, eventType: "risky_login", outcome: "challenge", riskLevel: "high", reasonCodes: ["new_client_address", "step_up_required"], ipHash: ctx.clientAddressHash });
          return { ok: true, requiresRiskVerification: true as const, message: "检测到新的登录地点，请完成邮件二次验证。", ...(delivery.previewUrl ? { verificationUrl: delivery.previewUrl } : {}) };
        }
        // 未配置邮件供应商时不把合法用户永久锁死；显式记录高风险降级，供安全审计追踪。
        await db.insert(authSecurityEvents).values({ userId: account.userId, eventType: "risky_login", outcome: "degraded", riskLevel: "high", reasonCodes: ["new_client_address", "delivery_unavailable"], ipHash: ctx.clientAddressHash });
      }
      // 单设备登录：登录即把会话版本 +1。之前所有设备的 JWT 版本立刻落后，
      // 它们的下一个请求会收到「已在其他设备登录」并被前端送回登录页——微信式互踢。
      // 原子自增：两个并发登录若都读旧值再 +1 写回，会算出相同版本、两个 token 同时有效，
      // 单设备语义被破坏。让数据库自增再读回，并发时版本必然不同。
      const nextVersion = await db.transaction(async (tx) => {
        await tx.update(localUsers)
          .set({
            lastLoginAt: now,
            sessionVersion: sql`${localUsers.sessionVersion} + 1`,
            status: "active",
            failedLoginCount: 0,
            lastFailedLoginAt: null,
            lockedUntil: null
          })
          .where(eq(localUsers.id, account.id));
        const [fresh] = await tx.select({ version: localUsers.sessionVersion })
          .from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
        if (!fresh) throw new TRPCError({ code: "UNAUTHORIZED", message: "用户名或密码错误" });
        await tx.update(users).set({ lastSignInAt: new Date() }).where(eq(users.id, account.userId));
        await tx.insert(authSecurityEvents).values({
          userId: account.userId, eventType: "login", outcome: "success", riskLevel: "low",
          reasonCodes: ["password_verified"], ipHash: ctx.clientAddressHash ?? undefined,
          metadata: { identifierHash: identifierHash(input.username) }
        });
        return fresh.version;
      });
      noteSessionVersion(account.userId, nextVersion);   // 新设备立即生效，不等缓存过期
      return {
        ok: true,
        user: { id: account.userId, name: account.displayName, role: account.role },
        token: await signToken(account.userId, account.role, account.displayName, nextVersion)
      };
    }),
  completeRiskyLogin: publicProcedure.input(z.object({ token: z.string().min(20).max(512) })).mutation(async ({ input, ctx }) => {
    // 挑战链接只能在发起本次异地登录的客户端使用。邮件被转发或链接泄露时，
    // 其他地址即使拿到明文令牌也不能借此建立会话。
    const [challenge] = await db.select({ createdIpHash: authVerificationTokens.createdIpHash })
      .from(authVerificationTokens)
      .where(and(
        eq(authVerificationTokens.tokenHash, createHash("sha256").update(input.token).digest("hex")),
        eq(authVerificationTokens.purpose, "risky_login")
      ))
      .limit(1);
    if (!challenge || !ctx.clientAddressHash || challenge.createdIpHash !== ctx.clientAddressHash) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "二次验证链接无效或已过期" });
    }
    let verifiedAccount: typeof localUsers.$inferSelect | null = null;
    let nextVersion: number | null = null;
    const consumed = await consumeVerificationToken({ token: input.token, purpose: "risky_login", onConsume: async (tx, userId) => {
      const [account] = await tx.select().from(localUsers).where(and(eq(localUsers.userId, userId), eq(localUsers.status, "active"))).limit(1);
      if (!account) throw new TRPCError({ code: "BAD_REQUEST", message: "账号不可用" });
      await tx.update(localUsers).set({ lastLoginAt: new Date(), sessionVersion: sql`${localUsers.sessionVersion} + 1`, failedLoginCount: 0, lastFailedLoginAt: null, lockedUntil: null }).where(eq(localUsers.id, account.id));
      const [fresh] = await tx.select().from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
      if (!fresh) throw new TRPCError({ code: "BAD_REQUEST", message: "账号不可用" });
      verifiedAccount = fresh;
      nextVersion = fresh.sessionVersion;
      await tx.update(users).set({ lastSignInAt: new Date() }).where(eq(users.id, userId));
      await tx.insert(authSecurityEvents).values({ userId, eventType: "login", outcome: "success", riskLevel: "medium", reasonCodes: ["risky_login_token_verified"], ipHash: ctx.clientAddressHash ?? undefined });
    } });
    if (!consumed || !verifiedAccount || !nextVersion) throw new TRPCError({ code: "BAD_REQUEST", message: "二次验证链接无效或已过期" });
    const account = verifiedAccount as typeof localUsers.$inferSelect;
    noteSessionVersion(account.userId, nextVersion);
    return { ok: true, user: { id: account.userId, name: account.displayName, role: account.role }, token: await signToken(account.userId, account.role, account.displayName, nextVersion) };
  }),
  currentUser: authedProcedure.query(({ ctx }) => ctx.user),
  profile: authedProcedure.query(async ({ ctx }) => {
    const [profile] = await db.select().from(userProfiles).where(eq(userProfiles.userId, ctx.user.id)).limit(1);
    return { user: ctx.user, profile: profile ?? null };
  }),
  updateProfile: authedProcedure.input(z.object({
    school: z.string().max(160).optional(),
    college: z.string().max(160).optional(),
    major: z.string().max(160).optional(),
    year: z.string().max(80).optional(),
    identity: z.enum(["student", "teacher", "researcher", "other"]).optional(),
    phone: z.string().regex(/^1\d{10}$/, "手机号需为11位数字").optional(),
    researchField: z.string().max(255).optional(),
    advisor: z.string().max(120).optional(),
    bio: z.string().optional()
  })).mutation(async ({ input, ctx }) => {
    const [existing] = await db.select({ id: userProfiles.id }).from(userProfiles).where(eq(userProfiles.userId, ctx.user.id)).limit(1);
    if (existing) {
      await db.update(userProfiles).set(input).where(eq(userProfiles.id, existing.id));
      return { ok: true, id: existing.id };
    }
    const [result] = await db.insert(userProfiles).values({ userId: ctx.user.id, ...input });
    return { ok: true, id: Number(result.insertId) };
  }),
  listUsers: adminProcedure.input(listUsersInput).query(async ({ input }) => {
    // 账号有两种来源：本地注册（users + local_users 各一行）和 OAuth 登录（只有 users 行）。
    // 原来只查 local_users，OAuth 用户在管理端完全隐身。改为以 users 为主表左连本地账号，
    // 两类用户都能列出；但重置密码、改本地角色都依赖 local_users 行，
    // 所以带上 source 字段让前端对 OAuth 账号禁用这些操作，而不是点了报错。
    const keyword = input.keyword?.trim();
    const where = keyword
      ? or(
        like(users.name, `%${keyword}%`),
        like(users.email, `%${keyword}%`),
        like(localUsers.username, `%${keyword}%`),
        like(localUsers.displayName, `%${keyword}%`),
        like(localUsers.email, `%${keyword}%`)
      )
      : undefined;
    const [rows, totalRows] = await Promise.all([
      db
        .select({
          userId: users.id,
          name: users.name,
          oauthEmail: users.email,
          oauthRole: users.role,
          lastSignInAt: users.lastSignInAt,
          createdAt: users.createdAt,
          localId: localUsers.id,
          username: localUsers.username,
          displayName: localUsers.displayName,
          localEmail: localUsers.email,
          localRole: localUsers.role,
          localStatus: localUsers.status,
          emailVerifiedAt: localUsers.emailVerifiedAt,
          lastLoginAt: localUsers.lastLoginAt
        })
        .from(users)
        .leftJoin(localUsers, eq(localUsers.userId, users.id))
        .where(where)
        .orderBy(desc(users.createdAt), desc(users.id))
        .limit(input.pageSize)
        .offset((input.page - 1) * input.pageSize),
      db
        .select({ value: count() })
        .from(users)
        .leftJoin(localUsers, eq(localUsers.userId, users.id))
        .where(where)
    ]);
    return {
      items: rows.map((row) => ({
        // userId 在两类账号里都唯一，统一用它做行标识，避免本地表主键与 users 主键混用
        id: row.userId,
        userId: row.userId,
        username: row.username,
        displayName: row.displayName ?? row.name,
        email: row.localEmail ?? row.oauthEmail,
        role: row.localRole ?? row.oauthRole,
        lastLoginAt: row.lastLoginAt ?? row.lastSignInAt,
        createdAt: row.createdAt,
        source: (row.localId ? "local" : "oauth") as "local" | "oauth",
        status: row.localStatus,
        emailVerifiedAt: row.emailVerifiedAt
      })),
      page: input.page,
      pageSize: input.pageSize,
      total: totalRows[0]?.value ?? 0
    };
  }),
  adminVerifyEmail: adminProcedure.input(z.object({ userId: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const [account] = await db.select().from(localUsers).where(eq(localUsers.userId, input.userId)).limit(1);
    if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "本地账号不存在" });
    if (account.status !== "pending_verification") throw new TRPCError({ code: "BAD_REQUEST", message: "该账号不处于待验证状态" });
    const verifiedAt = new Date();
    await db.transaction(async (tx) => {
      const [updated] = await tx.update(localUsers).set({ status: "active", emailVerifiedAt: verifiedAt })
        .where(and(eq(localUsers.id, account.id), eq(localUsers.status, "pending_verification")));
      if (!(updated as { affectedRows?: number }).affectedRows) {
        throw new TRPCError({ code: "CONFLICT", message: "账号状态已变化，请刷新后重试" });
      }
      await tx.update(authVerificationTokens).set({ consumedAt: verifiedAt }).where(and(eq(authVerificationTokens.userId, input.userId), eq(authVerificationTokens.purpose, "verify_email")));
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "user.email.verify", targetType: "user", targetId: input.userId, before: { status: account.status, emailVerifiedAt: account.emailVerifiedAt }, after: { status: "active", emailVerifiedAt: verifiedAt, method: "admin_offline_verification" } }));
      await tx.insert(authSecurityEvents).values({ userId: input.userId, eventType: "email_verification", outcome: "success", riskLevel: "medium", reasonCodes: ["admin_offline_verification"], metadata: { adminUserId: ctx.user.id } });
    });
    await notifyUser(input.userId, "邮箱已完成核验", "管理员已完成邮箱核验，你现在可以登录。", "security");
    return { ok: true };
  }),
  setStatus: adminProcedure
    .input(z.object({
      userId: z.number().int().positive(),
      status: z.enum(["active", "disabled"])
    }).strict())
    .mutation(async ({ input, ctx }) => {
      if (input.userId === ctx.user.id && input.status === "disabled") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "不能停用当前登录管理员自己的账号" });
      }

      let nextVersion: number | null = null;
      let changed = false;
      await db.transaction(async (tx) => {
        const [account] = await tx.select({
          id: localUsers.id,
          userId: localUsers.userId,
          status: localUsers.status,
          sessionVersion: localUsers.sessionVersion
        }).from(localUsers).where(eq(localUsers.userId, input.userId)).for("update").limit(1);
        if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "本地账号不存在，OAuth账号不能在此处启停" });
        if (input.status === "active" && account.status === "pending_verification") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "账号尚未完成邮箱核验，不能直接启用" });
        }
        if (account.status === input.status) {
          nextVersion = account.sessionVersion;
          return;
        }

        const now = new Date();
        if (input.status === "active") {
          await tx.update(localUsers).set({
            status: "active",
            failedLoginCount: 0,
            lastFailedLoginAt: null,
            lockedUntil: null,
            sessionVersion: sql`${localUsers.sessionVersion} + 1`
          }).where(eq(localUsers.id, account.id));
        } else {
          await tx.update(localUsers).set({
            status: "disabled",
            sessionVersion: sql`${localUsers.sessionVersion} + 1`
          }).where(eq(localUsers.id, account.id));
        }
        const [fresh] = await tx.select({ version: localUsers.sessionVersion, status: localUsers.status })
          .from(localUsers).where(eq(localUsers.id, account.id)).limit(1);
        if (!fresh) throw new TRPCError({ code: "NOT_FOUND", message: "本地账号不存在" });
        nextVersion = fresh.version;
        changed = true;
        await tx.update(authVerificationTokens).set({ consumedAt: now }).where(and(
          eq(authVerificationTokens.userId, input.userId),
          isNull(authVerificationTokens.consumedAt)
        ));
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user,
          context: ctx,
          action: "user.status.update",
          targetType: "user",
          targetId: input.userId,
          before: { status: account.status },
          after: { status: fresh.status, sessionsInvalidated: true }
        }));
      });

      if (nextVersion !== null) noteSessionState(input.userId, nextVersion, input.status);
      if (changed) {
        const label = input.status === "active" ? "启用" : "停用";
        await notifyUser(input.userId, `账号已${label}`, input.status === "active" ? "管理员已重新启用你的账号。" : "管理员已停用你的账号，当前登录会话已失效。", "security");
      }
      return { ok: true, userId: input.userId, status: input.status };
    }),
  setRole: adminProcedure
    .input(z.discriminatedUnion("role", [
      z.object({ userId: z.number().int().positive(), role: z.literal("user") }),
      z.object({ userId: z.number().int().positive(), role: z.literal("admin") }),
      z.object({
        userId: z.number().int().positive(),
        role: z.literal("expert"),
        expertProfile: z.object({
          title: z.string().trim().min(1).max(255),
          institution: z.string().trim().min(1).max(255),
          subject: z.string().trim().min(1).max(80)
        }).optional()
      })
    ]))
    .mutation(async ({ input, ctx }) => {
      if (input.userId === ctx.user.id && input.role !== "admin") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "不能取消当前登录管理员自己的管理权限" });
      }
      // 角色固化在 JWT 里，7 天有效期内旧令牌仍按旧角色放行——
      // 降权必须立刻生效，否则被撤销的管理员还能继续用管理端一星期。
      // 做法：改角色的同时会话版本 +1，复用单设备互踢机制强制其所有设备重新登录。
      let nextVersion: number | null = null;
      await db.transaction(async (tx) => {
        // 与登录路径保持 local_users → users 的加锁顺序，避免角色修改和并发登录互相死锁。
        const [target] = await tx.select({ id: localUsers.id, sessionVersion: localUsers.sessionVersion, role: localUsers.role })
          .from(localUsers).where(eq(localUsers.userId, input.userId)).for("update").limit(1);
        const [user] = await tx.select({ id: users.id, name: users.name, role: users.role }).from(users).where(eq(users.id, input.userId)).for("update").limit(1);
        if (!user) throw new TRPCError({ code: "NOT_FOUND", message: "用户不存在" });
        const [pendingApplication] = await tx.select({
          id: expertApplications.id,
          title: expertApplications.title,
          institution: expertApplications.institution,
          subject: expertApplications.subject,
          bio: expertApplications.bio,
          researchAreas: expertApplications.researchAreas,
          email: expertApplications.email,
          phone: expertApplications.phone
        }).from(expertApplications).where(and(
          eq(expertApplications.userId, input.userId),
          eq(expertApplications.status, "pending")
        )).for("update").limit(1);
        const [profile] = await tx.select({
          id: experts.id,
          title: experts.title,
          institution: experts.institution,
          subject: experts.subject,
          active: experts.isActive,
          verified: experts.verified
        }).from(experts).where(eq(experts.userId, input.userId)).for("update").limit(1);

        if (input.role === "expert") {
          const source = input.expertProfile
            ? {
                title: input.expertProfile.title,
                institution: input.expertProfile.institution,
                subject: input.expertProfile.subject,
                bio: undefined,
                researchAreas: [input.expertProfile.subject],
                email: undefined,
                phone: undefined
              }
            : pendingApplication
              ? {
                  title: pendingApplication.title,
                  institution: pendingApplication.institution,
                  subject: pendingApplication.subject,
                  bio: pendingApplication.bio ?? undefined,
                  researchAreas: Array.isArray(pendingApplication.researchAreas)
                    ? pendingApplication.researchAreas
                    : [pendingApplication.subject],
                  email: pendingApplication.email,
                  phone: pendingApplication.phone ?? undefined
                }
              : null;
          if (!profile && source === null) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "首次设为专家时必须填写职称、机构和学科"
            });
          }
          if (profile) {
            const expertUpdate = source
              ? {
                  title: source.title,
                  institution: source.institution,
                  subject: source.subject,
                  researchAreas: source.researchAreas,
                  verified: true,
                  isActive: true
                }
              : { verified: true, isActive: true };
            await tx.update(experts).set(expertUpdate).where(eq(experts.id, profile.id));
          } else if (source) {
            await tx.insert(experts).values({
              userId: input.userId,
              name: user.name,
              title: source.title,
              institution: source.institution,
              subject: source.subject,
              bio: source.bio,
              researchAreas: source.researchAreas,
              email: source.email,
              phone: source.phone,
              verified: true,
              isActive: true
            });
          }
          if (pendingApplication) {
            await tx.update(expertApplications).set({
              status: "approved",
              reviewedBy: ctx.user.id,
              adminNotes: "管理员在用户管理中直接授予专家角色"
            }).where(eq(expertApplications.id, pendingApplication.id));
          }
        } else if (profile && (profile.active || profile.verified)) {
          await tx.update(experts).set({ isActive: false, verified: false }).where(eq(experts.id, profile.id));
        }
        if ((input.role === "admin" || input.role === "user") && pendingApplication) {
          await tx.update(expertApplications).set({
            status: "rejected",
            reviewedBy: ctx.user.id,
            adminNotes: input.role === "admin"
              ? "账号已由管理员调整为管理员角色，专家注册申请自动终止"
              : "管理员已将账号明确调整为普通用户，专家注册申请自动终止"
          }).where(eq(expertApplications.id, pendingApplication.id));
        }

        await tx.update(users).set({ role: input.role }).where(eq(users.id, input.userId));
        if (target) {
          await tx.update(localUsers).set({ role: input.role, sessionVersion: sql`${localUsers.sessionVersion} + 1` }).where(eq(localUsers.id, target.id));
          const [fresh] = await tx.select({ version: localUsers.sessionVersion }).from(localUsers).where(eq(localUsers.id, target.id)).limit(1);
          if (!fresh) throw new TRPCError({ code: "NOT_FOUND", message: "用户不存在" });
          nextVersion = fresh.version;
        }
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user,
          context: ctx,
          action: "user.role.update",
          targetType: "user",
          targetId: input.userId,
          before: { role: user.role, expertProfileActive: profile?.active ?? null, expertProfileVerified: profile?.verified ?? null },
          after: {
            role: input.role,
            sessionInvalidated: Boolean(target),
            expertProfileActive: input.role === "expert",
            expertProfileVerified: input.role === "expert"
          }
        }));
        // 角色转换必须同时作废尚未消费的异地登录挑战。否则用户可能从旧角色入口
        // 发起挑战，管理员改角后再用旧链接建立不符合入口契约的新会话。
        await tx.update(authVerificationTokens).set({ consumedAt: new Date() }).where(and(
          eq(authVerificationTokens.userId, input.userId),
          eq(authVerificationTokens.purpose, "risky_login"),
          isNull(authVerificationTokens.consumedAt)
        ));
      });
      invalidateCurrentRole(input.userId);
      if (nextVersion !== null) noteSessionVersion(input.userId, nextVersion);
      const roleLabel = input.role === "admin" ? "管理员" : input.role === "expert" ? "专家" : "普通用户";
      await notifyUser(input.userId, "账号角色已变更", `你的账号角色已调整为「${roleLabel}」，需要重新登录后生效。`, "security");
      return { ok: true, userId: input.userId, role: input.role };
    })
});
