// 模型调用的错误分类与重试策略。
//
// 为什么要分类：不同错误的正确处理完全相反。限流和服务端 5xx 该退避重试；
// 参数错误（400、上下文超长）重试多少次都是同样的结果，只会白花钱、白等时间。
// 不分类而统一重试，等于把用户的等待时间乘以重试次数。

export type ErrorCategory =
  | "rate_limit"        // 429，被限流
  | "server_error"      // 5xx，上游故障或过载
  | "timeout"           // 连接、首字或流空闲超时
  | "bad_request"       // 400，参数或上下文长度不合法
  | "auth"              // 401/403，密钥或权限问题
  | "quota"             // 402，服务商账户余额或额度不足
  | "content_filter"    // 内容被安全策略拦截
  | "network"           // 连接层失败
  | "unknown";

export interface ClassifiedError {
  category: ErrorCategory;
  retryable: boolean;
  /** 给用户看的话，不暴露内部细节 */
  userMessage: string;
  /** 记进运行台账的原因，供管理员排查 */
  logReason: string;
  /** 上游要求的等待秒数（429 的 retry-after） */
  retryAfterMs?: number;
}

const USER_MESSAGES: Record<ErrorCategory, string> = {
  rate_limit: "当前提问的人较多，请稍等片刻再试。",
  server_error: "回答服务暂时不可用，请稍后重试。",
  timeout: "本次回答超时了，请重新提问，或把问题拆短一些。",
  bad_request: "这个问题太长了，请精简后重新提问。",
  auth: "回答服务暂时不可用，请联系管理员。",
  quota: "该模型的服务额度已用完，请换一个模型或联系管理员。",
  content_filter: "这个问题涉及的内容无法回答，请换个说法。",
  network: "网络连接不稳定，请稍后重试。",
  unknown: "回答生成失败，请稍后重试。"
};

const RETRYABLE: ErrorCategory[] = ["rate_limit", "server_error", "timeout", "network"];

export function classifyHttpStatus(status: number, detail: string, retryAfterHeader?: string | null): ClassifiedError {
  let category: ErrorCategory = "unknown";
  if (status === 429) category = "rate_limit";
  else if (status >= 500) category = "server_error";
  else if (status === 401 || status === 403) category = "auth";
  else if (status === 402) category = "quota";   // 余额不足：换模型可解，不该判为服务故障
  else if (status === 400) {
    // 上下文超长在多数厂商是 400，但和一般参数错误一样都不该重试
    category = /context|token|length|too long|超长/i.test(detail) ? "bad_request" : "bad_request";
  } else if (status === 422) category = "bad_request";

  if (/content_filter|safety|blocked|违规|敏感/i.test(detail)) category = "content_filter";

  const retryAfterMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : undefined;
  return {
    category,
    retryable: RETRYABLE.includes(category),
    userMessage: USER_MESSAGES[category],
    // 上游正文可能回显 prompt、Authorization、数据库地址或供应商内部堆栈。
    // 分类完成后只保留状态码与安全类别，严禁把任意正文写入运行台账。
    logReason: `HTTP ${status}｜${category}`,
    retryAfterMs: Number.isFinite(retryAfterMs) ? retryAfterMs : undefined
  };
}

export function classifyThrown(error: unknown): ClassifiedError {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "";

  let category: ErrorCategory = "unknown";
  if (name === "AbortError" || /timeout|timed out|超时/i.test(message)) category = "timeout";
  else if (/fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|socket/i.test(message)) category = "network";

  return {
    category,
    retryable: RETRYABLE.includes(category),
    userMessage: USER_MESSAGES[category],
    // Error.message 同样可能包含完整 URL、密钥或供应商响应；错误类型足够用于聚合排障。
    logReason: category
  };
}

/**
 * 指数退避 + 全抖动。
 * 抖动不是可选项：没有抖动时，同时被限流的多个请求会在同一时刻一起重试，
 * 把刚缓过来的上游再打挂一次（重试风暴）。
 */
export function backoffDelay(attempt: number, baseMs = 500, maxMs = 8000): number {
  const ceiling = Math.min(baseMs * 2 ** attempt, maxMs);
  return Math.random() * ceiling;
}

export const MAX_ATTEMPTS = Number(process.env.LLM_MAX_ATTEMPTS) || 3;
