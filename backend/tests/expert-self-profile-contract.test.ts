import assert from "node:assert/strict";
import test from "node:test";
import { expertSelfUpdateInput } from "../src/api/experts.js";

test("专家本人资料更新契约严格裁剪、trim并限制邮箱及字段边界", () => {
  const parsed = expertSelfUpdateInput.parse({
    title: "  教授  ",
    institution: "  测试大学  ",
    email: "  expert@example.edu.cn  ",
    phone: "  13800000000  ",
    office: "  图书馆 301  ",
    bio: "  自制简介  ",
    researchAreas: ["  知识组织  ", "数字人文"]
  });
  assert.deepEqual(parsed, {
    title: "教授",
    institution: "测试大学",
    email: "expert@example.edu.cn",
    phone: "13800000000",
    office: "图书馆 301",
    bio: "自制简介",
    researchAreas: ["知识组织", "数字人文"]
  });
  assert.equal(expertSelfUpdateInput.safeParse({ email: "not-email" }).success, false);
  assert.equal(expertSelfUpdateInput.safeParse({ title: "x".repeat(121) }).success, false);
  assert.equal(expertSelfUpdateInput.safeParse({ office: "x".repeat(161) }).success, false);
  assert.equal(expertSelfUpdateInput.safeParse({ researchAreas: Array.from({ length: 21 }, () => "方向") }).success, false);
  assert.equal(expertSelfUpdateInput.safeParse({ verified: true }).success, false,
    "本人接口新增字段时必须显式审阅，不能静默吞掉越权字段");
});
