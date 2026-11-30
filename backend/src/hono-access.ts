import type { Context as HonoContext, Handler, Hono } from "hono";
import { KICKED_MESSAGE } from "./lib/session-version.js";
import { createContext, type Context as AuthContext, type ProcedureAccessTier } from "./trpc.js";

export type HonoAccessTier = Extract<ProcedureAccessTier, "public" | "authed">;

/**
 * 原生 Hono 接口的权威权限清单。
 *
 * 路由只能通过 registerHonoRoute 注册。这样路径、方法、权限标签和真正执行的
 * 登录中间件来自同一份声明，不会出现“文档写着需登录，实际忘记挂门禁”的假绿。
 */
export const HONO_ACCESS_MANIFEST = {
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
} as const satisfies Record<string, { method: "GET" | "POST"; path: string; access: HonoAccessTier }>;

export type HonoRouteId = keyof typeof HONO_ACCESS_MANIFEST;

// 中间件和处理器共享一次令牌/会话版本解析，避免受保护接口为鉴权多查一次数据库。
const requestContexts = new WeakMap<Request, Promise<AuthContext>>();

export function getHonoRequestContext(c: HonoContext): Promise<AuthContext> {
  const request = c.req.raw;
  const existing = requestContexts.get(request);
  if (existing) return existing;
  const created = createContext({ req: request } as Parameters<typeof createContext>[0]);
  requestContexts.set(request, created);
  return created;
}

async function requireHonoAuthenticated(c: HonoContext, next: () => Promise<void>) {
  const ctx = await getHonoRequestContext(c);
  if (!ctx.user) {
    return c.json({ ok: false, message: ctx.kicked ? KICKED_MESSAGE : "需要登录后访问" }, 401);
  }
  await next();
}

const registeredRoutes = new WeakMap<Hono, Set<HonoRouteId>>();

export function registerHonoRoute(app: Hono, id: HonoRouteId, handler: Handler): void {
  const seen = registeredRoutes.get(app) ?? new Set<HonoRouteId>();
  if (seen.has(id)) throw new Error(`原生 Hono 接口重复注册：${id}`);
  seen.add(id);
  registeredRoutes.set(app, seen);

  const definition = HONO_ACCESS_MANIFEST[id];
  if (definition.access === "authed") {
    app.on(definition.method, definition.path, requireHonoAuthenticated, handler);
    return;
  }
  app.on(definition.method, definition.path, handler);
}
