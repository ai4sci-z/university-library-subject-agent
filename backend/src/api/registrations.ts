import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, getTableColumns, inArray, max, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditLogs, events, notifications, registrations, users } from "../db/schema.js";
import { buildAuditRecord } from "../lib/audit.js";
import { adminProcedure, authedProcedure, router, type Context, type SessionUser } from "../trpc.js";
import { idInput } from "./shared.js";

type RegistrationTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Registration = typeof registrations.$inferSelect;
type Event = typeof events.$inferSelect;
type RegistrationContext = Context & { user: SessionUser };

const submissionInput = idInput.extend({ submissionVersion: z.number().int().nonnegative() }).strict();
type SubmissionInput = z.infer<typeof submissionInput>;
const rejectionInput = submissionInput.extend({
  // audit_logs.reason is varchar(500); keep the persisted user-facing reason and audit reason lossless.
  reason: z.string().trim().min(1, "驳回报名时必须填写原因").max(500)
}).strict();
type RejectionInput = z.infer<typeof rejectionInput>;

// Only a new submission changes the version. Compare canonical ID strings without converting audit targets to numbers.
const submissionVersion = sql<number>`coalesce((${db.select({ value: max(auditLogs.id) }).from(auditLogs).where(and(
  eq(auditLogs.targetType, "registration"),
  eq(auditLogs.targetId, sql`cast(${registrations.id} as char character set utf8mb4) collate utf8mb4_bin`),
  inArray(auditLogs.action, ["registration.enroll", "registration.reactivate"])
))}), 0)`.mapWith(Number);

function canCancel(status: Registration["status"], startsAt: Date, now: number) {
  return (status === "pending" || status === "approved") && startsAt.getTime() > now;
}

function hasNotStarted(currentEvent: Event, now: number) {
  return currentEvent.isUpcoming && currentEvent.startsAt.getTime() > now
    && (!currentEvent.endsAt || currentEvent.endsAt.getTime() > now);
}

async function withLockedRegistration<T>(
  { id, submissionVersion: expectedVersion }: SubmissionInput,
  ownerId: number | undefined,
  operation: (tx: RegistrationTransaction, event: Event, registration: Registration) => Promise<T>
) {
  const ownership = ownerId === undefined ? undefined : eq(registrations.userId, ownerId);
  // Resolve the parent outside the transaction; lock and revalidate the row only after its event.
  const [reference] = await db.select({ eventId: registrations.eventId }).from(registrations)
    .where(and(eq(registrations.id, id), ownership)).limit(1);
  if (!reference) throw new TRPCError({ code: "NOT_FOUND", message: "报名记录不存在" });
  return db.transaction(async (tx) => {
    const [event] = await tx.select().from(events).where(eq(events.id, reference.eventId)).for("update").limit(1);
    if (!event) throw new TRPCError({ code: "NOT_FOUND", message: "活动不存在" });
    const [registration] = await tx.select({ ...getTableColumns(registrations), submissionVersion }).from(registrations).where(and(
      eq(registrations.id, id), eq(registrations.eventId, event.id), ownership
    )).for("update").limit(1);
    if (!registration) throw new TRPCError({ code: "NOT_FOUND", message: "报名记录不存在" });
    if (registration.submissionVersion !== expectedVersion) {
      throw new TRPCError({ code: "CONFLICT", message: "报名记录已更新，请刷新后重试" });
    }
    return operation(tx, event, registration);
  });
}

