import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConsultationSessions } from "../src/lib/consultation-sessions.ts";

test("咨询会话由服务端按待回复优先、最近活动倒序聚合", () => {
  const sessions = buildConsultationSessions([
    {
      id: 6,
      sessionId: "expert-8-user-32",
      role: "expert",
      content: "已经回复",
      createdAt: new Date("2026-08-24T11:00:00.000Z"),
      userId: 32,
      userName: "陈同学"
    },
    {
      id: 5,
      sessionId: "expert-8-user-32",
      role: "user",
      content: "较新的已回复咨询",
      createdAt: new Date("2026-08-24T10:00:00.000Z"),
      userId: 32,
      userName: "陈同学"
    },
    {
      id: 4,
      sessionId: "expert-8-user-31",
      role: "user",
      content: "等待回复的问题",
      createdAt: new Date("2026-08-24T09:00:00.000Z"),
      userId: 31,
      userName: "李同学"
    },
    {
      id: 3,
      sessionId: "expert-8-user-30",
      role: "user",
      content: "更早的等待回复问题",
      createdAt: new Date("2026-08-24T08:00:00.000Z"),
      userId: 30,
      userName: null
    }
  ]);

  assert.deepEqual(sessions.map((session) => session.sessionId), [
    "expert-8-user-31",
    "expert-8-user-30",
    "expert-8-user-32"
  ]);
  assert.deepEqual(sessions.map((session) => session.status), ["awaiting_reply", "awaiting_reply", "answered"]);
  assert.equal(sessions[0]?.userLabel, "李同学");
  assert.equal(sessions[1]?.userLabel, "用户 30");
  assert.deepEqual(sessions[2]?.messages.map((message) => message.id), [5, 6]);
});

test("咨询会话不会把未知角色误判为已由专家回复", () => {
  const [session] = buildConsultationSessions([
    {
      id: 1,
      sessionId: "expert-9-user-41",
      role: "user",
      content: "用户提问",
      createdAt: new Date("2026-08-24T08:00:00.000Z"),
      userId: 41,
      userName: ""
    },
    {
      id: 2,
      sessionId: "expert-9-user-41",
      role: "assistant",
      content: "异常历史消息",
      createdAt: new Date("2026-08-24T08:01:00.000Z"),
      userId: 41,
      userName: ""
    }
  ]);

  assert.equal(session?.status, "awaiting_reply");
  assert.equal(session?.userLabel, "用户 41");
});
