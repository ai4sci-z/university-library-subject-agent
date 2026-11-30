import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  DEFAULT_TEST_ACCOUNT_PASSWORD,
  assertLocalOnly,
  hashPassword,
  localAccountNeedsRefresh,
  testAccounts,
  verifyPassword
} from "../scripts/bootstrap-test-accounts.ts";

const backendRoot = fileURLToPath(new URL("..", import.meta.url));
const bootstrapScript = fileURLToPath(new URL("../scripts/bootstrap-test-accounts.ts", import.meta.url));
const bulkSeedScript = fileURLToPath(new URL("../scripts/seed-bulk-data.ts", import.meta.url));

test("本地验收账号默认用户名、角色和密码约定固定", () => {
  const accounts = testAccounts({});
  assert.deepEqual(accounts.map(({ username, role }) => [username, role]), [
    ["user", "user"],
    ["expert", "expert"],
    ["admin", "admin"]
  ]);
  assert.ok(DEFAULT_TEST_ACCOUNT_PASSWORD === ["12", "12", "12"].join(""));
});

test("账号状态未变化时无需重写密码哈希或递增会话版本", async () => {
  const account = testAccounts({})[0];
  const passwordHash = await hashPassword(DEFAULT_TEST_ACCOUNT_PASSWORD);
  const current = {
    ...account,
    passwordHash,
    status: "active" as const,
    failedLoginCount: 0,
    lastFailedLoginAt: null,
    lockedUntil: null,
    mustChangePassword: false
  };

  assert.equal(await verifyPassword(DEFAULT_TEST_ACCOUNT_PASSWORD, passwordHash), true);
  assert.equal(await verifyPassword("not-the-password", passwordHash), false);
  assert.equal(await localAccountNeedsRefresh(current, account, DEFAULT_TEST_ACCOUNT_PASSWORD), false);
  assert.equal(await localAccountNeedsRefresh({ ...current, status: "disabled" }, account, DEFAULT_TEST_ACCOUNT_PASSWORD), true);
  assert.equal(await localAccountNeedsRefresh(current, account, "changed-password"), true);
});

test("生产环境硬拒绝测试账号和两类本地演示数据脚本", () => {
  assert.throws(() => assertLocalOnly("production"), /生产环境拒绝/);

  for (const script of [bootstrapScript, bulkSeedScript]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", script], {
      cwd: backendRoot,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        NODE_ENV: "production",
        DATABASE_URL: "mysql://local-test:test-only-root-password@127.0.0.1:1/seed_guard_test"
      }
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, `${script} 应在 production 下拒绝执行`);
    assert.match(output, /生产环境拒绝/);
    assert.doesNotMatch(output, /ECONNREFUSED|seed_guard_test|[a-f0-9]{128}/i);
  }
});

test("账号引导日志不引用明文密码或密码哈希", () => {
  const source = readFileSync(bootstrapScript, "utf8");
  const consoleCalls = Array.from(source.matchAll(/console\.(?:log|error)\((.*?)\);/gs), (match) => match[1]);
  assert.ok(consoleCalls.length > 0);
  assert.doesNotMatch(consoleCalls.join("\n"), /121212|password(?:Hash)?|DEFAULT_TEST_ACCOUNT_PASSWORD/i);
});
