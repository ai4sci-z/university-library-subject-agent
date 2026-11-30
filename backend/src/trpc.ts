import { initTRPC, TRPCError } from "@trpc/server";
import { randomUUID } from "node:crypto";
import { jwtVerify } from "jose";
import type { FetchCreateContextFnOptions } from "@trpc/server/adapters/fetch";
import { env } from "./env.js";
import { currentRole, currentSessionState, KICKED_MESSAGE } from "./lib/session-version.js";
import { addressHash, clientAddress } from "./lib/client-address.js";
import { ResearchPlanContentUnavailableError } from "./lib/research-plan-errors.js";

export type UserRole = "user" | "admin" | "expert";

export interface SessionUser {
  id: number;
  name: string;
  role: UserRole;
  /** 签发令牌时的会话版本（单设备登录用）。旧令牌可能没有，视作版本 0 */
  sessionVersion?: number;
}

export interface Context {
  user: SessionUser | null;
  authMethod: "local" | "oauth" | null;
  /** 为 true 表示令牌本身有效，但已被更晚的登录顶掉（单设备互踢） */
  kicked?: boolean;
  /** 仅保留来源地址哈希，供多维限流与安全审计使用。 */
  clientAddressHash?: string | null;
  /** 单次请求关联标识，仅接收安全字符；缺失时服务端生成。 */
  requestId?: string;
}

export type ProcedureAccessTier = "public" | "authed" | "expert" | "admin";
export interface ProcedureMeta {
  /** 权威接口权限标签；发布门禁会把全部叶 procedure 与显式清单逐项比对。 */
  access: ProcedureAccessTier;
}

async function verifyJwt(token: string, expectedAuthMethod: "local" | "oauth"): Promise<SessionUser | null> {
  try {
    const secret = new TextEncoder().encode(env.JWT_SECRET);
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
    if (typeof payload.sub !== "string" || typeof payload.name !== "string") return null;
    // JWT 必须声明并匹配认证通道。旧版无 am 的令牌强制重新登录，避免把本地令牌
    // 搬进 OAuth Cookie（或反向搬运）后绕过各通道各自的生命周期校验。
    if (payload.am !== expectedAuthMethod) return null;
    if (payload.role !== "user" && payload.role !== "admin" && payload.role !== "expert") return null;
    if (typeof payload.iat !== "number" || typeof payload.exp !== "number" || payload.exp <= payload.iat) return null;
    if (expectedAuthMethod === "local"
      && (typeof payload.sv !== "number" || !Number.isSafeInteger(payload.sv) || payload.sv <= 0)) return null;
    const id = Number(payload.sub);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return {
      id,
      name: payload.name,
      role: payload.role,
      sessionVersion: typeof payload.sv === "number" ? payload.sv : undefined
    };
  } catch {
    return null;
  }
}

export async function createContext({ req }: FetchCreateContextFnOptions): Promise<Context> {
  const clientAddressHash = addressHash(clientAddress(req.headers));
  const suppliedRequestId = req.headers.get("x-request-id")?.trim();
  const requestId = suppliedRequestId && /^[A-Za-z0-9._:-]{1,64}$/.test(suppliedRequestId) ? suppliedRequestId : randomUUID();
  const authorization = req.headers.get("authorization");
  const localToken = req.headers.get("x-local-auth-token");
  const bearerToken = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : null;
  const cookieHeader = req.headers.get("cookie") ?? "";
  const oauthToken = cookieHeader
    .split(";")
    .map((part) => part.trim().split("="))
    .find(([name]) => name === "subject_agent_oauth_session")
    ?.slice(1)
    .join("=");
  for (const [token, authMethod] of [
    [localToken, "local"],
    [bearerToken, "local"],
    [oauthToken ? decodeURIComponent(oauthToken) : null, "oauth"]
  ] as const) {
    if (!token) continue;
    const user = await verifyJwt(token, authMethod);
    if (!user) continue;
    // 单设备登录：本地令牌要比对会话版本。
    // 库中版本比令牌新 = 有人在别的设备上登录过了，这台设备被顶下线。
    // OAuth 会话没有本地账号行（版本查出 null），不参与互踢。
    if (authMethod === "local") {
      const liveState = await currentSessionState(user.id);
      if (!liveState) continue;
      if (liveState.status !== "active" || liveState.version !== (user.sessionVersion ?? 0)) {
        return { user: null, authMethod: null, kicked: true, clientAddressHash, requestId };
      }
    } else if (authMethod === "oauth") {
      // OAuth 凭证里的 role 是签发时快照；降权必须立即生效，
      // 否则被撤的管理员还能凭旧 Cookie 行使权限最长 7 天
      const liveRole = await currentRole(user.id);
      if (!liveRole) continue;
      if (liveRole !== user.role) {
        user.role = liveRole as typeof user.role;
      }
    }
    return { user, authMethod, clientAddressHash, requestId };
  }
  return { user: null, authMethod: null, clientAddressHash, requestId };
}

// 生产环境错误脱敏：数据库/内部错误绝不把 SQL 或堆栈吐给用户，只返回通用提示；
// 业务上有意抛出的 TRPCError（如“需要登录”“账号或密码错误”）原样保留。
const t = initTRPC.context<Context>().meta<ProcedureMeta>().create({
  errorFormatter({ shape, error }) {
    const businessReason = error.code === "CONFLICT" && error.cause instanceof ResearchPlanContentUnavailableError
      ? "research_plan_content_unavailable" as const : undefined;
    if (env.NODE_ENV === "production" && error.code === "INTERNAL_SERVER_ERROR") {
      return {
        ...shape,
        message: "服务繁忙，请稍后重试。",
        data: { ...shape.data, stack: undefined, businessReason }
      };
    }
    return { ...shape, data: { ...shape.data, stack: env.NODE_ENV === "production" ? undefined : shape.data.stack, businessReason } };
  }
});

export const router = t.router;
export const publicQuery = t.procedure.meta({ access: "public" });
export const publicProcedure = publicQuery;

export const authedQuery = t.procedure.meta({ access: "authed" }).use(function requireAuthenticated({ ctx, next }) {
  if (!ctx.user) {
    // 被互踢与未登录要说不同的话：前端靠这句话把用户送回登录页并说明原因
    throw new TRPCError({ code: "UNAUTHORIZED", message: ctx.kicked ? KICKED_MESSAGE : "需要登录后访问" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});
export const authedProcedure = authedQuery;

export const adminQuery = authedQuery.meta({ access: "admin" }).use(function requireAdmin({ ctx, next }) {
  if (ctx.user.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN", message: "需要管理员权限" });
  }
  return next({ ctx });
});
export const adminProcedure = adminQuery;

export const expertQuery = authedQuery.meta({ access: "expert" }).use(function requireExpert({ ctx, next }) {
  if (ctx.user.role !== "expert" && ctx.user.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN", message: "需要专家或管理员权限" });
  }
  return next({ ctx });
});
export const expertProcedure = expertQuery;
