import { createTRPCClient, httpBatchLink, TRPCClientError } from "@trpc/client";
import type { AppRouter } from "../src/api/root.js";
import { eq, inArray } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { events, registrations } from "../src/db/schema.js";

const endpoint = process.env.API_URL ?? "http://127.0.0.1:8787/trpc";

// 该 smoke 会在同一目标数据库精确清理本轮测试数据，因此只允许
// 在目标 backend 容器或同机环境执行。禁止从开发机把 API_URL 指向
// 公网、同时却使用本地 DATABASE_URL，否则会写入远端却清理本地。
const endpointUrl = new URL(endpoint);
if (!["127.0.0.1", "localhost", "[::1]"].includes(endpointUrl.hostname)) {
  throw new Error("安全 smoke 只能在目标 backend 同机环境执行；禁止将 API_URL 指向远程地址。");
}

function createClient(token?: string) {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: endpoint,
        headers: token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : undefined
      })
    ]
  });
}

const passed: string[] = [];
function step(label: string) {
  passed.push(label);
  console.log(`✓ ${label}`);
}

async function expectRejected(promise: Promise<unknown>, code: string, label: string) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TRPCClientError && error.data?.code === code) {
      step(label);
      return;
    }
    throw new Error(`${label}：预期错误码 ${code}，实际 ${error instanceof TRPCClientError ? error.data?.code : error}`);
  }
  throw new Error(`${label}：本应被拒绝的请求却成功了`);
}