async function decideRegistration(
  ctx: RegistrationContext,
  input: SubmissionInput | RejectionInput,
  status: "approved" | "rejected"
) {
  const { id } = input;
  return withLockedRegistration(input, undefined, async (tx, event, registration) => {
    // A repeated decision succeeds without another audit or notification, even after downlisting.
    if (registration.status === status) return { ok: true, id };
    if (registration.status !== "pending") {
      throw new TRPCError({ code: "CONFLICT", message: "该报名记录已处理或已取消" });
    }
    if (status === "approved" && (event.status !== "published" || !hasNotStarted(event, Date.now()))) {
      throw new TRPCError({ code: "CONFLICT", message: "活动不可用或已经开始，无法通过报名" });
    }
    const reviewNote = status === "rejected" ? (input as RejectionInput).reason : null;
    const reviewedAt = new Date();
    await tx.update(registrations).set({ status, reviewNote, reviewedAt }).where(eq(registrations.id, id));
    await tx.insert(auditLogs).values(buildAuditRecord({
      actor: ctx.user, context: ctx, action: status === "approved" ? "registration.approve" : "registration.reject",
      targetType: "registration", targetId: id,
      before: { eventId: event.id, status: registration.status },
      after: { eventId: event.id, status, hasReviewNote: Boolean(reviewNote) },
      reason: reviewNote ?? undefined
    }));
    // Registration decisions require notification delivery to commit with the decision and audit.
    await tx.insert(notifications).values({
      userId: registration.userId, notificationType: "event",
      title: status === "approved" ? "活动报名已通过" : "活动报名未通过",
      content: status === "approved"
        ? `「${event.title}」的报名已通过审核，请按时参加。`
        : `「${event.title}」的报名未通过审核：${reviewNote}`
    });
    return { ok: true, id };
  });
}

