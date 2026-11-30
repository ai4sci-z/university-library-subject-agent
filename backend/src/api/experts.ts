import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, isNotNull, like, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, chatMessages, experts, localUsers, users } from "../db/schema.js";
import { notifyUser } from "../db/notify.js";
import { adminProcedure, authedProcedure, expertProcedure, publicProcedure, router } from "../trpc.js";
import { buildAuditRecord } from "../lib/audit.js";
import { activeVerifiedExpertIdentityWhere, lockActiveVerifiedExpertIdentity } from "../lib/expert-authorization.js";
import { invalidateCurrentRole, noteSessionVersion } from "../lib/session-version.js";
import type { Context, SessionUser } from "../trpc.js";
import { idInput, listInput } from "./shared.js";

const httpsUrl = z.string().url().max(500).refine((value) => new URL(value).protocol === "https:", {
  message: "专家档案公开链接必须使用 HTTPS"
});

const expertInput = z.object({
  name: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(120),
  institution: z.string().trim().min(1).max(160),
  subject: z.string().trim().min(1).max(40),
  bio: z.string().trim().max(5000).optional(),
  researchAreas: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  avatarUrl: httpsUrl.optional(),
  institutionHomepageUrl: httpsUrl.optional(),
  academicHomepageUrl: httpsUrl.optional(),
  profileSourceName: z.string().trim().min(1).max(160).optional(),
  profileSourceUrl: httpsUrl.optional(),
  rightsNote: z.string().trim().min(1).max(500).optional(),
  metadataVerifiedAt: z.coerce.date().optional(),
  email: z.string().email().optional(),
  phone: z.string().optional(),
  office: z.string().optional(),
  publications: z.array(z.unknown()).optional(),
  projects: z.array(z.unknown()).optional(),
  influenceScore: z.number().int().min(0).optional(),
  verified: z.boolean().optional(),
  isActive: z.boolean().optional()
});

// 公开专家接口必须使用显式白名单。联系方式与账号绑定信息只属于专家本人/管理端，
// 不能因为表新增字段或 select() 返回整行而意外暴露给游客。
const publicExpertColumns = {
  id: experts.id,
  name: experts.name,
  title: experts.title,
  institution: experts.institution,
  subject: experts.subject,
  bio: experts.bio,
  researchAreas: experts.researchAreas,
  avatarUrl: experts.avatarUrl,
  institutionHomepageUrl: experts.institutionHomepageUrl,
  academicHomepageUrl: experts.academicHomepageUrl,
  profileSourceName: experts.profileSourceName,
  profileSourceUrl: experts.profileSourceUrl,
  rightsNote: experts.rightsNote,
  metadataVerifiedAt: experts.metadataVerifiedAt,
  influenceScore: experts.influenceScore
};

const expertListColumns = {
  ...publicExpertColumns,
  userId: experts.userId,
  verified: experts.verified,
  publications: experts.publications,
  projects: experts.projects
};

const adminExpertColumns = {
  ...expertListColumns,
  email: experts.email,
  phone: experts.phone,
  office: experts.office,
  isActive: experts.isActive,
  createdAt: experts.createdAt
};

// 专家本人资料同样使用显式白名单。self 权限不等于整行数据库权限；尤其不能把
// userId、verified、isActive、influenceScore 或来源核验字段顺带交给浏览器。
const selfExpertColumns = {
  name: experts.name,
  title: experts.title,
  institution: experts.institution,
  email: experts.email,
  phone: experts.phone,
  office: experts.office,
  researchAreas: experts.researchAreas,
  bio: experts.bio,
  avatarUrl: experts.avatarUrl
};

const optionalSelfEmail = z.string().trim().max(160).refine(
  (value) => value === "" || z.string().email().safeParse(value).success,
  "邮箱格式不正确"
);

export const expertSelfUpdateInput = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  institution: z.string().trim().min(1).max(160).optional(),
  email: optionalSelfEmail.optional(),
  phone: z.string().trim().max(40).optional(),
  office: z.string().trim().max(160).optional(),
  bio: z.string().trim().max(5000).optional(),
  researchAreas: z.array(z.string().trim().min(1).max(120)).max(20).optional()
}).strict().refine((value) => Object.keys(value).length > 0, "至少提交一个资料字段");

