import { serve } from "@hono/node-server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { env } from "./env.js";
import { appRouter } from "./api/root.js";
import { signToken } from "./api/auth.js";
import { pool } from "./db/client.js";
import { createOAuthStart, finishOAuth, oauthConfigured } from "./oauth.js";
import { streamChatAnswer } from "./api/chat-stream.js";
import { rateLimit } from "./middleware/rate-limit.js";
import { bodyLimit, securityHeaders } from "./middleware/security.js";
import { breakerState } from "./lib/circuit-breaker.js";
import { createContext } from "./trpc.js";
import { startAgentRecoveryWorker } from "./lib/agent-loop.js";
import { startReplanGenerationRecoveryWorker } from "./lib/research-replan-generation-worker.js";
import { createWebSearchClient, isWebSearchConfigured } from "./lib/websearch.js";
import { MAX_RESEARCH_UPLOAD_BYTES, uploadResearchIngestion } from "./api/research-ingestion-upload.js";
import { MAX_WORD_IMPORT_BYTES, uploadResearchWordImport } from "./api/research-word-import.js";
import { downloadResearchWordArtifact } from "./api/research-word-download.js";
import { MAX_RESEARCH_IMAGE_UPLOAD_BYTES, uploadResearchImage } from "./api/research-image-upload.js";
import { downloadResearchImagePage } from "./api/research-image-content.js";
import {
  downloadExpertAvatar,
  MAX_EXPERT_AVATAR_UPLOAD_BYTES,
  uploadExpertAvatar
} from "./api/expert-avatar.js";
import { registerHonoRoute } from "./hono-access.js";

const app = new Hono();
const oauthStateCookie = "subject_agent_oauth_state";
const oauthVerifierCookie = "subject_agent_oauth_verifier";
const oauthSessionCookie = "subject_agent_oauth_session";
// Cookie 的 Secure 属性必须跟真实公开协议一致，而不是跟 NODE_ENV 猜测。
// 这样 HTTP 首次部署不会发出浏览器永远不回传的 Cookie，切到 HTTPS 后又会自动加固。
const secureCookie = new URL(env.FRONTEND_URL).protocol === "https:";

app.use(
  "*",
  cors({
    // localhost 与 127.0.0.1 是同一台机器的两种写法，浏览器却视为不同源。
    // 只放行其中一种的话，换个写法打开页面登录就全挂（报 CORS）。两种一并等价放行。
    origin: (origin) => {
      const allowed = new Set([
        env.CORS_ORIGIN,
        env.CORS_ORIGIN.replace("127.0.0.1", "localhost"),
        env.CORS_ORIGIN.replace("localhost", "127.0.0.1")
      ]);
      return allowed.has(origin) ? origin : env.CORS_ORIGIN;
    },
    allowHeaders: [
      "authorization",
      "content-type",
      "x-local-auth-token",
      "x-request-id",
      "x-file-name",
      "x-idempotency-key",
      "x-license-confirmed"
    ],
    allowMethods: ["GET", "POST", "OPTIONS"],
    credentials: true
  })
);

// 公网防护：安全响应头 + 请求体上限 + 按 IP 限流
app.use("*", securityHeaders);
app.use("/trpc/*", bodyLimit());
const defaultApiBodyLimit = bodyLimit();
app.use("/api/research-ingestions/upload", bodyLimit(MAX_RESEARCH_UPLOAD_BYTES));
app.use("/api/research-word/import", bodyLimit(MAX_WORD_IMPORT_BYTES));
app.use("/api/research-images/upload", bodyLimit(MAX_RESEARCH_IMAGE_UPLOAD_BYTES));
app.use("/api/expert-avatar/upload", bodyLimit(MAX_EXPERT_AVATAR_UPLOAD_BYTES));
app.use("/api/*", (c, next) => c.req.path === "/api/research-ingestions/upload" || c.req.path === "/api/research-word/import"
  || c.req.path === "/api/research-images/upload" || c.req.path === "/api/expert-avatar/upload"
  ? next() : defaultApiBodyLimit(c, next));
