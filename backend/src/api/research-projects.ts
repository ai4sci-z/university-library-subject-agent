import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, localUsers, projectMembers, researchProjects, users } from "../db/schema.js";
import { buildAuditRecord } from "../lib/audit.js";
import { cancelBoundAgentRunsForAccessChange } from "../lib/agent-run-store.js";
import { requireProjectAccess } from "../lib/research-project-access.js";
import { authedProcedure, router } from "../trpc.js";

const projectIdInput = z.object({ projectId: z.number().int().positive() });
const projectVersionInput = projectIdInput.extend({ version: z.number().int().positive() });
const projectMemberInput = projectIdInput.extend({ memberId: z.number().int().positive() });
const collaboratorRole = z.enum(["editor", "reviewer", "viewer"]);

function assertMutation(result: { affectedRows?: number }, message = "项目已被其他页面修改，请刷新后重试") {
  if (Number(result.affectedRows ?? 0) !== 1) throw new TRPCError({ code: "CONFLICT", message });
}

async function requireOwner(projectId: number, userId: number) {
  const access = await requireProjectAccess(projectId, userId, "manage");
  if (access.role !== "owner") throw new TRPCError({ code: "FORBIDDEN", message: "仅项目所有者可以管理成员" });
  return access;
}

function duplicateMember(error: unknown) {
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth += 1) {
    if ("code" in current && current.code === "ER_DUP_ENTRY") return true;
    current = "cause" in current ? current.cause : null;
  }
  return false;
}