export const registrationsRouter = router({
  list: adminProcedure.query(async () => {
    // 联查活动标题，让审核表格能直接显示活动名而不是裸编号
    const items = await db
      .select({
        id: registrations.id,
        eventId: registrations.eventId,
        eventTitle: events.title,
        userId: registrations.userId,
        userName: registrations.userName,
        userEmail: registrations.userEmail,
        note: registrations.note,
        status: registrations.status,
        reviewNote: registrations.reviewNote,
        reviewedAt: registrations.reviewedAt,
        submissionVersion,
        createdAt: registrations.createdAt
      })
      .from(registrations)
      .innerJoin(events, eq(events.id, registrations.eventId))
      .orderBy(desc(registrations.createdAt));
    return { items: items.map((item) => ({ ...item, handledAt: item.reviewedAt })) };
  }),
  byEvent: authedProcedure.input(idInput).query(async ({ input, ctx }) => {
    const [row] = await db.select({
      id: registrations.id,
      status: registrations.status,
      reviewNote: registrations.reviewNote,
      reviewedAt: registrations.reviewedAt,
      submissionVersion
    }).from(events)
      .leftJoin(registrations, and(eq(registrations.eventId, events.id), eq(registrations.userId, ctx.user.id)))
      .where(and(eq(events.id, input.id), eq(events.status, "published"))).limit(1);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "活动不存在或尚未开放报名" });
    return { registration: row.id === null || row.status === null ? null
      : {
          id: row.id,
          status: row.status,
          reviewNote: row.reviewNote,
          reviewedAt: row.reviewedAt,
          submissionVersion: row.submissionVersion
        } };
  }),
  listMine: authedProcedure.query(async ({ ctx }) => {
    const items = await db
      .select({
        id: registrations.id,
        eventId: registrations.eventId,
        eventTitle: events.title,
        eventStartsAt: events.startsAt,
        eventStatus: events.status,
        eventEndsAt: events.endsAt,
        eventLocation: events.location,
        eventRegistrationDeadline: events.registrationDeadline,
        eventChangeNotice: events.changeNotice,
        status: registrations.status,
        reviewNote: registrations.reviewNote,
        reviewedAt: registrations.reviewedAt,
        submissionVersion,
        createdAt: registrations.createdAt
      })
      .from(registrations)
      .innerJoin(events, eq(events.id, registrations.eventId))
      .where(eq(registrations.userId, ctx.user.id))
      .orderBy(desc(registrations.createdAt));
    const now = Date.now();
    return { items: items.map((item) => ({
      ...item,
      eventTitle: item.eventStatus === "published" ? item.eventTitle : "活动暂不可用",
      eventStartsAt: item.eventStatus === "published" ? item.eventStartsAt : null,
      eventEndsAt: item.eventStatus === "published" ? item.eventEndsAt : null,
      eventLocation: item.eventStatus === "published" ? item.eventLocation : null,
      eventRegistrationDeadline: item.eventStatus === "published" ? item.eventRegistrationDeadline : null,
      eventChangeNotice: item.eventStatus === "published" ? item.eventChangeNotice : null,
      handledAt: item.reviewedAt,
      canCancel: canCancel(item.status, item.eventStartsAt, now)
    })) };
  }),
  enroll: authedProcedure.input(idInput.extend({
    userEmail: z.string().trim().email().max(160).optional(),
    note: z.string().trim().max(2_000).optional()
  })).mutation(async ({ input, ctx }) => {
    return db.transaction(async (tx) => {
      const [currentEvent] = await tx.select().from(events).where(eq(events.id, input.id)).for("update").limit(1);
      if (!currentEvent || currentEvent.status !== "published") {
        throw new TRPCError({ code: "NOT_FOUND", message: "活动不存在或尚未开放报名" });
      }
      const now = Date.now();
      if (!hasNotStarted(currentEvent, now)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "该活动已经开始或结束，无法报名" });
      }
      if (currentEvent.registrationDeadline && currentEvent.registrationDeadline.getTime() <= now) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "该活动报名已经截止" });
      }
      const [existing] = await tx.select().from(registrations).where(and(
        eq(registrations.eventId, input.id), eq(registrations.userId, ctx.user.id)
      )).for("update").limit(1);
      if (existing && existing.status !== "cancelled") {
        throw new TRPCError({ code: "CONFLICT", message: existing.status === "rejected"
          ? "该报名未通过审核，无法重新报名" : "你已经报名过该活动" });
      }
      if (currentEvent.capacity > 0) {
        const [registrationTotal] = await tx
          .select({ value: count() })
          .from(registrations)
          .where(and(
            eq(registrations.eventId, input.id),
            inArray(registrations.status, ["pending", "approved"])
          ));
        if ((registrationTotal?.value ?? 0) >= currentEvent.capacity) {
          throw new TRPCError({ code: "CONFLICT", message: "该活动报名名额已满" });
        }
      }
      const [account] = await tx.select({ email: users.email }).from(users).where(eq(users.id, ctx.user.id)).limit(1);
      const value = {
        eventId: input.id,
        userId: ctx.user.id,
        userName: ctx.user.name,
        userEmail: input.userEmail ?? account?.email ?? existing?.userEmail ?? `user-${ctx.user.id}@local.invalid`,
        note: input.note ?? null,
        status: "pending" as const,
        reviewNote: null,
        reviewedAt: null
      };
      let id: number;
      if (existing) {
        id = existing.id;
        await tx.update(registrations).set(value).where(eq(registrations.id, id));
      } else {
        const [result] = await tx.insert(registrations).values(value);
        id = Number(result.insertId);
      }
      const [audit] = await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: existing ? "registration.reactivate" : "registration.enroll",
        targetType: "registration", targetId: id,
        before: existing ? { eventId: currentEvent.id, status: existing.status } : null,
        after: { eventId: currentEvent.id, status: "pending" }
      }));
      return { ok: true, id, status: "pending" as const, submissionVersion: Number(audit.insertId) };
    }).catch((error: unknown) => {
      const cause = error instanceof Error && error.cause ? error.cause : error;
      if (typeof cause === "object" && cause && "code" in cause && cause.code === "ER_DUP_ENTRY") {
        throw new TRPCError({ code: "CONFLICT", message: "你已经报名过该活动" });
      }
      throw error;
    });
  }),
  cancel: authedProcedure.input(submissionInput).mutation(({ input, ctx }) =>
    withLockedRegistration(input, ctx.user.id, async (tx, event, registration) => {
      if (registration.status === "cancelled") return { ok: true, id: input.id, status: "cancelled" as const };
      if (registration.status !== "pending" && registration.status !== "approved") {
        throw new TRPCError({ code: "CONFLICT", message: "该报名状态无法取消" });
      }
      if (!canCancel(registration.status, event.startsAt, Date.now())) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "活动已经开始，无法取消报名" });
      }
      await tx.update(registrations).set({ status: "cancelled" }).where(eq(registrations.id, input.id));
      await tx.insert(auditLogs).values(buildAuditRecord({
        actor: ctx.user, context: ctx, action: "registration.cancel", targetType: "registration", targetId: input.id,
        before: { eventId: event.id, status: registration.status }, after: { eventId: event.id, status: "cancelled" }
      }));
      return { ok: true, id: input.id, status: "cancelled" as const };
    })),
  approve: adminProcedure.input(submissionInput).mutation(({ input, ctx }) => decideRegistration(ctx, input, "approved")),
  reject: adminProcedure.input(rejectionInput).mutation(({ input, ctx }) => decideRegistration(ctx, input, "rejected"))
});
