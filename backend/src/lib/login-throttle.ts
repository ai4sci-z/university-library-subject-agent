// 登录防暴力破解：按**账号**计失败次数（IP 限流挡不住换 IP 的字典攻击）。
//
// 策略：同一账号连续失败 5 次 → 锁 10 分钟；期间任何登录尝试（包括密码正确的）
// 一律拒绝并告知剩余等待时间；一次成功登录立刻清零计数。
// 内存实现与单实例部署匹配（与 rate-limit 同理），多实例时换 Redis 计数即可。
const MAX_FAILURES = Number(process.env.LOGIN_MAX_FAILURES) || 5;
const LOCK_MS = Number(process.env.LOGIN_LOCK_MS) || 10 * 60_000;

interface FailState {
  count: number;
  lockedUntil: number;
  lastFailAt: number;
}

const states = new Map<string, FailState>();

/** 尝试登录前调用：账号处于锁定期则返回剩余秒数，否则返回 null（放行） */
export function loginLockRemaining(username: string): number | null {
  const state = states.get(username);
  if (!state) return null;
  const now = Date.now();
  if (state.lockedUntil > now) return Math.ceil((state.lockedUntil - now) / 1000);
  // 锁已过期，或距上次失败超过锁窗口：视为翻篇
  if (now - state.lastFailAt > LOCK_MS) states.delete(username);
  return null;
}

/** 密码校验失败后调用 */
export function recordLoginFailure(username: string): void {
  const now = Date.now();
  const state = states.get(username) ?? { count: 0, lockedUntil: 0, lastFailAt: now };
  state.count += 1;
  state.lastFailAt = now;
  if (state.count >= MAX_FAILURES) {
    state.lockedUntil = now + LOCK_MS;
    state.count = 0;   // 锁定即重新计数，避免锁过期后一次失败就再锁
  }
  states.set(username, state);
  // 顺手清理陈旧条目，防止 Map 无界增长（同 rate-limit 的做法）
  if (states.size > 10_000) {
    for (const [key, value] of states) {
      if (now - value.lastFailAt > LOCK_MS && value.lockedUntil <= now) states.delete(key);
    }
  }
}

/** 登录成功后调用：清零该账号的失败记录 */
export function clearLoginFailures(username: string): void {
  states.delete(username);
}