// 按 IP 限流。默认宽松到不影响正常使用，恶意刷量会被挡下。
app.use("/trpc/*", rateLimit({ scope: "trpc", windowMs: 60_000, max: Number(process.env.RATE_LIMIT_PER_MIN) || 600 }));
app.use("/api/chat/stream", rateLimit({ scope: "ai", windowMs: 60_000, max: Number(process.env.RATE_LIMIT_AI_PER_MIN) || 12 }));
app.use("/api/research-ingestions/upload", rateLimit({
  scope: "research-upload", windowMs: 60_000,
  max: Number(process.env.RATE_LIMIT_RESEARCH_UPLOAD_PER_MIN) || 30
}));
app.use("/api/research-word/import", rateLimit({
  scope: "research-word-import", windowMs: 60_000,
  max: Number(process.env.RATE_LIMIT_RESEARCH_WORD_IMPORT_PER_MIN) || 12
}));
app.use("/api/research-images/upload", rateLimit({
  scope: "research-image-upload", windowMs: 60_000,
  max: Number(process.env.RATE_LIMIT_RESEARCH_IMAGE_UPLOAD_PER_MIN) || 12
}));
app.use("/api/expert-avatar/upload", rateLimit({
  // 与科研图片共用图片上传限流桶，避免同一来源在两个入口叠加配额。
  scope: "research-image-upload", windowMs: 60_000,
  max: Number(process.env.RATE_LIMIT_RESEARCH_IMAGE_UPLOAD_PER_MIN) || 12
}));

// 流式问答（SSE）：逐字返回，前端打字机式显示
registerHonoRoute(app, "chatStream", streamChatAnswer);
registerHonoRoute(app, "researchIngestionUpload", uploadResearchIngestion);
registerHonoRoute(app, "researchWordImport", uploadResearchWordImport);
registerHonoRoute(app, "researchWordDownload", downloadResearchWordArtifact);
registerHonoRoute(app, "researchImageUpload", uploadResearchImage);
registerHonoRoute(app, "researchImageContent", downloadResearchImagePage);
registerHonoRoute(app, "expertAvatarUpload", uploadExpertAvatar);
registerHonoRoute(app, "expertAvatarContent", downloadExpertAvatar);

registerHonoRoute(app, "health", (c) =>
  c.json({
    ok: true,
    service: "library-subject-agent-api"
  })
);

// 就绪探针：负载均衡据此摘除异常实例；同时暴露模型熔断状态便于运维定位
registerHonoRoute(app, "healthReady", async (c) => {
  const breaker = breakerState();
  // 模型可达性必须单独探测并单独报告：
  // 只查数据库的探针在「模型服务已经挂掉」时依然返回 ok，会把故障藏起来。
  // 但模型不可用不等于站点不可用——除智能问答外的功能都正常，
  // 所以这里用独立字段呈现，不把整个探针拉成失败。
  const [model, search] = await Promise.all([probeModelReachable(), probeSearchReachable()]);
  try {
    await pool.query("SELECT 1");
    return c.json({
      ok: !breaker.open,
      database: "connected",
      llmBreaker: breaker.open ? "open" : "closed",
      model: model.status,
      search: search.status
    }, breaker.open ? 503 : 200);
  } catch {
    return c.json({
      ok: false, database: "disconnected",
      llmBreaker: breaker.open ? "open" : "closed",
      model: model.status, search: search.status
    }, 503);
  }
});

// SearXNG 会并发等待多个学术引擎；3 秒探针曾在实际 ECS 上把“52 条可用结果”误报为 timeout。
// 健康探针只在 60 秒缓存过期时执行一次，因此允许覆盖 SearXNG 的 12 秒上游窗口。
const searchProbeClient = createWebSearchClient({
  timeoutMs: Number(process.env.WEB_SEARCH_HEALTH_TIMEOUT_MS) || 15_000,
  maxAttempts: 1,
  breakerFailureThreshold: 2,
  breakerCooldownMs: 30_000
});
let searchProbeCache: { expiresAt: number; value: { status: string; detail?: string } } | undefined;
let searchProbeInFlight: Promise<{ status: string; detail?: string }> | undefined;

async function probeSearchReachable(): Promise<{ status: string; detail?: string }> {
  if (!isWebSearchConfigured()) return { status: "not_configured", detail: "未配置联网检索，问答会按本地资料降级" };
  if (searchProbeCache && searchProbeCache.expiresAt > Date.now()) return searchProbeCache.value;
  if (searchProbeInFlight) return searchProbeInFlight;
  searchProbeInFlight = searchProbeClient.search("open access scholarly communication", { intent: "academic", limit: 1 })
    .then((result) => {
      const value = result.status === "ok"
        ? { status: "reachable" }
        : result.status === "empty"
          ? { status: "reachable_empty", detail: "检索服务可达，但探针未命中结果" }
          : result.status === "degraded"
            ? { status: "degraded", detail: `部分引擎受限（${result.metadata.unresponsiveEngines.length}）` }
            : { status: "unreachable", detail: result.metadata.errorCategory ?? "unknown" };
      searchProbeCache = { expiresAt: Date.now() + 60_000, value };
      return value;
    })
    .finally(() => { searchProbeInFlight = undefined; });
  return searchProbeInFlight;
}