async function main() {
  const marker = `sec-${Date.now()}`;
  const guest = createClient();
  const smokeEventIds: number[] = [];
  let primaryFailure: unknown;

  try {

  // 1. 未登录访问登录接口
  await expectRejected(guest.feedback.listMine.query(), "UNAUTHORIZED", "游客访问登录用户接口被拒绝");
  await expectRejected(guest.expertApplications.list.query(), "UNAUTHORIZED", "游客访问管理接口被拒绝");
  await expectRejected(
    guest.chat.history.query({ sessionId: marker }),   // 问答已只剩 SSE 路径，越权探针改打同级鉴权的 history
    "UNAUTHORIZED",
    "游客使用智能问答被拒绝"
  );

  // 2. 错误密码不能登录，也不能降级为任何演示身份
  await expectRejected(
    guest.localAuth.login.mutate({ username: "admin", password: "WrongPassword!", expectedRole: "admin" }),
    "UNAUTHORIZED",
    "错误密码登录被拒绝"
  );

  const adminLogin = await guest.localAuth.login.mutate({ username: "admin", password: "Admin123!", expectedRole: "admin" });
  const admin = createClient(adminLogin.token);
  const memberLogin = await guest.localAuth.login.mutate({ username: "user", password: "User12345!", expectedRole: "user" });
  const member = createClient(memberLogin.token);

  // 3. 普通用户调用管理与专家接口
  await expectRejected(member.expertApplications.list.query(), "FORBIDDEN", "普通用户调用管理接口被拒绝");
  await expectRejected(member.resources.create.mutate({ title: "越权测试", subject: "工学", resourceType: "paper" }), "FORBIDDEN", "普通用户写入管理资源被拒绝");
  await expectRejected(member.consultations.listAssigned.query(), "FORBIDDEN", "普通用户访问专家工作台被拒绝");

  // 4. 专家归属边界：新建专家只能看到并回复本人会话
  const registration = await guest.localAuth.register.mutate({
    username: `${marker}-expert`,
    displayName: `安全验证专家 ${marker}`,
    password: "SecTest123!",
    email: `${marker}@security.test`,
    registrationRole: "expert",
    expertApplication: {
      title: "研究员",
      institution: "安全验证研究院",
      subject: "交叉学科",
      researchAreas: ["安全验证"]
    }
  });
  void registration;
  const createdAccount = (await admin.localAuth.listUsers.query({ keyword: `${marker}-expert`, page: 1, pageSize: 10 })).items.find((item) => item.username === `${marker}-expert`);
  if (!createdAccount) throw new Error("专家注册账号未出现在用户管理");
  await admin.localAuth.adminVerifyEmail.mutate({ userId: Number(createdAccount.userId) });
  const application = (await admin.expertApplications.list.query()).items.find((item) => item.userId === Number(createdAccount.userId));
  if (!application) throw new Error("专家注册未生成待审申请");
  await admin.expertApplications.approve.mutate({ id: application.id });
  const expertLogin = await guest.localAuth.login.mutate({ username: `${marker}-expert`, password: "SecTest123!", expectedRole: "expert" });
  const expert = createClient(expertLogin.token);

  const assigned = await expert.consultations.listAssigned.query();
  const expertsPage = await guest.experts.list.query({ subject: "交叉学科", page: 1, pageSize: 100 });
  const ownProfile = expertsPage.items.find((item) => item.name === `安全验证专家 ${marker}`);
  if (!ownProfile) throw new Error("审批后的专家档案未出现在公开列表");
  if (!assigned.items.every((item) => item.sessionId.startsWith(`expert-${ownProfile.id}-user-`))) {
    throw new Error("专家工作台出现了不属于本人的会话");
  }
  step("专家工作台只包含本人会话");
  await expectRejected(
    expert.consultations.reply.mutate({ sessionId: "expert-999999-user-1", content: "越权回复测试" }),
    "NOT_FOUND",
    "专家探测非本人或不存在会话时统一返回不存在"
  );

  // 5. 活动容量与结束时间边界
  const day = 24 * 60 * 60 * 1000;
  const fullEvent = await admin.events.create.mutate({
    title: `容量边界活动 ${marker}`,
    subject: "交叉学科",
    eventType: "seminar",
    location: "线上会议",
    startsAt: new Date(Date.now() + 7 * day),
    endsAt: new Date(Date.now() + 8 * day),
    organizer: "安全测试主办方", officialUrl: "https://events.example.edu",
    noticeUrl: "https://events.example.edu/notice", registrationUrl: "https://events.example.edu/register",
    registrationDeadline: new Date(Date.now() + 6 * day), agenda: ["09:00 安全测试活动"],
    guests: ["安全测试主讲人"], participationNotes: "测试参与方式", feeInfo: "免费",
    contactInfo: "events@example.edu", description: "安全测试活动详情",
    capacity: 1
  });
  smokeEventIds.push(fullEvent.id);
  await member.registrations.enroll.mutate({ id: fullEvent.id });
  await expectRejected(expert.registrations.enroll.mutate({ id: fullEvent.id }), "CONFLICT", "容量已满的活动报名被拒绝");
  await expectRejected(member.registrations.enroll.mutate({ id: fullEvent.id }), "CONFLICT", "重复报名被拒绝");

  const endedEvent = await admin.events.create.mutate({
    title: `已结束活动 ${marker}`,
    subject: "交叉学科",
    eventType: "seminar",
    location: "线上会议",
    startsAt: new Date(Date.now() - 8 * day),
    endsAt: new Date(Date.now() - 7 * day),
    organizer: "安全测试主办方", officialUrl: "https://events.example.edu",
    noticeUrl: "https://events.example.edu/notice", registrationUrl: "https://events.example.edu/register",
    registrationDeadline: new Date(Date.now() - 9 * day), agenda: ["09:00 安全测试活动"],
    guests: ["安全测试主讲人"], participationNotes: "测试参与方式", feeInfo: "免费",
    contactInfo: "events@example.edu", description: "安全测试活动详情",
    capacity: 100
  });
  smokeEventIds.push(endedEvent.id);
  await expectRejected(member.registrations.enroll.mutate({ id: endedEvent.id }), "BAD_REQUEST", "已结束的活动报名被拒绝");

  console.log(JSON.stringify({ ok: true, marker, checks: passed.length }, null, 2));
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    // 产品删除语义是可审计的软归档，不能为了 smoke 清理重新暴露物理删除 API。
    // 该脚本只精确清理本轮已成功创建的 marker 活动及报名；即使中途断言失败，
    // 也不会遗留测试业务对象。审计日志作为不可变证据始终保留。
    try {
      if (smokeEventIds.length > 0) {
        await db.transaction(async (tx) => {
          await tx.delete(registrations).where(inArray(registrations.eventId, smokeEventIds));
          for (const id of smokeEventIds) {
            await tx.delete(events).where(eq(events.id, id));
          }
        });
        step("本轮安全测试活动数据已精确清理");
      }
    } catch (cleanupError) {
      if (primaryFailure) {
        console.error("安全 smoke 主流程失败后，测试活动精确清理也失败：", cleanupError);
      } else {
        throw cleanupError;
      }
    } finally {
      try {
        await pool.end();
      } catch (poolError) {
        if (primaryFailure) {
          console.error("安全 smoke 主流程失败后，数据库连接池关闭也失败：", poolError);
        } else {
          throw poolError;
        }
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
