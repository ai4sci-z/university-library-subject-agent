import assert from "node:assert/strict";
import { test } from "node:test";
import { chatHistoryInput } from "../src/api/chat.js";
import { chatStreamInput } from "../src/api/chat-stream.js";
import { consultationReplyInput, parseConsultationSessionId } from "../src/api/consultations.js";

test("普通问答的历史和流式入口都拒绝专家咨询会话命名空间", () => {
  for (const sessionId of ["expert-1-user-2", "expert-1-user-2-legacy", "expert-"]) {
    assert.equal(chatHistoryInput.safeParse({ sessionId }).success, false, sessionId);
    assert.equal(chatStreamInput.safeParse({ question: "普通问题", sessionId }).success, false, sessionId);
  }

  assert.equal(chatHistoryInput.safeParse({ sessionId: "chat-1" }).success, true);
  assert.equal(chatStreamInput.safeParse({ question: "普通问题", sessionId: "chat-1" }).success, true);
});

test("咨询回复会话号必须是规范的专家与用户绑定格式", () => {
  assert.deepEqual(parseConsultationSessionId("expert-12-user-34"), { expertId: 12, userId: 34 });
  for (const sessionId of [
    "expert-0-user-34",
    "expert-12-user-0",
    "expert-012-user-34",
    "expert-12-user-034",
    "expert-12-user-34-suffix",
    "expert-user-34",
    "chat-12-user-34"
  ]) {
    assert.equal(parseConsultationSessionId(sessionId), null, sessionId);
  }
});

test("咨询回复输入不接受客户端指定收件人", () => {
  assert.equal(consultationReplyInput.safeParse({
    sessionId: "expert-12-user-34",
    content: "回复内容",
    userId: 999
  }).success, false);
  assert.equal(consultationReplyInput.safeParse({
    sessionId: "expert-12-user-34",
    content: "回复内容"
  }).success, true);
});
