import type { z } from "zod";

export type DeepSeekJsonOutputErrorCode = "empty_content" | "truncated" | "invalid_json" | "schema_invalid";

export class DeepSeekJsonOutputError extends Error {
  constructor(public readonly code: DeepSeekJsonOutputErrorCode, public readonly retryable: boolean, message: string) {
    super(message);
    this.name = "DeepSeekJsonOutputError";
  }
}

function safeExample(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (!serialized || serialized.length > 8_000) throw new Error("JSON 示例为空或超过安全长度");
  return serialized;
}

/** 官方 JSON Output 需要提示中明确出现 json、结构说明和示例。 */
export function buildDeepSeekJsonMessages(input: {
  task: string;
  schemaDescription: string;
  example: unknown;
}): { role: "system" | "user"; content: string }[] {
  const task = input.task.trim();
  const schemaDescription = input.schemaDescription.trim();
  if (!task || !schemaDescription) throw new Error("JSON 任务和结构说明不能为空");
  return [
    {
      role: "system",
      content: "你是结构化科研任务处理器。只输出一个合法的 json 对象，不要 Markdown 代码围栏、解释、注释或额外文本。不得补造输入中不存在的事实。"
    },
    {
      role: "user",
      content: `${task}\n\nJSON 结构约束：${schemaDescription}\n\n合法 json 示例：${safeExample(input.example)}`
    }
  ];
}

export function deepSeekJsonResponseFormat() {
  return { type: "json_object" as const };
}

/** 先检查空输出/截断，再解析并做本地 Schema 验证；错误中不回显模型正文。 */
export function parseDeepSeekJsonOutput<T>(input: {
  content: string | null | undefined;
  finishReason?: string | null;
  schema: z.ZodType<T>;
}): T {
  const content = input.content?.trim() ?? "";
  if (!content) throw new DeepSeekJsonOutputError("empty_content", true, "模型没有返回结构化内容");
  if (input.finishReason === "length") {
    throw new DeepSeekJsonOutputError("truncated", true, "结构化输出达到长度上限，不能作为完整 JSON 使用");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new DeepSeekJsonOutputError("invalid_json", true, "模型返回的内容不是合法 JSON");
  }
  const validated = input.schema.safeParse(parsed);
  if (!validated.success) {
    throw new DeepSeekJsonOutputError("schema_invalid", true, "模型返回的 JSON 不符合本地结构契约");
  }
  return validated.data;
}
