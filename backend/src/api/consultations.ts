import { TRPCError } from "@trpc/server";
import { and, desc, eq, like } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, chatMessages, users } from "../db/schema.js";
import { notifyUser } from "../db/notify.js";
import { buildAuditRecord, opaqueAuditTarget } from "../lib/audit.js";
import { buildConsultationSessions, decorateConsultationMessage } from "../lib/consultation-sessions.js";
import { parseConsultationSessionId, type ConsultationSessionIdentity } from "../lib/consultation-session-id.js";
import { lockActiveVerifiedExpertIdentity } from "../lib/expert-authorization.js";
import { adminProcedure, authedProcedure, expertProcedure, router } from "../trpc.js";

export { parseConsultationSessionId };

export const consultationReplyInput = z.object({
  sessionId: z.string().min(1).max(120),
  content: z.string().min(1).max(20_000)
}).strict();

function invalidConsultationSession(): never {
  throw new TRPCError({ code: "BAD_REQUEST", message: "咨询会话标识不合法" });
}

export const consultationsRouter = router({
  list: adminProcedure.query(async () => {
    const items = await db.select().from(chatMessages).where(like(chatMessages.sessionId, "expert-%")).orderBy(desc(chatMessages.createdAt));
    return { items: items.map(decorateConsultationMessage) };
  }),
  listMine: authedProcedure.query(async ({ ctx }) => {
    // 用户隔离必须在 SQL 层完成，不能先把全站咨询正文拉进进程再过滤。
    const items = await db.select().from(chatMessages).where(and(
      like(chatMessages.sessionId, "expert-%"),
      eq(chatMessages.userId, ctx.user.id)
    )).orderBy(desc(chatMessages.createdAt));
    return { items: items.map(decorateConsultationMessage) };
  }),
  listAssigned: expertProcedure.query(async ({ ctx }) => {
    // 带上提问用户的显示名：会话标题要给专家看「谁在问」，不是内部会话号
    const baseSelect = {
      id: chatMessages.id, sessionId: chatMessages.sessionId, role: chatMessages.role,
      content: chatMessages.content, createdAt: chatMessages.createdAt,
      userId: chatMessages.userId, userName: users.name, citations: chatMessages.citations
    };
    if (ctx.user.role === "admin") {
      const rows = await db.select(baseSelect).from(chatMessages)
        .leftJoin(users, eq(users.id, chatMessages.userId))
        .where(like(chatMessages.sessionId, "expert-%")).orderBy(desc(chatMessages.createdAt));
      const items = rows.map(decorateConsultationMessage);
      return { items, sessions: buildConsultationSessions(items) };
    }
    return db.transaction(async (tx) => {
      const identity = await lockActiveVerifiedExpertIdentity(tx, ctx.user.id);
      if (!identity) throw new TRPCError({ code: "FORBIDDEN", message: "当前专家身份已停用或需要重新核验" });
      const rows = await tx
        .select(baseSelect)
        .from(chatMessages)
        .leftJoin(users, eq(users.id, chatMessages.userId))
        .where(like(chatMessages.sessionId, `expert-${identity.id}-user-%`))
        .orderBy(desc(chatMessages.createdAt));
      const items = rows.map(decorateConsultationMessage);
      return { items, sessions: buildConsultationSessions(items) };
    });
  }),
  reply: expertProcedure.input(consultationReplyInput).mutation(async ({ input, ctx }) => {
    const sessionIdentity: ConsultationSessionIdentity = parseConsultationSessionId(input.sessionId) ?? invalidConsultationSession();
    // 会话必须先真实存在。不能只相信调用方传入的 `expert-*-user-*` 字符串，
    // 否则专家可伪造一个看似属于自己的会话，向任意用户写消息并发送通知。
    const result = await db.transaction(async (tx) => {
      // 管理员保留显式的全站管理视角；专家写入则必须在同一事务重新锁定
      // active+verified 身份，避免撤权与回复之间出现“检查后再写”的竞态。
      const identity = ctx.user.role === "admin"
        ? null
        : await lockActiveVerifiedExpertIdentity(tx, ctx.user.id);
      if (ctx.user.role !== "admin" && !identity) {
        throw new TRPCError({ code: "FORBIDDEN", message: "当前专家身份已停用或需要重新核验" });
      }
      const expertId = identity?.id ?? null;
      if (expertId != null && expertId !== sessionIdentity.expertId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "咨询会话不存在" });
      }
      const [consultation] = await tx.select({ userId: chatMessages.userId })
        .from(chatMessages)
        .where(and(
          eq(chatMessages.sessionId, input.sessionId),
          eq(chatMessages.role, "user"),
          eq(chatMessages.userId, sessionIdentity.userId),
          // 专家只能在自己的对象空间内查询会话；其他专家的真实会话与不存在
          // 会话统一返回 404，避免根据 403/404 差异枚举咨询关系。
          ...(expertId == null ? [] : [like(chatMessages.sessionId, `expert-${expertId}-user-%`)])
        ))
        .limit(1);
      if (!consultation?.userId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "咨询会话不存在" });
      }
      // 收件人来自真实首条用户消息，而非可伪造的 sessionId 文本。
      const targetUserId = consultation.userId;
      const [result] = await tx.insert(chatMessages).values({
        sessionId: input.sessionId,
        userId: targetUserId,
        role: "expert",
        content: input.content
      });
      const messageId = Number(result.insertId);
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user,
        context: ctx,
        action: "consultation.reply",
        targetType: "consultation",
        targetId: opaqueAuditTarget(input.sessionId),
        after: { messageId, recipientUserId: targetUserId, bodyChars: input.content.length }
      }));
      return { messageId, targetUserId };
    });
    await notifyUser(result.targetUserId, "专家已回复你的咨询", "专家已回复你的咨询，可在个人中心的反馈记录中查看完整对话。", "consultation");
    return { ok: true, id: result.messageId };
  })
});
