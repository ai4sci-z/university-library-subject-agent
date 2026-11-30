import { TRPCError } from "@trpc/server";
import { and, desc, eq, getTableColumns, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, expertApplications, experts, localUsers, users } from "../db/schema.js";
import { notifyUser } from "../db/notify.js";
import { buildAuditRecord } from "../lib/audit.js";
import { invalidateCurrentRole, noteSessionVersion } from "../lib/session-version.js";
import { adminProcedure, authedProcedure, router } from "../trpc.js";
import { idInput } from "./shared.js";

const boundedJsonList = z.array(z.unknown()).max(20).refine((value) => JSON.stringify(value).length <= 20_000, {
  message: "申请材料列表过大"
});

const expertApplicationInput = z.object({
  name: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(120),
  institution: z.string().trim().min(1).max(160),
  subject: z.string().trim().min(1).max(40),
  bio: z.string().trim().max(4_000).optional(),
  researchAreas: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  email: z.string().trim().email().max(160),
  phone: z.string().trim().max(40).optional(),
  publications: boundedJsonList.optional(),
  degrees: boundedJsonList.optional()
});

const reviewableStatuses = ["pending", "reviewing"] as const;
const activeApplicationStatuses = ["pending", "reviewing", "approved"] as const;

export const expertApplicationsRouter = router({
  list: adminProcedure.query(async ({ ctx }) => {
    const items = await db.select({
      ...getTableColumns(expertApplications),
      accountRole: users.role,
      accountStatus: localUsers.status,
      emailVerifiedAt: localUsers.emailVerifiedAt
    }).from(expertApplications)
      .leftJoin(users, eq(users.id, expertApplications.userId))
      .leftJoin(localUsers, eq(localUsers.userId, expertApplications.userId))
      .orderBy(desc(expertApplications.createdAt));
    return {
      items: items.map((item) => ({
        ...item,
        canApprove: (reviewableStatuses as readonly string[]).includes(item.status)
          && item.accountRole === "user"
          && item.accountStatus === "active"
          && Boolean(item.emailVerifiedAt)
          && item.userId !== ctx.user.id
      }))
    };
  }),
  listMine: authedProcedure.query(async ({ ctx }) => ({
    items: await db.select().from(expertApplications)
      .where(eq(expertApplications.userId, ctx.user.id))
      .orderBy(desc(expertApplications.createdAt))
  })),
  submit: authedProcedure.input(expertApplicationInput).mutation(async ({ input, ctx }) => {
    // 申请只允许普通用户提交。管理员/专家即使伪造前端请求也不能借此制造
    // 自审或重复晋升路径；事务内再次读取数据库角色，防止旧会话角色绕过检查。
    if (ctx.user.role !== "user") {
      throw new TRPCError({ code: "FORBIDDEN", message: "仅普通用户可以提交专家入驻申请" });
    }

    const application = await db.transaction(async (tx) => {
      // 与审批、登录和角色变更保持 local_users → users → application 锁序。
      // 申请人行锁把“检查是否已有活动申请”和“插入新申请”合并成原子操作，
      // 两个并发浏览器只能有一个成功，不依赖应用层的按钮禁用。
      const [localAccount] = await tx.select({
        id: localUsers.id,
        role: localUsers.role,
        status: localUsers.status,
        emailVerifiedAt: localUsers.emailVerifiedAt
      }).from(localUsers)
        .where(eq(localUsers.userId, ctx.user.id)).for("update").limit(1);
      const [account] = await tx.select({ id: users.id, role: users.role })
        .from(users).where(eq(users.id, ctx.user.id)).for("update").limit(1);

      if (!account || !localAccount) {
        throw new TRPCError({ code: "NOT_FOUND", message: "申请账号不存在或不是可申请的本地账号" });
      }
      if (account.role !== "user" || localAccount.role !== "user") {
        throw new TRPCError({ code: "FORBIDDEN", message: "仅普通用户可以提交专家入驻申请" });
      }
      if (localAccount.status !== "active" || !localAccount.emailVerifiedAt) {
        throw new TRPCError({ code: "CONFLICT", message: "请先完成邮箱验证后再提交专家入驻申请" });
      }

      const [existing] = await tx.select({ id: expertApplications.id, status: expertApplications.status })
        .from(expertApplications)
        .where(and(
          eq(expertApplications.userId, ctx.user.id),
          inArray(expertApplications.status, activeApplicationStatuses)
        ))
        .orderBy(desc(expertApplications.createdAt))
        .for("update")
        .limit(1);
      if (existing) {
        throw new TRPCError({
          code: "CONFLICT",
          message: existing.status === "approved"
            ? "你的专家入驻申请已经通过，无需重复提交"
            : "你已有一条待审核的专家入驻申请，请等待管理员处理"
        });
      }

      const [result] = await tx.insert(expertApplications).values({
        ...input,
        userId: ctx.user.id,
        status: "pending"
      });
      const id = Number(result.insertId);
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "expert_application.submit",
        targetType: "expert_application",
        targetId: id,
        after: { status: "pending", userId: ctx.user.id }
      }));
      return { id };
    });

    // 通知是辅助信息，申请主记录已经在事务中提交；通知失败不会让申请人
    // 看到“提交失败”而重复点击。管理员仍可从审核队列读取真实记录。
    const admins = await db.select({ userId: localUsers.userId }).from(localUsers)
      .where(and(eq(localUsers.role, "admin"), eq(localUsers.status, "active")));
    await Promise.allSettled(admins.map((admin) => notifyUser(
      admin.userId,
      "新的专家入驻申请",
      "有新的专家入驻申请待审核，请前往专家管理查看。",
      "expert"
    )));
    return { ok: true, id: application.id, status: "pending" as const };
  }),
  approve: adminProcedure.input(idInput.extend({ adminNotes: z.string().trim().max(2_000).optional() })).mutation(async ({ input, ctx }) => {
    const [applicationIdentity] = await db.select({ userId: expertApplications.userId }).from(expertApplications)
      .where(eq(expertApplications.id, input.id)).limit(1);
    if (!applicationIdentity) throw new TRPCError({ code: "NOT_FOUND", message: "专家入驻申请不存在" });
    let nextSessionVersion: number | null = null;
    const application = await db.transaction(async (tx) => {
      // 与登录、管理员改角色保持 local_users → users → application → expert 的锁序。
      const [localAccount] = await tx.select().from(localUsers)
        .where(eq(localUsers.userId, applicationIdentity.userId)).for("update").limit(1);
      const [account] = await tx.select({ role: users.role }).from(users)
        .where(eq(users.id, applicationIdentity.userId)).for("update").limit(1);
      const [current] = await tx.select().from(expertApplications)
        .where(eq(expertApplications.id, input.id)).for("update").limit(1);
      if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "专家入驻申请不存在" });
      if (current.userId === ctx.user.id) {
        throw new TRPCError({ code: "FORBIDDEN", message: "管理员不能审核自己的专家入驻申请" });
      }
      if (!(reviewableStatuses as readonly string[]).includes(current.status)) {
        throw new TRPCError({ code: "CONFLICT", message: "该申请已被其他管理员处理" });
      }
      if (!account || !localAccount) throw new TRPCError({ code: "NOT_FOUND", message: "申请账号不存在" });
      if (localAccount.status !== "active" || !localAccount.emailVerifiedAt) {
        throw new TRPCError({ code: "CONFLICT", message: "申请账号尚未完成邮箱验证，不能通过专家审核" });
      }
      if (account.role !== "user" || localAccount.role !== "user") {
        throw new TRPCError({
          code: "CONFLICT",
          message: "申请账号角色已发生变化，请刷新后重新处理"
        });
      }
      // 条件更新：只有 pending 才能通过。两名管理员同时审批时后到的 affectedRows=0，
      // 直接终止事务——否则会重复建档、重复发通知（experts.user_id 唯一索引是最后防线）
      const [approveResult] = await tx.update(expertApplications)
        .set({ status: "approved", adminNotes: input.adminNotes, reviewedBy: ctx.user.id })
        .where(and(eq(expertApplications.id, input.id), inArray(expertApplications.status, reviewableStatuses)));
      if (!(approveResult as { affectedRows?: number }).affectedRows) {
        throw new TRPCError({ code: "CONFLICT", message: "该申请已被其他管理员处理" });
      }
      const [existingExpert] = await tx.select({ id: experts.id }).from(experts)
        .where(eq(experts.userId, current.userId)).for("update").limit(1);
      const expertValues = {
        userId: current.userId,
        name: current.name,
        title: current.title,
        institution: current.institution,
        subject: current.subject,
        bio: current.bio,
        researchAreas: current.researchAreas,
        email: current.email,
        phone: current.phone,
        publications: current.publications,
        verified: true,
        isActive: true
      };
      if (existingExpert) {
        await tx.update(experts).set(expertValues).where(eq(experts.id, existingExpert.id));
      } else {
        await tx.insert(experts).values(expertValues);
      }
      await tx.update(users).set({ role: "expert" }).where(eq(users.id, current.userId));
      await tx.update(localUsers).set({
        role: "expert",
        sessionVersion: localAccount.sessionVersion + 1
      }).where(eq(localUsers.id, localAccount.id));
      nextSessionVersion = localAccount.sessionVersion + 1;
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "expert_application.approve",
        targetType: "expert_application",
        targetId: current.id,
        before: { status: current.status, targetRole: account.role },
        after: { status: "approved", targetRole: "expert", roleChanged: true, sessionInvalidated: true }
      }));
      return current;
    });
    invalidateCurrentRole(application.userId);
    if (nextSessionVersion !== null) noteSessionVersion(application.userId, nextSessionVersion);
    await notifyUser(application.userId, "专家入驻申请已通过", "你的专家入驻申请已通过审核，重新登录后即可使用专家工作台。", "expert");
    return { ok: true, id: input.id };
  }),
  reject: adminProcedure.input(idInput.extend({ adminNotes: z.string().trim().min(1).max(2_000) })).mutation(async ({ input, ctx }) => {
    const [applicationIdentity] = await db.select({ userId: expertApplications.userId }).from(expertApplications)
      .where(eq(expertApplications.id, input.id)).limit(1);
    if (!applicationIdentity) throw new TRPCError({ code: "NOT_FOUND", message: "专家入驻申请不存在" });
    const application = await db.transaction(async (tx) => {
      // 与通过、登录和管理员改角色保持同一锁序，避免并发通过/驳回形成
      // local_users → users 与 expert_applications → users 的反向等待。
      const [localAccount] = await tx.select().from(localUsers)
        .where(eq(localUsers.userId, applicationIdentity.userId)).for("update").limit(1);
      const [account] = await tx.select({ role: users.role }).from(users)
        .where(eq(users.id, applicationIdentity.userId)).for("update").limit(1);
      const [current] = await tx.select().from(expertApplications)
        .where(eq(expertApplications.id, input.id)).for("update").limit(1);
      if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "专家入驻申请不存在" });
      if (current.userId === ctx.user.id) {
        throw new TRPCError({ code: "FORBIDDEN", message: "管理员不能审核自己的专家入驻申请" });
      }
      if (!(reviewableStatuses as readonly string[]).includes(current.status)) {
        throw new TRPCError({ code: "CONFLICT", message: "该申请已被其他管理员处理" });
      }
      if (!account || !localAccount) throw new TRPCError({ code: "NOT_FOUND", message: "申请账号不存在" });
      if (account.role !== "user" || localAccount.role !== "user") {
        throw new TRPCError({ code: "CONFLICT", message: "申请账号角色已发生变化，请刷新后重新处理" });
      }
      const [rejectResult] = await tx.update(expertApplications)
        .set({ status: "rejected", adminNotes: input.adminNotes, reviewedBy: ctx.user.id })
        .where(and(eq(expertApplications.id, input.id), inArray(expertApplications.status, reviewableStatuses)));
      if (!(rejectResult as { affectedRows?: number }).affectedRows) {
        throw new TRPCError({ code: "CONFLICT", message: "该申请已被其他管理员处理" });
      }
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "expert_application.reject",
        targetType: "expert_application",
        targetId: current.id,
        before: { status: current.status },
        after: { status: "rejected" },
        reason: input.adminNotes
      }));
      return current;
    });
    await notifyUser(application.userId, "专家入驻申请未通过", `你的专家入驻申请未通过审核：${input.adminNotes}`, "expert");
    return { ok: true, id: input.id };
  })
});
