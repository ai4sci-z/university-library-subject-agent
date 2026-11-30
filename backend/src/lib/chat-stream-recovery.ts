import type { ClassifiedError, ErrorCategory } from "./llm-errors.js";

export type ChatStreamFailureDecision = {
  recoverable: boolean;
  persistAssistant: false;
  sendDone: boolean;
  deliveryStatus: "recoverable" | "failed";
  message: string;
  category: ErrorCategory;
};

/**
 * 普通问答流的失败终态策略。
 *
 * 可恢复故障绝不能把已显示的半截草稿落成 completed 助手消息；客户端携带同一
 * requestId 续传，服务端复用已存在的 user 行，因此不会重复扣额度或新增消息。
 * 不可恢复故障明确发 done 解锁 UI，但错误提示也不伪装成一条模型回答入库。
 */
export function decideChatStreamFailure(
  classified: Pick<ClassifiedError, "category" | "retryable" | "userMessage">,
  _visibleAnswerChars: number
): ChatStreamFailureDecision {
  const recoverable = classified.retryable;
  return {
    recoverable,
    persistAssistant: false,
    sendDone: !recoverable,
    deliveryStatus: recoverable ? "recoverable" : "failed",
    message: classified.userMessage,
    category: classified.category
  };
}
