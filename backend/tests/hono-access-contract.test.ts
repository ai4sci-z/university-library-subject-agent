import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Hono } from "hono";
import {
  HONO_ACCESS_MANIFEST,
  registerHonoRoute,
  type HonoRouteId
} from "../src/hono-access.ts";

const expectedManifest = {
  chatStream: { method: "POST", path: "/api/chat/stream", access: "authed" },
  researchIngestionUpload: { method: "POST", path: "/api/research-ingestions/upload", access: "authed" },
  researchWordImport: { method: "POST", path: "/api/research-word/import", access: "authed" },
  researchWordDownload: { method: "GET", path: "/api/research-word/versions/:versionPublicId/download", access: "authed" },
  researchImageUpload: { method: "POST", path: "/api/research-images/upload", access: "authed" },
  researchImageContent: { method: "GET", path: "/api/research-images/pages/:pagePublicId/content", access: "authed" },
  expertAvatarUpload: { method: "POST", path: "/api/expert-avatar/upload", access: "authed" },
  expertAvatarContent: { method: "GET", path: "/api/expert-avatar/:sha256/content", access: "public" },
  health: { method: "GET", path: "/health", access: "public" },
  healthReady: { method: "GET", path: "/health/ready", access: "public" },
  healthDatabase: { method: "GET", path: "/health/database", access: "public" },
  oauthStart: { method: "GET", path: "/auth/oauth/start", access: "public" },
  oauthCallback: { method: "GET", path: "/auth/oauth/callback", access: "public" },
  oauthLogout: { method: "POST", path: "/auth/oauth/logout", access: "public" },
  root: { method: "GET", path: "/", access: "public" }
} as const;

test("15 个原生 Hono 接口逐项登记方法、路径和权限层级", () => {
  assert.deepEqual(HONO_ACCESS_MANIFEST, expectedManifest);
  const routeKeys = Object.values(HONO_ACCESS_MANIFEST).map(({ method, path }) => `${method} ${path}`);
  assert.equal(new Set(routeKeys).size, routeKeys.length, "方法与路径不得重复登记");
});

test("受保护原生接口在进入处理器前统一拒绝匿名请求", async () => {
  for (const [id, definition] of Object.entries(HONO_ACCESS_MANIFEST) as [HonoRouteId, typeof HONO_ACCESS_MANIFEST[HonoRouteId]][]) {
    if (definition.access !== "authed") continue;
    const app = new Hono();
    let handlerCalled = false;
    registerHonoRoute(app, id, (c) => {
      handlerCalled = true;
      return c.json({ ok: true });
    });
    const response = await app.request(`http://localhost${definition.path}`, { method: definition.method });
    assert.equal(response.status, 401, `${definition.method} ${definition.path} 必须拒绝匿名请求`);
    assert.equal(handlerCalled, false, `${definition.method} ${definition.path} 的业务处理器不应在拒绝后执行`);
    assert.deepEqual(await response.json(), { ok: false, message: "需要登录后访问" });
  }
});

test("index 只能从权威清单注册原生接口，新增直连路由会使门禁失败", () => {
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const registered = [...index.matchAll(/registerHonoRoute\(app,\s*"([A-Za-z0-9]+)"/g)].map((match) => match[1]).sort();
  assert.deepEqual(registered, Object.keys(HONO_ACCESS_MANIFEST).sort(), "每个清单项必须且只能注册一次");
  assert.doesNotMatch(index, /app\.(?:get|post|put|patch|delete)\s*\(/, "原生接口不得绕过 registerHonoRoute");
});

test("同一清单项不能在同一个应用重复注册", () => {
  const app = new Hono();
  registerHonoRoute(app, "health", (c) => c.json({ ok: true }));
  assert.throws(
    () => registerHonoRoute(app, "health", (c) => c.json({ ok: true })),
    /重复注册/
  );
});
