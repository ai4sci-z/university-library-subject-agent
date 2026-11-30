// 模型服务熔断：连续失败达到阈值后短暂停止外呼，避免上游故障时把所有请求都拖成超时，
// 造成连接池占满、整站变慢（高负载下的雪崩防护）。冷却期后自动半开试探恢复。
//
// ⚠️ 熔断必须**按模型隔离**。
//    之前是全局计数：用户选到一个额度用尽的模型，连续几次失败就把整条问答通道熔断，
//    结果切回本来可用的模型也报「服务暂时不可用」，要等冷却期过去才恢复——
//    表现就是「换个模型也用不了，重新登录才好」。这是实实在在的缺陷。
//
//    正确语义：某个模型连续失败 → 只熔断那个模型，其他模型照常可用。

import { persistCircuitEvent } from "./llm-ops-store.js";

const FAILURE_THRESHOLD = Number(process.env.LLM_BREAKER_FAILURES) || 5;
const COOLDOWN_MS = Number(process.env.LLM_BREAKER_COOLDOWN_MS) || 30_000;

interface BreakerState {
  consecutiveFailures: number;
  openedAt: number;
}

const states = new Map<string, BreakerState>();
const DEFAULT_KEY = "__default__";   // 未指定模型的旧调用路径用这个键

function stateOf(key: string): BreakerState {
  let state = states.get(key);
  if (!state) {
    state = { consecutiveFailures: 0, openedAt: 0 };
    states.set(key, state);
  }
  return state;
}

export async function assertBreakerClosed(key = DEFAULT_KEY): Promise<void> {
  const state = stateOf(key);
  if (state.openedAt && Date.now() - state.openedAt < COOLDOWN_MS) {
    await persistCircuitEvent({ breakerKey: key, eventType: "rejected_open", consecutiveFailures: state.consecutiveFailures });
    throw new Error("该模型暂时不可用，请换一个模型或稍后重试。");
  }
  if (state.openedAt) {
    // 冷却结束：半开状态，放行一次试探请求
    await persistCircuitEvent({ breakerKey: key, eventType: "half_open", consecutiveFailures: state.consecutiveFailures });
    state.openedAt = 0;
    state.consecutiveFailures = 0;
  }
}

export async function recordBreakerSuccess(key = DEFAULT_KEY): Promise<void> {
  const state = stateOf(key);
  const recovered = state.consecutiveFailures > 0 || state.openedAt > 0;
  state.consecutiveFailures = 0;
  state.openedAt = 0;
  if (recovered) await persistCircuitEvent({ breakerKey: key, eventType: "closed", consecutiveFailures: 0 });
}

export async function recordBreakerFailure(key = DEFAULT_KEY, reasonCategory?: string): Promise<void> {
  const state = stateOf(key);
  state.consecutiveFailures += 1;
  await persistCircuitEvent({
    breakerKey: key,
    eventType: "failure",
    consecutiveFailures: state.consecutiveFailures,
    reasonCategory
  });
  if (state.consecutiveFailures >= FAILURE_THRESHOLD && !state.openedAt) {
    state.openedAt = Date.now();
    await persistCircuitEvent({
      breakerKey: key,
      eventType: "opened",
      consecutiveFailures: state.consecutiveFailures,
      reasonCategory
    });
  }
}

/** 就绪探针用：只有当所有已用过的模型都被熔断时，才算整体不可用 */
export function breakerState() {
  const entries = [...states.values()];
  const open = entries.length > 0 && entries.every((state) => Boolean(state.openedAt));
  const consecutiveFailures = entries.reduce((max, state) => Math.max(max, state.consecutiveFailures), 0);
  return { open, consecutiveFailures };
}

/** 管理端排障用：逐个模型看熔断情况 */
export function breakerDetail() {
  return [...states.entries()].map(([key, state]) => ({
    // key 内含供应商 endpoint，仅保留模型名，避免管理接口泄漏内部服务拓扑。
    model: key.includes("::") ? key.slice(key.lastIndexOf("::") + 2) : key,
    open: Boolean(state.openedAt),
    consecutiveFailures: state.consecutiveFailures,
    openedAt: state.openedAt ? new Date(state.openedAt).toISOString() : null,
    retryAt: state.openedAt ? new Date(state.openedAt + COOLDOWN_MS).toISOString() : null
  }));
}
