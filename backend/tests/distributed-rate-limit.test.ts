import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createFixedWindowLimiter, MemoryCounterStore } from "../src/lib/distributed-rate-limit.ts";
import { addressHash, clientAddress } from "../src/lib/client-address.ts";

test("固定窗口限流在跨请求共享计数并返回重试时间", async () => {
  const limit = createFixedWindowLimiter(new MemoryCounterStore());
  assert.deepEqual(await limit("login:ip:a", 2, 60_000), {
    allowed: true, remaining: 1, retryAfterSeconds: 60
  });
  assert.equal((await limit("login:ip:a", 2, 60_000)).allowed, true);
  const rejected = await limit("login:ip:a", 2, 60_000);
  assert.equal(rejected.allowed, false);
  assert.equal(rejected.remaining, 0);
  assert.ok(rejected.retryAfterSeconds > 0);
});

test("账号与来源地址使用不同维度的计数桶", async () => {
  const limit = createFixedWindowLimiter(new MemoryCounterStore());
  await limit("login:account:alice", 1, 60_000);
  assert.equal((await limit("login:account:alice", 1, 60_000)).allowed, false);
  assert.equal((await limit("login:ip:203.0.113.1", 1, 60_000)).allowed, true);
});

test("客户端地址只信任受控 Nginx 覆盖头，伪造 Cloudflare/XFF 无法轮换限流桶", () => {
  const previous = process.env.TRUST_PROXY_CLIENT_IP;
  try {
    process.env.TRUST_PROXY_CLIENT_IP = "true";
    const headers = new Headers({
      "x-subject-agent-client-ip": "203.0.113.8",
      "cf-connecting-ip": "198.51.100.77",
      "x-real-ip": "198.51.100.78",
      "x-forwarded-for": "198.51.100.79, 172.18.0.2"
    });
    assert.equal(clientAddress(headers), "203.0.113.8");
    const hashed = addressHash(clientAddress(headers));
    assert.equal(hashed?.length, 64);
    assert.ok(!hashed?.includes("203.0.113.8"));
    assert.equal(clientAddress(new Headers({
      "cf-connecting-ip": "198.51.100.77",
      "x-real-ip": "198.51.100.78",
      "x-forwarded-for": "198.51.100.79"
    })), null, "没有受控覆盖头时不得信任客户端可写代理头");
    assert.equal(clientAddress(new Headers({ "x-subject-agent-client-ip": "not-an-ip" })), null);
    process.env.TRUST_PROXY_CLIENT_IP = "false";
    assert.equal(clientAddress(headers), null, "直接暴露 backend 时默认不信任任何代理头");
  } finally {
    if (previous === undefined) delete process.env.TRUST_PROXY_CLIENT_IP;
    else process.env.TRUST_PROXY_CLIENT_IP = previous;
  }
});

test("生产网关覆盖规范地址头且 tRPC、AI、上传使用互不干扰的限流桶", () => {
  const nginx = readFileSync(new URL("../../deploy/nginx.conf", import.meta.url), "utf8");
  assert.equal((nginx.match(/proxy_set_header X-Subject-Agent-Client-IP \$remote_addr;/g) ?? []).length, 9);
  assert.match(nginx, /location = \/api\/research-word\/import \{[\s\S]*client_max_body_size 32m;[\s\S]*limit_req zone=api/s);
  assert.match(nginx, /location = \/api\/research-images\/upload \{[\s\S]*client_max_body_size 25m;[\s\S]*limit_req zone=api/s);
  assert.match(nginx, /location = \/api\/expert-avatar\/upload \{[\s\S]*client_max_body_size 5m;[\s\S]*limit_req zone=api/s);
  assert.match(nginx, /location \^~ \/api\/research-word\/versions\/ \{[\s\S]*limit_req zone=api/s);
  assert.match(nginx, /location \^~ \/api\/research-images\/pages\/ \{[\s\S]*limit_req zone=api/s);
  assert.ok(!nginx.includes("proxy_set_header CF-Connecting-IP $http_cf_connecting_ip"));
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  for (const scope of [
    'scope: "trpc"',
    'scope: "ai"',
    'scope: "research-upload"',
    'scope: "research-word-import"',
    'scope: "research-image-upload"'
  ]) {
    assert.ok(index.includes(scope), `缺少独立限流桶 ${scope}`);
  }
});