function normalizedSelfChanges(input: z.infer<typeof expertSelfUpdateInput>) {
  return {
    ...input,
    ...(input.email !== undefined ? { email: input.email || null } : {}),
    ...(input.phone !== undefined ? { phone: input.phone || null } : {}),
    ...(input.office !== undefined ? { office: input.office || null } : {}),
    ...(input.bio !== undefined ? { bio: input.bio || null } : {})
  };
}

function countExpertConsultations(rows: Array<{ sessionId: string }>) {
  const totals = new Map<number, number>();
  // 查询已经按 sessionId 分组；每个会话算一次咨询，不能把同一会话里的多轮提问
  // 误报成多次咨询。
  for (const row of rows) {
    const expertId = Number(row.sessionId.match(/^expert-(\d+)-user-/)?.[1]);
    if (Number.isInteger(expertId)) totals.set(expertId, (totals.get(expertId) ?? 0) + 1);
  }
  return totals;
}

function expertResidencyStatus(userId: number | null, verified: boolean) {
  if (userId == null) return "public_unclaimed" as const;
  return verified ? "bound" as const : "claimed_pending_review" as const;
}

type ExpertChanges = Partial<typeof experts.$inferInsert>;

async function mutateExpertAndRevokeAuthorization(input: {
  id: number;
  changes: ExpertChanges;
  actor: SessionUser;
  context: Pick<Context, "clientAddressHash" | "requestId">;
  action: "expert.update" | "expert.archive";
}) {
  // userId 不允许通过管理 API 修改；先只读解析锁顺序，再在事务内重读专家行。
  // 与角色修改保持 local_users → users 的顺序，避免撤权和登录/改角色互锁。
  const [candidate] = await db.select({ userId: experts.userId })
    .from(experts).where(eq(experts.id, input.id)).limit(1);
  if (!candidate) throw new TRPCError({ code: "NOT_FOUND", message: "专家不存在" });

  const outcome = await db.transaction(async (tx) => {
    const [localAccount] = candidate.userId == null ? [] : await tx.select({
      id: localUsers.id,
      role: localUsers.role,
      sessionVersion: localUsers.sessionVersion
    }).from(localUsers).where(eq(localUsers.userId, candidate.userId)).for("update").limit(1);
    const [account] = candidate.userId == null ? [] : await tx.select({
      id: users.id,
      role: users.role
    }).from(users).where(eq(users.id, candidate.userId)).for("update").limit(1);
    const [before] = await tx.select().from(experts)
      .where(eq(experts.id, input.id)).for("update").limit(1);
    if (!before) throw new TRPCError({ code: "NOT_FOUND", message: "专家不存在" });

    const nextActive = input.changes.isActive ?? before.isActive;
    const nextVerified = input.changes.verified ?? before.verified;
    const isAdministrator = account?.role === "admin" || localAccount?.role === "admin";
    const hadExpertAuthorization = account?.role === "expert" || localAccount?.role === "expert";
    const authorizationRevoked = before.userId != null
      && (!nextActive || !nextVerified)
      && !isAdministrator
      && hadExpertAuthorization;

    await tx.update(experts).set(input.changes).where(eq(experts.id, input.id));

    let nextSessionVersion: number | null = null;
    if (authorizationRevoked && before.userId != null) {
      if (account?.role === "expert") {
        await tx.update(users).set({ role: "user" }).where(and(
          eq(users.id, before.userId),
          eq(users.role, "expert")
        ));
      }
      if (localAccount) {
        // 即使历史数据里 users/local_users 角色短暂不一致，也必须推进版本，
        // 让所有可能携带 expert 角色的旧本地 JWT 立即失效。
        await tx.update(localUsers).set({
          role: "user",
          sessionVersion: sql`${localUsers.sessionVersion} + 1`
        }).where(eq(localUsers.id, localAccount.id));
        const [fresh] = await tx.select({ version: localUsers.sessionVersion })
          .from(localUsers).where(eq(localUsers.id, localAccount.id)).limit(1);
        nextSessionVersion = fresh?.version ?? null;
      }
    }

    await tx.insert(auditLogs).values(buildAuditRecord({
      actor: input.actor,
      context: input.context,
      action: input.action,
      targetType: "expert",
      targetId: input.id,
      before,
      after: { ...before, ...input.changes, authorizationRevoked }
    }));
    if (authorizationRevoked && before.userId != null) {
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: input.actor,
        context: input.context,
        action: "expert.authorization.revoke",
        targetType: "expert",
        targetId: input.id,
        before: {
          active: before.isActive,
          verified: before.verified,
          accountRole: account?.role ?? null,
          localRole: localAccount?.role ?? null
        },
        after: {
          active: nextActive,
          verified: nextVerified,
          accountRole: account?.role === "expert" ? "user" : account?.role ?? null,
          localRole: localAccount ? "user" : null,
          sessionsInvalidated: nextSessionVersion != null
        }
      }));
    }
    return {
      id: input.id,
      revokedUserId: authorizationRevoked ? before.userId : null,
      nextSessionVersion
    };
  });

  if (outcome.revokedUserId != null && outcome.nextSessionVersion != null) {
    noteSessionVersion(outcome.revokedUserId, outcome.nextSessionVersion);
  }
  if (outcome.revokedUserId != null) {
    invalidateCurrentRole(outcome.revokedUserId);
    await notifyUser(
      outcome.revokedUserId,
      "专家权限已撤销",
      "你的专家档案已停用或需要重新核验，专家工作台权限已撤销，请联系学校管理员。",
      "security"
    );
  }
  return { ok: true as const, id: outcome.id };
}

