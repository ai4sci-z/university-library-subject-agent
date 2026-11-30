import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildLoginUrl,
  roleSatisfiesLoginRequest,
  sanitizeReturnTo
} from "../../frontend/src/lib/auth-navigation.ts";

test("登录回跳只接受站内路径并拒绝开放重定向", () => {
  assert.equal(sanitizeReturnTo("/agent?mode=review#latest"), "/agent?mode=review#latest");
  for (const unsafe of [
    "https://outside.example/path",
    "//outside.example/path",
    "/\\outside.example/path",
    "javascript:alert(1)",
    "/login?returnTo=/agent"
  ]) {
    assert.equal(sanitizeReturnTo(unsafe), "/", unsafe);
  }
});

test("共享登录地址同时保留安全回跳与角色", () => {
  const url = new URL(buildLoginUrl({ returnTo: "/admin/users?page=2", role: "admin" }), "https://subject-agent.local");
  assert.equal(url.pathname, "/login");
  assert.equal(url.searchParams.get("returnTo"), "/admin/users?page=2");
  assert.equal(url.searchParams.get("role"), "admin");
  assert.equal(buildLoginUrl(), "/login");
});

test("登录页只允许满足目标角色的现有会话自动回跳", () => {
  assert.equal(roleSatisfiesLoginRequest("user", "user"), true);
  assert.equal(roleSatisfiesLoginRequest("expert", "user"), true);
  assert.equal(roleSatisfiesLoginRequest("admin", "user"), true);
  assert.equal(roleSatisfiesLoginRequest("user", "expert"), false);
  assert.equal(roleSatisfiesLoginRequest("expert", "expert"), true);
  assert.equal(roleSatisfiesLoginRequest("admin", "expert"), true);
  assert.equal(roleSatisfiesLoginRequest("user", "admin"), false);
  assert.equal(roleSatisfiesLoginRequest("expert", "admin"), false);
  assert.equal(roleSatisfiesLoginRequest("admin", "admin"), true);
  assert.equal(roleSatisfiesLoginRequest("guest", "user"), false);
  assert.equal(roleSatisfiesLoginRequest(null, "user"), false);
});