// 模型可达性探测：只看端点能否连通，不真的生成内容，避免探针本身消耗额度
async function probeModelReachable(): Promise<{ status: string; detail?: string }> {
  const base = process.env.LLM_BASE_URL?.trim();
  if (!base) return { status: "not_configured", detail: "未配置模型接口，智能问答会提示正在接入中" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(`${base.replace(/\/$/, "")}/models`, {
      signal: controller.signal,
      headers: process.env.LLM_API_KEY ? { authorization: `Bearer ${process.env.LLM_API_KEY}` } : undefined
    });
    if (response.ok) return { status: "reachable" };
    return { status: "unreachable", detail: `模型接口返回 ${response.status}` };
  } catch (error) {
    return {
      status: "unreachable",
      detail: `连不上模型接口：${error instanceof Error ? error.message.slice(0, 80) : "未知原因"}`
    };
  } finally {
    clearTimeout(timer);
  }
}

registerHonoRoute(app, "healthDatabase", async (c) => {
  try {
    await pool.query("SELECT 1");
    return c.json({ ok: true, database: "mysql", status: "connected" });
  } catch (error) {
    return c.json(
      {
        ok: false,
        database: "mysql",
        status: "disconnected",
        message: error instanceof Error ? error.message : "数据库连接失败"
      },
      503
    );
  }
});

registerHonoRoute(app, "oauthStart", (c) => {
  if (!oauthConfigured()) {
    return c.json({ ok: false, message: "第三方认证尚未配置" }, 503);
  }
  const start = createOAuthStart();
  const transientCookie = {
    httpOnly: true,
    secure: secureCookie,
    sameSite: "Lax" as const,
    path: "/",
    maxAge: 600
  };
  setCookie(c, oauthStateCookie, start.state, transientCookie);
  setCookie(c, oauthVerifierCookie, start.verifier, transientCookie);
  return c.redirect(start.authorizationUrl);
});

registerHonoRoute(app, "oauthCallback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  const expectedState = getCookie(c, oauthStateCookie);
  const verifier = getCookie(c, oauthVerifierCookie);
  if (!code || !state || !expectedState || !verifier || state !== expectedState) {
    return c.json({ ok: false, message: "第三方认证状态无效或已过期" }, 400);
  }
  try {
    const user = await finishOAuth(code, verifier);
    const token = await signToken(user.id, user.role, user.name, 1, "oauth");
    setCookie(c, oauthSessionCookie, token, {
      httpOnly: true,
      secure: secureCookie,
      sameSite: "Lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7
    });
    deleteCookie(c, oauthStateCookie, { path: "/" });
    deleteCookie(c, oauthVerifierCookie, { path: "/" });
    return c.redirect(`${env.FRONTEND_URL}/#/`);
  } catch {
    return c.json({ ok: false, message: "第三方认证失败，请联系平台管理员检查OAuth配置" }, 502);
  }
});

registerHonoRoute(app, "oauthLogout", (c) => {
  deleteCookie(c, oauthSessionCookie, { path: "/" });
  return c.json({ ok: true });
});

registerHonoRoute(app, "root", (c) =>
  c.json({
    name: "高校图书馆学科智能体平台 API",
    health: "/health",
    databaseHealth: "/health/database",
    trpc: "/trpc"
  })
);

app.all("/trpc/*", (c) =>
  fetchRequestHandler({
    endpoint: "/trpc",
    req: c.req.raw,
    router: appRouter,
    createContext
  })
);

app.onError((error, c) => {
  console.error(error);
  return c.json({ ok: false, message: "服务器处理请求失败" }, 500);
});

serve(
  {
    fetch: app.fetch,
    port: env.PORT
  },
  (info) => {
    console.log(`Hono API server listening on http://127.0.0.1:${info.port}`);
  }
);

// Agent 执行与 HTTP/SSE 连接解耦；启动立即扫描 pending/过期租约，之后周期恢复。
// 定时器 unref，不阻止进程正常退出。
startAgentRecoveryWorker();
startReplanGenerationRecoveryWorker();
