// 单设备登录的会话版本查询。
//
// 语义：local_users.session_version 是「当前唯一有效的登录批次」。
// 登录时 +1 并把新值写进 JWT 的 sv 声明；鉴权时比对 JWT 里的 sv 与库中值，
// 不一致 = 这个令牌是被后来的登录顶掉的旧设备发出的，拒绝并提示被踢。
//
// 为什么带一层 5 秒内存缓存：这项检查发生在**每一个**需要登录的请求上，
// 不缓存等于给全站所有请求各加一次数据库往返，高并发下先把自己压垮。
// 5 秒意味着旧设备最长再存活 5 秒——对「互踢」体验无感，对数据库是数量级的减负。
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { localUsers, users } from "../db/schema.js";

const TTL_MS = 5_000;
type LocalAccountStatus = "pending_verification" | "active" | "temporarily_locked" | "disabled";
type SessionCacheValue = { version: number; status: LocalAccountStatus; expiresAt: number };
const cache = new Map<number, SessionCacheValue>();

export type CurrentSessionState = { version: number; status: LocalAccountStatus };

/** 查本地账号的会话版本和状态；没有 local_users 行时返回 null（OAuth 用户）。 */
export async function currentSessionState(userId: number): Promise<CurrentSessionState | null> {
  const hit = cache.get(userId);
  if (hit && hit.expiresAt > Date.now()) return { version: hit.version, status: hit.status };
  const [row] = await db
    .select({ version: localUsers.sessionVersion, status: localUsers.status })
    .from(localUsers)
    .where(eq(localUsers.userId, userId))
    .limit(1);
  if (row) {
    cache.set(userId, { version: row.version, status: row.status, expiresAt: Date.now() + TTL_MS });
  }
  // 淘汰过期条目：这张表跟着「活跃用户数」走，不清理就是只增不减的缓慢泄漏
  if (cache.size > 5_000) {
    const now = Date.now();
    for (const [key, value] of cache) {
      if (value.expiresAt <= now) cache.delete(key);
    }
  }
  return row ? { version: row.version, status: row.status } : null;
}

/**
 * 查用户当前有效的会话版本（带 5 秒缓存）。查不到账号或账号非 active 时返回 null。
 * 账号状态是会话生命周期的一部分：停用/锁定后，已经签发的 JWT 不能继续访问受保护接口。
 */
export async function currentSessionVersion(userId: number): Promise<number | null> {
  const state = await currentSessionState(userId);
  return state?.status === "active" ? state.version : null;
}

/** 登录成功后立刻把新版本写进缓存：新设备不用等缓存过期，旧设备下一个请求就被拒。 */
export function noteSessionVersion(userId: number, version: number): void {
  // 并发登录/管理员安全操作可能按「高版本先完成回调、低版本后完成回调」的顺序抵达。
  // 缓存只能单调前进；否则数据库已是 v12，迟到的 v11 会把缓存倒退，短暂放行旧令牌。
  const current = cache.get(userId);
  if (current && current.version > version) return;
  cache.set(userId, { version, status: "active", expiresAt: Date.now() + TTL_MS });
}

/** 状态变更提交后更新鉴权缓存；非 active 状态不会被误缓存为可用会话。 */
export function noteSessionState(userId: number, version: number, status: LocalAccountStatus): void {
  const current = cache.get(userId);
  if (current && current.version > version) return;
  cache.set(userId, { version, status, expiresAt: Date.now() + TTL_MS });
}

/** 给鉴权层用的统一提示文案。前端靠这句话识别「被踢」并跳登录页。 */
export const KICKED_MESSAGE = "你的账号已在其他设备登录，本设备已自动退出。";

// ── OAuth 会话的角色实时校准 ──
// OAuth 用户没有 local_users 行，不参与会话版本互踢；但 JWT/Cookie 里的 role
// 是签发时的快照，管理员被降权后旧 Cookie 仍按旧角色放行长达 7 天——垂直越权窗口。
// 解决：每次请求都以 users 表的当前角色为准（5 秒缓存，代价与互踢检查同级）。
const roleCache = new Map<number, { role: string; expiresAt: number }>();
// 全局代次只在角色写入提交后推进。角色查询若与写入并发，在落缓存前发现代次
// 已变化就重读数据库，避免“查到旧角色 → 撤权提交并清缓存 → 旧查询迟到回填”
// 把已撤销权限重新放回缓存。角色变更远少于鉴权请求，全局代次没有按用户 Map
// 的常驻内存成本。
let roleCacheGeneration = 0;

export async function currentRole(userId: number): Promise<string | null> {
  for (;;) {
    const hit = roleCache.get(userId);
    if (hit && hit.expiresAt > Date.now()) return hit.role;
    const generationBeforeRead = roleCacheGeneration;
    const [row] = await db.select({ role: users.role }).from(users).where(eq(users.id, userId)).limit(1);
    // 读库期间有任意角色写入完成时不信任这次快照；重新读取可以封住迟到回填。
    if (generationBeforeRead !== roleCacheGeneration) continue;
    const role = row?.role ?? null;
    if (role !== null) roleCache.set(userId, { role, expiresAt: Date.now() + TTL_MS });
    if (roleCache.size > 5_000) {
      const now = Date.now();
      for (const [key, value] of roleCache) if (value.expiresAt <= now) roleCache.delete(key);
    }
    return role;
  }
}

/** 角色写事务提交后立即调用；下一次 OAuth 鉴权必须读到数据库中的当前角色。 */
export function invalidateCurrentRole(userId: number): void {
  roleCacheGeneration += 1;
  roleCache.delete(userId);
}
