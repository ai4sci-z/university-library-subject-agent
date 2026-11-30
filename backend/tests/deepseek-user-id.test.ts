import assert from "node:assert/strict";
import test from "node:test";
import { deepSeekProviderUserId } from "../src/lib/deepseek-user-id.js";

const SECRET_A = "a".repeat(64);
const SECRET_B = "b".repeat(64);

test("DeepSeek user_id 是稳定、合法且不可逆的匿名 HMAC 标识", () => {
  const first = deepSeekProviderUserId(121212, "chat", SECRET_A);
  const second = deepSeekProviderUserId(121212, "chat", SECRET_A);
  assert.equal(first, second);
  assert.match(first, /^[A-Za-z0-9_-]+$/);
  assert.equal(first.length, 42);
  assert.ok(!first.includes("121212"));
});

test("不同用户、作用域或部署密钥不会共享 DeepSeek 调度标识", () => {
  const baseline = deepSeekProviderUserId(1, "chat", SECRET_A);
  assert.notEqual(deepSeekProviderUserId(2, "chat", SECRET_A), baseline);
  assert.notEqual(deepSeekProviderUserId(1, "research_42", SECRET_A), baseline);
  assert.notEqual(deepSeekProviderUserId(1, "chat", SECRET_B), baseline);
});

test("非法内部 ID、作用域和弱密钥被拒绝", () => {
  assert.throws(() => deepSeekProviderUserId(0, "chat", SECRET_A));
  assert.throws(() => deepSeekProviderUserId(1, "含个人信息", SECRET_A));
  assert.throws(() => deepSeekProviderUserId(1, "chat", "x".repeat(31)));
});
