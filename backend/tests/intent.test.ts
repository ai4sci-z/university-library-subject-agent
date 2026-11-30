// detectIntent 的单元测试（被测代码：src/lib/intent.ts）。
// 这里验证的是"逐轮相关性闸门"的核心承诺：
// 用户选了功能/学科只是偏好，寒暄、事务性问题、概念型问题都不该被硬套模板。
// 运行方式：npm test（node 内置 node:test + tsx，无新增依赖）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { detectIntent } from "../src/lib/intent.ts";

test("寒暄绕过功能模板与学科视角", () => {
  // 改造前的真实 bug：选中「综述辅助」后问「你好」，回了一份五段式综述模板
  const result = detectIntent("你好", "综述辅助", { 综述辅助: "综述模板指引" }, "医学");
  assert.equal(result.kind, "greeting");
  assert.equal(result.feature, undefined, "寒暄时不应有生效功能");
  assert.equal(result.applySubject, false, "寒暄时不应套学科视角");
  assert.equal(result.maxTokens, 120, "寒暄回复应限制在很小的输出预算");
});

test("事务性问题（图书馆几点开门）绕过学科视角", () => {
  // 改造前的真实 bug：选中「医学」后问开馆时间，被硬套循证医学视角
  const result = detectIntent("图书馆几点开门", "综述辅助", undefined, "医学");
  assert.equal(result.kind, "plain");
  assert.equal(result.applySubject, false);
  assert.match(result.reason, /事务性/);
});

test("意图不明的短句转为追问澄清", () => {
  const result = detectIntent("帮帮我", undefined, undefined, "医学");
  assert.equal(result.kind, "plain");
  assert.equal(result.applySubject, false);
  assert.match(result.reason, /意图不明/);
});

test("选中综述辅助且提问确实是综述类时，功能生效", () => {
  const result = detectIntent(
    "帮我梳理人工智能教育应用的研究现状",
    "综述辅助",
    { 综述辅助: "这是综述指引" }
  );
  assert.equal(result.kind, "feature");
  assert.equal(result.feature, "综述辅助");
  assert.equal(result.guide, "这是综述指引", "功能生效时应使用该功能自己的指引");
  assert.equal(result.maxTokens, 6000, "功能输出需要更大的 token 预算");
});

test("选中文稿润色但没给原文时，改为请求原文而不是凭空编造", () => {
  const result = detectIntent("帮我润色一下", "文稿润色");
  assert.equal(result.kind, "plain");
  assert.match(result.reason, /未提供原文/);
  assert.match(result.guide, /粘贴/, "指引应引导用户粘贴待处理文字");
  assert.equal(result.maxTokens, 160);
});

test("选中文稿润色且带了引号原文时，功能正常生效", () => {
  const result = detectIntent("请帮我润色：“人工智能正在改变教育”", "文稿润色");
  assert.equal(result.kind, "feature");
  assert.equal(result.feature, "文稿润色");
});

test("概念型提问（什么是 X）即使选了综述辅助也绕过模板", () => {
  // 「什么是文献综述」含「综述」二字，功能判据本会命中，
  // 但概念型判定优先——用户要的是解释，不是一份综述报告
  const result = detectIntent("什么是文献综述", "综述辅助");
  assert.equal(result.kind, "plain");
  assert.match(result.reason, /概念型/);
});

test("普通学术提问在选了学科时仍套用学科视角", () => {
  const result = detectIntent("量子计算的基本原理有哪些", undefined, undefined, "物理学");
  assert.equal(result.kind, "plain");
  assert.equal(result.applySubject, true, "学术性提问应保留学科偏好");
});