export const expertsRouter = router({
  list: publicProcedure.input(listInput).query(async ({ input }) => {
    const conditions: SQL[] = [eq(experts.isActive, true)];
    if (input.subject && input.subject !== "全部学科") conditions.push(eq(experts.subject, input.subject));
    if (input.keyword) conditions.push(or(like(experts.name, `%${input.keyword}%`), like(experts.institution, `%${input.keyword}%`), like(experts.bio, `%${input.keyword}%`))!);
    const where = and(...conditions);
    const [items, totalRows, sessionRows] = await Promise.all([
      db.select(expertListColumns).from(experts).where(where).orderBy(desc(experts.influenceScore)).limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(experts).where(where),
      db.select({ sessionId: chatMessages.sessionId })
        .from(chatMessages)
        .where(and(like(chatMessages.sessionId, "expert-%"), eq(chatMessages.role, "user")))
        .groupBy(chatMessages.sessionId)
    ]);
    const consultationTotals = countExpertConsultations(sessionRows);
    return {
      items: items.map((item) => {
        const { userId, verified, publications, projects, ...publicItem } = item;
        return {
          ...publicItem,
          // null 表示来源没有提供该字段；空数组才是真实的 0。
          publicationsCount: Array.isArray(publications) ? publications.length : null,
          projectsCount: Array.isArray(projects) ? projects.length : null,
          consultationCount: consultationTotals.get(item.id) ?? 0,
          residencyStatus: expertResidencyStatus(userId, verified),
          consultationAvailable: userId != null && verified
        };
      }),
      page: input.page,
      pageSize: input.pageSize,
      total: totalRows[0]?.value ?? 0
    };
  }),
  byId: publicProcedure.input(idInput).query(async ({ input }) => {
    // 公开详情只放行在展示中的专家；已停用的对外视同不存在（防 id 枚举）
    const [itemRows, consultationRows, countRows] = await Promise.all([
      db.select(publicExpertColumns).from(experts)
        .where(and(eq(experts.id, input.id), eq(experts.isActive, true))).limit(1),
      db.select({ sessionId: chatMessages.sessionId }).from(chatMessages)
        .where(and(like(chatMessages.sessionId, `expert-${input.id}-user-%`), eq(chatMessages.role, "user")))
        .groupBy(chatMessages.sessionId),
      db.select({ userId: experts.userId, verified: experts.verified, publications: experts.publications, projects: experts.projects }).from(experts)
        .where(and(eq(experts.id, input.id), eq(experts.isActive, true))).limit(1)
    ]);
    const item = itemRows[0];
    if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "专家不存在" });
    const privateCounts = countRows[0];
    return {
      ...item,
      publicationsCount: Array.isArray(privateCounts?.publications) ? privateCounts.publications.length : null,
      projectsCount: Array.isArray(privateCounts?.projects) ? privateCounts.projects.length : null,
      consultationCount: consultationRows.length,
      residencyStatus: expertResidencyStatus(privateCounts?.userId ?? null, privateCounts?.verified ?? false),
      consultationAvailable: privateCounts?.userId != null && privateCounts.verified
    };
  }),
  adminList: adminProcedure.input(listInput).query(async ({ input }) => {
    const conditions: SQL[] = [];
    if (input.subject && input.subject !== "全部学科") conditions.push(eq(experts.subject, input.subject));
    if (input.keyword) conditions.push(or(
      like(experts.name, `%${input.keyword}%`),
      like(experts.institution, `%${input.keyword}%`),
      like(experts.bio, `%${input.keyword}%`)
    )!);
    const where = conditions.length ? and(...conditions) : undefined;
    const [items, totalRows] = await Promise.all([
      db.select(adminExpertColumns).from(experts).where(where)
        .orderBy(desc(experts.createdAt), desc(experts.id))
        .limit(input.pageSize).offset((input.page - 1) * input.pageSize),
      db.select({ value: count() }).from(experts).where(where)
    ]);
    return { items, page: input.page, pageSize: input.pageSize, total: totalRows[0]?.value ?? 0 };
  }),
  myProfile: expertProcedure.query(async ({ ctx }) => {
    const [item] = await db.select(selfExpertColumns).from(experts)
      .where(activeVerifiedExpertIdentityWhere(ctx.user.id)).limit(1);
    if (!item) throw new TRPCError({ code: "FORBIDDEN", message: "当前专家身份已停用或需要重新核验" });
    return item;
  }),
  // ⚠️ 专家自改档案只允许这些「展示性」字段。
  // 之前直接复用 expertInput.partial()，专家本人可以通过 API 把自己 verified=true、
  // influenceScore 拉满（公开列表按它排序）、甚至改名换学科——自我加冕。
  // 白名单一律显式列出，新增字段时想清楚它是否允许本人自改。
  updateMine: expertProcedure.input(expertSelfUpdateInput).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      const identity = await lockActiveVerifiedExpertIdentity(tx, ctx.user.id);
      if (!identity) throw new TRPCError({ code: "FORBIDDEN", message: "当前专家身份已停用或需要重新核验" });
      const [before] = await tx.select(selfExpertColumns).from(experts)
        .where(eq(experts.id, identity.id)).limit(1);
      if (!before) throw new TRPCError({ code: "FORBIDDEN", message: "当前专家身份已停用或需要重新核验" });
      const changes = normalizedSelfChanges(input);
      await tx.update(experts).set(changes).where(eq(experts.id, identity.id));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "expert.profile.update_self",
        targetType: "expert",
        targetId: identity.id,
        before,
        after: { ...before, ...changes }
      }));
      return { ok: true, id: identity.id };
    });
  }),
  create: adminProcedure.input(expertInput).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      const [result] = await tx.insert(experts).values(input);
      const id = Number(result.insertId);
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "expert.create", targetType: "expert", targetId: id, after: input }));
      return { ok: true, id };
    });
  }),
  update: adminProcedure.input(idInput.extend(expertInput.partial().shape)).mutation(async ({ input, ctx }) => {
    const { id, ...changes } = input;
    return mutateExpertAndRevokeAuthorization({ id, changes, actor: ctx.user, context: ctx, action: "expert.update" });
  }),
  consult: authedProcedure.input(idInput.extend({
    topic: z.enum(["研究方向指导", "论文写作建议", "课题申报咨询", "实验设计讨论", "学术合作洽谈"]),
    question: z.string().min(1),
    attachments: z.array(z.object({
      name: z.string().min(1),
      size: z.number().int().nonnegative(),
      type: z.string().optional()
    })).max(5).default([])
  })).mutation(async ({ input, ctx }) => {
    const [expert] = await db.select({ id: experts.id, userId: experts.userId }).from(experts).where(and(
      eq(experts.id, input.id),
      eq(experts.isActive, true),
      eq(experts.verified, true),
      isNotNull(experts.userId)
    )).limit(1);
    if (!expert || expert.userId == null) throw new TRPCError({ code: "NOT_FOUND", message: "专家不存在或暂未开放咨询" });
    const sessionId = `expert-${input.id}-user-${ctx.user.id}`;
    const [result] = await db.insert(chatMessages).values({
      userId: ctx.user.id,
      sessionId,
      role: "user",
      content: input.question,
      citations: [{ expertId: input.id, topic: input.topic, attachments: input.attachments }]
    });
    await notifyUser(expert.userId, "收到新的咨询", `有用户就「${input.topic}」向你发起咨询，请前往专家工作台处理。`, "consultation");
    return { ok: true, id: Number(result.insertId), sessionId, expertId: input.id, userId: ctx.user.id };
  }),
  remove: adminProcedure.input(idInput).mutation(async ({ input, ctx }) => {
    return mutateExpertAndRevokeAuthorization({
      id: input.id,
      changes: { isActive: false },
      actor: ctx.user,
      context: ctx,
      action: "expert.archive"
    });
  })
});