export const researchProjectsRouter = router({
  create: authedProcedure.input(z.object({
    title: z.string().trim().min(1).max(255),
    description: z.string().trim().max(5_000).optional()
  })).mutation(async ({ input, ctx }) => db.transaction(async (tx) => {
    const [created] = await tx.insert(researchProjects).values({
      ownerId: ctx.user.id,
      title: input.title,
      description: input.description || null,
      status: "active"
    });
    const projectId = Number(created.insertId);
    await tx.insert(projectMembers).values({ projectId, userId: ctx.user.id, role: "owner" });
    await tx.insert(auditLogs).values(buildAuditRecord({
      actor: ctx.user,
      context: ctx,
      action: "research_project.create",
      targetType: "research_project",
      targetId: projectId,
      after: { projectId, version: 1, status: "active" }
    }));
    return { id: projectId, version: 1 };
  })),

  list: authedProcedure.input(z.object({
    status: z.enum(["active", "archived", "all"]).default("active")
  }).default({ status: "active" })).query(async ({ input, ctx }) => {
    const rows = await db
      .select({ project: researchProjects, role: projectMembers.role })
      .from(projectMembers)
      .innerJoin(researchProjects, eq(researchProjects.id, projectMembers.projectId))
      .where(and(
        eq(projectMembers.userId, ctx.user.id),
        input.status === "all" ? undefined : eq(researchProjects.status, input.status)
      ))
      .orderBy(desc(researchProjects.updatedAt));
    return { items: rows.map((row) => ({ ...row.project, role: row.role })) };
  }),

  byId: authedProcedure.input(projectIdInput).query(async ({ input, ctx }) => {
    const access = await requireProjectAccess(input.projectId, ctx.user.id, "read");
    return { ...access.project, role: access.role };
  }),

  members: router({
    list: authedProcedure.input(projectIdInput).query(async ({ input, ctx }) => {
      // 成员目录属于项目协作上下文：owner 可管理，其余有效成员只读。
      // 仍由项目 ACL 做对象级校验，项目外账号与非成员管理员均看不到用户名。
      await requireProjectAccess(input.projectId, ctx.user.id, "read");
      const rows = await db.select({
        id: projectMembers.id,
        userId: projectMembers.userId,
        role: projectMembers.role,
        name: users.name,
        username: localUsers.username,
        createdAt: projectMembers.createdAt
      }).from(projectMembers)
        .innerJoin(users, eq(users.id, projectMembers.userId))
        .leftJoin(localUsers, eq(localUsers.userId, projectMembers.userId))
        .where(eq(projectMembers.projectId, input.projectId))
        .orderBy(projectMembers.id);
      return { items: rows };
    }),

    add: authedProcedure.input(projectIdInput.extend({
      username: z.string().trim().min(2).max(80),
      role: collaboratorRole
    })).mutation(async ({ input, ctx }) => {
      await requireOwner(input.projectId, ctx.user.id);
      const [account] = await db.select({ userId: localUsers.userId, name: users.name })
        .from(localUsers)
        .innerJoin(users, eq(users.id, localUsers.userId))
        .where(and(eq(localUsers.username, input.username), eq(localUsers.status, "active")))
        .limit(1);
      if (!account || account.userId === ctx.user.id) {
        throw new TRPCError({ code: "NOT_FOUND", message: "账号不存在或不可加入项目" });
      }
      try {
        return await db.transaction(async (tx) => {
          const [project] = await tx.select({ ownerId: researchProjects.ownerId, status: researchProjects.status })
            .from(researchProjects).where(eq(researchProjects.id, input.projectId)).for("update").limit(1);
          if (!project || project.ownerId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN", message: "仅项目所有者可以管理成员" });
          if (project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
          const [created] = await tx.insert(projectMembers).values({ projectId: input.projectId, userId: account.userId, role: input.role });
          const memberId = Number(created.insertId);
          await tx.insert(auditLogs).values(buildAuditRecord({
            actor: ctx.user, context: ctx, action: "research_project.member_add",
            targetType: "project_member", targetId: memberId,
            after: { projectId: input.projectId, userId: account.userId, role: input.role }
          }));
          return { id: memberId, userId: account.userId, name: account.name, role: input.role };
        });
      } catch (error) {
        if (duplicateMember(error)) throw new TRPCError({ code: "CONFLICT", message: "该账号已经是项目成员" });
        throw error;
      }
    }),

    updateRole: authedProcedure.input(projectMemberInput.extend({ role: collaboratorRole }))
      .mutation(async ({ input, ctx }) => {
        await requireOwner(input.projectId, ctx.user.id);
        return db.transaction(async (tx) => {
          const [project] = await tx.select({ ownerId: researchProjects.ownerId, status: researchProjects.status })
            .from(researchProjects).where(eq(researchProjects.id, input.projectId)).for("update").limit(1);
          if (!project || project.ownerId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN", message: "仅项目所有者可以管理成员" });
          if (project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
          const [member] = await tx.select({ id: projectMembers.id, userId: projectMembers.userId, role: projectMembers.role })
            .from(projectMembers).where(and(eq(projectMembers.projectId, input.projectId), eq(projectMembers.id, input.memberId))).for("update").limit(1);
          if (!member) throw new TRPCError({ code: "NOT_FOUND", message: "项目成员不存在" });
          if (member.userId === project.ownerId || member.role === "owner") throw new TRPCError({ code: "CONFLICT", message: "不能直接修改项目所有者角色" });
          const losesWriteAccess = member.role === "editor" && input.role !== "editor";
          const cancelledRunIds = losesWriteAccess
            ? await cancelBoundAgentRunsForAccessChange(tx, {
              projectId: input.projectId,
              userId: member.userId,
              actorId: ctx.user.id,
              reason: `项目角色由 ${member.role} 调整为 ${input.role}`
            })
            : [];
          await tx.update(projectMembers).set({ role: input.role }).where(eq(projectMembers.id, member.id));
          await tx.insert(auditLogs).values(buildAuditRecord({
            actor: ctx.user, context: ctx, action: "research_project.member_role_update",
            targetType: "project_member", targetId: member.id,
            before: { projectId: input.projectId, userId: member.userId, role: member.role },
            after: { projectId: input.projectId, userId: member.userId, role: input.role, cancelledRunCount: cancelledRunIds.length }
          }));
          return { id: member.id, role: input.role, cancelledRunCount: cancelledRunIds.length };
        });
      }),

    remove: authedProcedure.input(projectMemberInput).mutation(async ({ input, ctx }) => {
      await requireOwner(input.projectId, ctx.user.id);
      return db.transaction(async (tx) => {
        const [project] = await tx.select({ ownerId: researchProjects.ownerId, status: researchProjects.status })
          .from(researchProjects).where(eq(researchProjects.id, input.projectId)).for("update").limit(1);
        if (!project || project.ownerId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN", message: "仅项目所有者可以管理成员" });
        if (project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
        const [member] = await tx.select({ id: projectMembers.id, userId: projectMembers.userId, role: projectMembers.role })
          .from(projectMembers).where(and(eq(projectMembers.projectId, input.projectId), eq(projectMembers.id, input.memberId))).for("update").limit(1);
        if (!member) throw new TRPCError({ code: "NOT_FOUND", message: "项目成员不存在" });
        if (member.userId === project.ownerId || member.role === "owner") throw new TRPCError({ code: "CONFLICT", message: "不能移除项目所有者，请先转移所有权" });
        const cancelledRunIds = await cancelBoundAgentRunsForAccessChange(tx, {
          projectId: input.projectId,
          userId: member.userId,
          actorId: ctx.user.id,
          reason: "项目成员已被移除"
        });
        await tx.delete(projectMembers).where(eq(projectMembers.id, member.id));
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user, context: ctx, action: "research_project.member_remove",
          targetType: "project_member", targetId: member.id,
          before: { projectId: input.projectId, userId: member.userId, role: member.role },
          after: { cancelledRunCount: cancelledRunIds.length }
        }));
        return { id: member.id, removed: true, cancelledRunCount: cancelledRunIds.length };
      });
    }),

    transferOwnership: authedProcedure.input(projectMemberInput.extend({ version: z.number().int().positive() }))
      .mutation(async ({ input, ctx }) => {
        await requireOwner(input.projectId, ctx.user.id);
        return db.transaction(async (tx) => {
          const [project] = await tx.select({ ownerId: researchProjects.ownerId, status: researchProjects.status, version: researchProjects.version })
            .from(researchProjects).where(eq(researchProjects.id, input.projectId)).for("update").limit(1);
          if (!project || project.ownerId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN", message: "仅项目所有者可以转移所有权" });
          if (project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
          if (project.version !== input.version) throw new TRPCError({ code: "CONFLICT", message: "项目已被其他页面修改，请刷新后重试" });
          const [target] = await tx.select({ id: projectMembers.id, userId: projectMembers.userId, role: projectMembers.role })
            .from(projectMembers).where(and(eq(projectMembers.projectId, input.projectId), eq(projectMembers.id, input.memberId))).for("update").limit(1);
          if (!target || target.role === "owner" || target.userId === ctx.user.id) throw new TRPCError({ code: "NOT_FOUND", message: "接任成员不存在" });
          const [currentOwner] = await tx.select({ id: projectMembers.id }).from(projectMembers)
            .where(and(eq(projectMembers.projectId, input.projectId), eq(projectMembers.userId, ctx.user.id), eq(projectMembers.role, "owner"))).for("update").limit(1);
          if (!currentOwner) throw new TRPCError({ code: "CONFLICT", message: "项目所有者记录不一致" });
          await tx.update(projectMembers).set({ role: "editor" }).where(eq(projectMembers.id, currentOwner.id));
          await tx.update(projectMembers).set({ role: "owner" }).where(eq(projectMembers.id, target.id));
          const [updated] = await tx.update(researchProjects).set({ ownerId: target.userId, version: sql`${researchProjects.version} + 1` })
            .where(and(eq(researchProjects.id, input.projectId), eq(researchProjects.ownerId, ctx.user.id), eq(researchProjects.version, input.version)));
          assertMutation(updated);
          await tx.insert(auditLogs).values(buildAuditRecord({
            actor: ctx.user, context: ctx, action: "research_project.owner_transfer",
            targetType: "research_project", targetId: input.projectId,
            before: { ownerId: ctx.user.id, version: input.version },
            after: { ownerId: target.userId, version: input.version + 1 }
          }));
          return { id: input.projectId, ownerId: target.userId, version: input.version + 1 };
        });
      })
  }),

  update: authedProcedure.input(projectVersionInput.extend({
    title: z.string().trim().min(1).max(255).optional(),
    description: z.string().trim().max(5_000).nullable().optional()
  }).refine((input) => input.title !== undefined || input.description !== undefined, "至少修改一个字段"))
    .mutation(async ({ input, ctx }) => {
      const { projectId, version, ...changes } = input;
      return db.transaction(async (tx) => {
        // 与成员降权/移除使用同一 project → member 锁序。事务外 ACL 只能作为
        // 快速预检，不能防止「预检通过后被撤权、随后仍提交」的 TOCTOU。
        const [project] = await tx.select({ status: researchProjects.status, version: researchProjects.version })
          .from(researchProjects).where(eq(researchProjects.id, projectId)).for("update").limit(1);
        if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
        const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
          .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, ctx.user.id)))
          .for("update").limit(1);
        if (!member) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
        if (member.role !== "owner" && member.role !== "editor") {
          throw new TRPCError({ code: "FORBIDDEN", message: "当前项目角色无权执行此操作" });
        }
        if (project.status !== "active") throw new TRPCError({ code: "CONFLICT", message: "项目已归档，请先恢复后再修改" });
        if (project.version !== version) throw new TRPCError({ code: "CONFLICT", message: "项目已被其他页面修改，请刷新后重试" });
        const [result] = await tx.update(researchProjects).set({
          ...changes,
          version: sql`${researchProjects.version} + 1`
        }).where(and(eq(researchProjects.id, projectId), eq(researchProjects.version, version)));
        assertMutation(result);
        await tx.insert(auditLogs).values(buildAuditRecord({
          actor: ctx.user,
          context: ctx,
          action: "research_project.update",
          targetType: "research_project",
          targetId: projectId,
          before: { version },
          after: { version: version + 1, changedFields: Object.keys(changes).sort() }
        }));
        return { id: projectId, version: version + 1 };
      });
    }),

  archive: authedProcedure.input(projectVersionInput).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "manage");
    return db.transaction(async (tx) => {
      const [project] = await tx.select({ ownerId: researchProjects.ownerId, status: researchProjects.status, version: researchProjects.version })
        .from(researchProjects)
        .where(eq(researchProjects.id, input.projectId))
        .for("update")
        .limit(1);
      if (!project || project.ownerId !== ctx.user.id) throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
      if (project.status !== "active" || project.version !== input.version) {
        throw new TRPCError({ code: "CONFLICT", message: "项目已被其他页面修改，请刷新后重试" });
      }
      const cancelledRunIds = await cancelBoundAgentRunsForAccessChange(tx, {
        projectId: input.projectId,
        actorId: ctx.user.id,
        reason: "科研项目已归档"
      });
      const [result] = await tx.update(researchProjects).set({
        status: "archived",
        archivedAt: new Date(),
        version: sql`${researchProjects.version} + 1`
      }).where(and(eq(researchProjects.id, input.projectId), eq(researchProjects.version, input.version), eq(researchProjects.status, "active")));
      assertMutation(result);
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "research_project.archive", targetType: "research_project", targetId: input.projectId, before: { version: input.version, status: "active" }, after: { version: input.version + 1, status: "archived", cancelledRunCount: cancelledRunIds.length } }));
      return { id: input.projectId, version: input.version + 1, cancelledRunCount: cancelledRunIds.length };
    });
  }),

  restore: authedProcedure.input(projectVersionInput).mutation(async ({ input, ctx }) => {
    await requireProjectAccess(input.projectId, ctx.user.id, "manage", { allowArchived: true });
    return db.transaction(async (tx) => {
      // 预检查只能缩短无权请求的路径；恢复必须在同一事务内重新锁定
      // project -> member 并复核所有权，避免旧所有者在等待期间失权后仍恢复项目。
      const [project] = await tx.select({
        ownerId: researchProjects.ownerId,
        status: researchProjects.status,
        version: researchProjects.version
      }).from(researchProjects)
        .where(eq(researchProjects.id, input.projectId))
        .for("update")
        .limit(1);
      if (!project || project.ownerId !== ctx.user.id) {
        throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
      }
      const [member] = await tx.select({ role: projectMembers.role }).from(projectMembers)
        .where(and(eq(projectMembers.projectId, input.projectId), eq(projectMembers.userId, ctx.user.id)))
        .for("update")
        .limit(1);
      if (!member || member.role !== "owner") {
        throw new TRPCError({ code: "NOT_FOUND", message: "科研项目不存在" });
      }
      if (project.status !== "archived" || project.version !== input.version) {
        throw new TRPCError({ code: "CONFLICT", message: "项目已被其他页面修改，请刷新后重试" });
      }
      const [result] = await tx.update(researchProjects).set({
        status: "active",
        archivedAt: null,
        version: sql`${researchProjects.version} + 1`
      }).where(and(eq(researchProjects.id, input.projectId), eq(researchProjects.version, input.version), eq(researchProjects.status, "archived")));
      assertMutation(result);
      await tx.insert(auditLogs).values(buildAuditRecord({ actor: ctx.user, context: ctx, action: "research_project.restore", targetType: "research_project", targetId: input.projectId, before: { version: input.version, status: "archived" }, after: { version: input.version + 1, status: "active" } }));
      return { id: input.projectId, version: input.version + 1 };
    });
  })
});
