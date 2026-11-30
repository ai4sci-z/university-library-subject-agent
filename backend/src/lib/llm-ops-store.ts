import { db } from "../db/client.js";
import { llmCircuitEvents } from "../db/schema.js";

export type CircuitEventType = "failure" | "opened" | "rejected_open" | "half_open" | "closed";

function safeModelName(key: string) {
  const name = key.includes("::") ? key.slice(key.lastIndexOf("::") + 2) : key;
  return name.slice(0, 120) || "unknown";
}

/** 最佳努力写入；可观测性故障不能反向拖垮用户调用链。 */
export async function persistCircuitEvent(input: {
  breakerKey: string;
  eventType: CircuitEventType;
  consecutiveFailures: number;
  reasonCategory?: string | null;
}) {
  try {
    await db.insert(llmCircuitEvents).values({
      modelName: safeModelName(input.breakerKey),
      eventType: input.eventType,
      consecutiveFailures: input.consecutiveFailures,
      reasonCategory: input.reasonCategory?.slice(0, 40) ?? null
    });
  } catch {
    // 运维流水落库失败不改变熔断决策，也不暴露数据库细节。
  }
}
