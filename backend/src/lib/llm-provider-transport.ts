/**
 * Provider-neutral text generation transport.
 *
 * Business code supplies the platform message IR and consumes normalized text,
 * tool calls, stop reasons and usage. Only this module knows provider URLs,
 * authentication headers, request bodies or response/SSE dialects.
 */

export type LLMTransportDialect =
  | "openai_chat_completions"
  | "openai_responses"
  | "anthropic_messages";

export interface LLMTransportMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLMTransportTarget {
  dialect: LLMTransportDialect;
  baseUrl: string;
  model: string;
  apiKey: string;
  includeStreamUsage?: boolean;
  thinkingMode?: "enabled" | "disabled";
  reasoningEffort?: "high" | "max";
  providerUserId?: string;
}

export interface LLMTokenUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface LLMToolCall {
  id: string | null;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LLMTransportCompletion {
  content: string | null;
  model: string;
  finishReason: string | null;
  usage: LLMTokenUsage | null;
  toolCalls: LLMToolCall[];
  providerRequestId: string | null;
}

export type LLMTransportStreamEvent =
  | { type: "metadata"; providerRequestId: string | null }
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "done"; model: string; finishReason: string | null; usage: LLMTokenUsage | null };

export interface LLMTransportRequestInput {
  target: LLMTransportTarget;
  messages: LLMTransportMessage[];
  temperature: number;
  maxTokens: number;
  stream: boolean;
  responseFormat?: { type: string; [key: string]: unknown };
  tools?: unknown[];
}

export interface PreparedLLMTransportRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export class LLMTransportHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly retryAfter: string | null,
    public readonly providerRequestId: string | null
  ) {
    super(`LLM provider returned HTTP ${status}`);
    this.name = "LLMTransportHttpError";
  }
}

export class LLMTransportProtocolError extends Error {
  constructor(public readonly code: "invalid_response" | "output_budget" | "stream_error") {
    super(`LLM transport protocol error: ${code}`);
    this.name = "LLMTransportProtocolError";
  }
}

const USER_AGENT = "university-library-subject-agent/1.0";
const ANTHROPIC_VERSION = "2023-06-01";

function endpointUrl(baseUrl: string, suffix: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  const parsed = new URL(normalized);
  const officialRoot = parsed.pathname === "" || parsed.pathname === "/";
  const versionedSuffix = officialRoot && (
    parsed.hostname === "api.openai.com" || parsed.hostname === "api.anthropic.com"
  ) ? `/v1${suffix}` : suffix;
  return `${normalized}${versionedSuffix}`;
}

function openAIHeaders(apiKey: string): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${apiKey}`,
    "user-agent": USER_AGENT
  };
}

function anthropicHeaders(apiKey: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
    "user-agent": USER_AGENT
  };
}

function systemText(messages: LLMTransportMessage[]): string | undefined {
  const text = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
  return text || undefined;
}

function conversationMessages(messages: LLMTransportMessage[]) {
  return messages
    .filter((message) => message.role !== "system")
    .map((message) => ({ role: message.role, content: message.content }));
}

function responsesTools(tools: unknown[]): unknown[] {
  return tools.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const item = value as { type?: unknown; function?: { name?: unknown; description?: unknown; parameters?: unknown } };
    if (item.type !== "function" || !item.function || typeof item.function.name !== "string") return value;
    return {
      type: "function",
      name: item.function.name,
      ...(typeof item.function.description === "string" ? { description: item.function.description } : {}),
      ...(item.function.parameters ? { parameters: item.function.parameters } : {})
    };
  });
}

function anthropicTools(tools: unknown[]): unknown[] {
  return tools.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const item = value as { type?: unknown; function?: { name?: unknown; description?: unknown; parameters?: unknown } };
    if (item.type !== "function" || !item.function || typeof item.function.name !== "string") return value;
    return {
      name: item.function.name,
      ...(typeof item.function.description === "string" ? { description: item.function.description } : {}),
      input_schema: item.function.parameters ?? { type: "object", properties: {} }
    };
  });
}

export function prepareLLMTransportRequest(input: LLMTransportRequestInput): PreparedLLMTransportRequest {
  const { target } = input;
  if (target.dialect === "openai_chat_completions") {
    return {
      url: endpointUrl(target.baseUrl, "/chat/completions"),
      headers: openAIHeaders(target.apiKey),
      body: {
        model: target.model,
        messages: input.messages,
        ...(target.thinkingMode === "enabled" ? {} : { temperature: input.temperature }),
        ...(target.thinkingMode ? { thinking: { type: target.thinkingMode } } : {}),
        ...(target.thinkingMode === "enabled"
          ? { reasoning_effort: target.reasoningEffort ?? "high" }
          : {}),
        ...(target.providerUserId ? { user_id: target.providerUserId } : {}),
        max_tokens: input.maxTokens,
        stream: input.stream,
        ...(input.stream && target.includeStreamUsage
          ? { stream_options: { include_usage: true } }
          : {}),
        ...(input.responseFormat ? { response_format: input.responseFormat } : {}),
        ...(input.tools?.length ? { tools: input.tools } : {})
      }
    };
  }

  if (target.dialect === "openai_responses") {
    const instructions = systemText(input.messages);
    return {
      url: endpointUrl(target.baseUrl, "/responses"),
      headers: openAIHeaders(target.apiKey),
      body: {
        model: target.model,
        ...(instructions ? { instructions } : {}),
        input: conversationMessages(input.messages),
        ...(target.thinkingMode === "enabled" ? {} : { temperature: input.temperature }),
        ...(target.thinkingMode === "enabled"
          ? { reasoning: { effort: target.reasoningEffort ?? "high" } }
          : {}),
        ...(target.providerUserId ? { safety_identifier: target.providerUserId } : {}),
        max_output_tokens: input.maxTokens,
        stream: input.stream,
        ...(input.responseFormat ? { text: { format: input.responseFormat } } : {}),
        ...(input.tools?.length ? { tools: responsesTools(input.tools) } : {})
      }
    };
  }

  if (target.dialect === "anthropic_messages") {
    const system = systemText(input.messages);
    return {
      url: endpointUrl(target.baseUrl, "/messages"),
      headers: anthropicHeaders(target.apiKey),
      body: {
        model: target.model,
        ...(system ? { system: [{ type: "text", text: system }] } : {}),
        messages: conversationMessages(input.messages),
        ...(target.thinkingMode === "enabled" ? {} : { temperature: input.temperature }),
        ...(target.thinkingMode === "enabled" ? { thinking: { type: "adaptive" } } : {}),
        ...(target.providerUserId ? { metadata: { user_id: target.providerUserId } } : {}),
        max_tokens: input.maxTokens,
        stream: input.stream,
        ...(input.tools?.length ? { tools: anthropicTools(input.tools) } : {})
      }
    };
  }

  const exhaustive: never = target.dialect;
  throw new TypeError(`Unsupported LLM transport dialect: ${String(exhaustive)}`);
}

function safeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function safeJsonArguments(value: unknown): Record<string, unknown> {
  if (objectValue(value)) return value as Record<string, unknown>;
  if (typeof value !== "string") return {};
  try {
    return objectValue(JSON.parse(value)) ?? {};
  } catch {
    return {};
  }
}

function normalizeStopReason(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  if (value === "max_tokens" || value === "max_output_tokens") return "length";
  if (value === "end_turn" || value === "completed") return "stop";
  return value;
}

function chatUsage(payload: Record<string, unknown>): LLMTokenUsage | null {
  const usage = objectValue(payload.usage);
  if (!usage) return null;
  const promptDetails = objectValue(usage.prompt_tokens_details);
  const completionDetails = objectValue(usage.completion_tokens_details);
  return {
    inputTokens: safeCount(usage.prompt_tokens),
    outputTokens: safeCount(usage.completion_tokens),
    reasoningTokens: safeCount(completionDetails?.reasoning_tokens),
    cacheReadTokens: safeCount(usage.prompt_cache_hit_tokens ?? promptDetails?.cached_tokens),
    cacheWriteTokens: safeCount(usage.cache_write_tokens)
  };
}

function responsesUsage(payload: Record<string, unknown>): LLMTokenUsage | null {
  const usage = objectValue(payload.usage);
  if (!usage) return null;
  const inputDetails = objectValue(usage.input_tokens_details);
  const outputDetails = objectValue(usage.output_tokens_details);
  return {
    inputTokens: safeCount(usage.input_tokens),
    outputTokens: safeCount(usage.output_tokens),
    reasoningTokens: safeCount(outputDetails?.reasoning_tokens),
    cacheReadTokens: safeCount(inputDetails?.cached_tokens),
    cacheWriteTokens: safeCount(inputDetails?.cache_write_tokens)
  };
}

function anthropicUsage(payload: Record<string, unknown>): LLMTokenUsage | null {
  const usage = objectValue(payload.usage);
  if (!usage) return null;
  return {
    inputTokens: safeCount(usage.input_tokens),
    outputTokens: safeCount(usage.output_tokens),
    reasoningTokens: 0,
    cacheReadTokens: safeCount(usage.cache_read_input_tokens),
    cacheWriteTokens: safeCount(usage.cache_creation_input_tokens)
  };
}

function safeRequestId(headers: Headers, dialect: LLMTransportDialect): string | null {
  const candidate = dialect === "anthropic_messages"
    ? headers.get("request-id") ?? headers.get("x-request-id")
    : headers.get("x-request-id") ?? headers.get("request-id");
  const value = candidate?.trim();
  return value && /^[A-Za-z0-9._:-]{1,120}$/.test(value) ? value : null;
}

function normalizeChatCompletion(payload: Record<string, unknown>, target: LLMTransportTarget): LLMTransportCompletion {
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const choice = objectValue(choices[0]);
  const message = objectValue(choice?.message);
  const rawContent = message?.content;
  const content = typeof rawContent === "string"
    ? rawContent
    : Array.isArray(rawContent)
      ? rawContent.map((part) => objectValue(part)?.text).filter((text): text is string => typeof text === "string").join("") || null
      : null;
  const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  const toolCalls = calls.flatMap((value): LLMToolCall[] => {
    const call = objectValue(value);
    const fn = objectValue(call?.function);
    if (typeof fn?.name !== "string") return [];
    return [{
      id: typeof call?.id === "string" ? call.id : null,
      name: fn.name,
      arguments: safeJsonArguments(fn.arguments)
    }];
  });
  return {
    content,
    model: typeof payload.model === "string" ? payload.model : target.model,
    finishReason: normalizeStopReason(choice?.finish_reason),
    usage: chatUsage(payload),
    toolCalls,
    providerRequestId: null
  };
}

function normalizeResponses(payload: Record<string, unknown>, target: LLMTransportTarget): LLMTransportCompletion {
  const output = Array.isArray(payload.output) ? payload.output : [];
  const texts: string[] = [];
  const toolCalls: LLMToolCall[] = [];
  for (const value of output) {
    const item = objectValue(value);
    if (!item) continue;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const blockValue of item.content) {
        const block = objectValue(blockValue);
        if (block?.type === "output_text" && typeof block.text === "string") texts.push(block.text);
      }
    }
    if (item.type === "function_call" && typeof item.name === "string") {
      toolCalls.push({
        id: typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : null,
        name: item.name,
        arguments: safeJsonArguments(item.arguments)
      });
    }
  }
  if (!texts.length && typeof payload.output_text === "string") texts.push(payload.output_text);
  const incomplete = objectValue(payload.incomplete_details);
  const finishReason = payload.status === "incomplete"
    ? normalizeStopReason(incomplete?.reason ?? "incomplete")
    : normalizeStopReason(payload.status);
  return {
    content: texts.join("") || null,
    model: typeof payload.model === "string" ? payload.model : target.model,
    finishReason,
    usage: responsesUsage(payload),
    toolCalls,
    providerRequestId: null
  };
}

function normalizeAnthropic(payload: Record<string, unknown>, target: LLMTransportTarget): LLMTransportCompletion {
  const blocks = Array.isArray(payload.content) ? payload.content : [];
  const texts: string[] = [];
  const toolCalls: LLMToolCall[] = [];
  for (const value of blocks) {
    const block = objectValue(value);
    if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
    if (block?.type === "tool_use" && typeof block.name === "string") {
      toolCalls.push({
        id: typeof block.id === "string" ? block.id : null,
        name: block.name,
        arguments: safeJsonArguments(block.input)
      });
    }
  }
  return {
    content: texts.join("") || null,
    model: typeof payload.model === "string" ? payload.model : target.model,
    finishReason: normalizeStopReason(payload.stop_reason),
    usage: anthropicUsage(payload),
    toolCalls,
    providerRequestId: null
  };
}

function normalizePayload(payload: unknown, target: LLMTransportTarget): LLMTransportCompletion {
  const object = objectValue(payload);
  if (!object) throw new LLMTransportProtocolError("invalid_response");
  if (target.dialect === "openai_chat_completions") return normalizeChatCompletion(object, target);
  if (target.dialect === "openai_responses") return normalizeResponses(object, target);
  if (target.dialect === "anthropic_messages") return normalizeAnthropic(object, target);
  throw new LLMTransportProtocolError("invalid_response");
}

async function boundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new LLMTransportProtocolError("output_budget");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new LLMTransportProtocolError("output_budget");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

type ProviderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export async function completeLLMTransport(input: Omit<LLMTransportRequestInput, "stream"> & {
  fetch?: ProviderFetch;
  signal?: AbortSignal;
  maxResponseBytes?: number;
}): Promise<LLMTransportCompletion> {
  const prepared = prepareLLMTransportRequest({ ...input, stream: false });
  const response = await (input.fetch ?? globalThis.fetch)(prepared.url, {
    method: "POST",
    headers: prepared.headers,
    body: JSON.stringify(prepared.body),
    signal: input.signal
  });
  const requestId = safeRequestId(response.headers, input.target.dialect);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new LLMTransportHttpError(response.status, response.headers.get("retry-after"), requestId);
  }
  const maxBytes = Math.max(32_768, input.maxResponseBytes ?? input.maxTokens * 16);
  let payload: unknown;
  try {
    payload = JSON.parse(await boundedResponseText(response, maxBytes));
  } catch (error) {
    if (error instanceof LLMTransportProtocolError) throw error;
    throw new LLMTransportProtocolError("invalid_response");
  }
  return { ...normalizePayload(payload, input.target), providerRequestId: requestId };
}

interface RawSseEvent {
  event: string | null;
  data: string;
}

async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<RawSseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event: string | null = null;
  let data: string[] = [];
  const consumeLine = (rawLine: string): RawSseEvent | null => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      if (!data.length) { event = null; return null; }
      const frame = { event, data: data.join("\n") };
      event = null;
      data = [];
      return frame;
    }
    if (line.startsWith(":")) return null;
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "");
    if (field === "event") event = value;
    if (field === "data") data.push(value);
    return null;
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const frame = consumeLine(line);
        if (frame) yield frame;
      }
    }
    buffer += decoder.decode();
    if (buffer) {
      const frame = consumeLine(buffer);
      if (frame) yield frame;
    }
    const trailing = consumeLine("");
    if (trailing) yield trailing;
  } finally {
    reader.releaseLock();
  }
}

function mergeUsage(current: LLMTokenUsage | null, incoming: LLMTokenUsage | null): LLMTokenUsage | null {
  if (!incoming) return current;
  if (!current) return incoming;
  return {
    inputTokens: incoming.inputTokens || current.inputTokens,
    outputTokens: incoming.outputTokens || current.outputTokens,
    reasoningTokens: incoming.reasoningTokens || current.reasoningTokens,
    cacheReadTokens: incoming.cacheReadTokens || current.cacheReadTokens,
    cacheWriteTokens: incoming.cacheWriteTokens || current.cacheWriteTokens
  };
}

export async function* streamLLMTransport(input: Omit<LLMTransportRequestInput, "stream"> & {
  fetch?: ProviderFetch;
  signal?: AbortSignal;
}): AsyncGenerator<LLMTransportStreamEvent> {
  const prepared = prepareLLMTransportRequest({ ...input, stream: true });
  const response = await (input.fetch ?? globalThis.fetch)(prepared.url, {
    method: "POST",
    headers: prepared.headers,
    body: JSON.stringify(prepared.body),
    signal: input.signal
  });
  const providerRequestId = safeRequestId(response.headers, input.target.dialect);
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new LLMTransportHttpError(response.status, response.headers.get("retry-after"), providerRequestId);
  }
  // Always expose the successful HTTP handshake, even when the provider does
  // not return a request id. Callers use this boundary to switch from connect
  // timeout to first-token timeout without inspecting provider response types.
  yield { type: "metadata", providerRequestId };

  let model = input.target.model;
  let finishReason: string | null = null;
  let usage: LLMTokenUsage | null = null;
  let completed = false;
  for await (const frame of readSse(response.body)) {
    if (input.target.dialect === "openai_chat_completions" && frame.data.trim() === "[DONE]") {
      yield { type: "done", model, finishReason, usage };
      completed = true;
      break;
    }
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(frame.data) as unknown;
      const object = objectValue(parsed);
      if (!object) throw new Error("not_object");
      payload = object;
    } catch {
      throw new LLMTransportProtocolError("invalid_response");
    }

    if (input.target.dialect === "openai_chat_completions") {
      if (payload.error || payload.type === "error" || frame.event === "error") {
        throw new LLMTransportProtocolError("stream_error");
      }
      if (typeof payload.model === "string") model = payload.model;
      usage = mergeUsage(usage, chatUsage(payload));
      const choices = Array.isArray(payload.choices) ? payload.choices : [];
      const choice = objectValue(choices[0]);
      const delta = objectValue(choice?.delta);
      if (typeof delta?.reasoning_content === "string" && delta.reasoning_content) {
        yield { type: "reasoning_delta", text: delta.reasoning_content };
      }
      if (typeof delta?.content === "string" && delta.content) yield { type: "text_delta", text: delta.content };
      finishReason = normalizeStopReason(choice?.finish_reason) ?? finishReason;
      continue;
    }

    if (input.target.dialect === "openai_responses") {
      const eventType = typeof payload.type === "string" ? payload.type : frame.event;
      if (eventType === "response.output_text.delta" && typeof payload.delta === "string" && payload.delta) {
        yield { type: "text_delta", text: payload.delta };
      } else if (
        (eventType === "response.reasoning_summary_text.delta" || eventType === "response.reasoning_text.delta")
        && typeof payload.delta === "string" && payload.delta
      ) {
        yield { type: "reasoning_delta", text: payload.delta };
      } else if (eventType === "response.completed" || eventType === "response.incomplete") {
        const responsePayload = objectValue(payload.response) ?? payload;
        if (typeof responsePayload.model === "string") model = responsePayload.model;
        usage = mergeUsage(usage, responsesUsage(responsePayload));
        const incomplete = objectValue(responsePayload.incomplete_details);
        finishReason = eventType === "response.incomplete" || responsePayload.status === "incomplete"
          ? normalizeStopReason(incomplete?.reason ?? "incomplete")
          : "stop";
        yield { type: "done", model, finishReason, usage };
        completed = true;
        break;
      } else if (eventType === "response.failed" || eventType === "error") {
        throw new LLMTransportProtocolError("stream_error");
      }
      continue;
    }

    const eventType = typeof payload.type === "string" ? payload.type : frame.event;
    if (eventType === "message_start") {
      const message = objectValue(payload.message);
      if (typeof message?.model === "string") model = message.model;
      if (message) usage = mergeUsage(usage, anthropicUsage(message));
    } else if (eventType === "content_block_delta") {
      const delta = objectValue(payload.delta);
      if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
        yield { type: "text_delta", text: delta.text };
      } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
        yield { type: "reasoning_delta", text: delta.thinking };
      }
    } else if (eventType === "message_delta") {
      const delta = objectValue(payload.delta);
      finishReason = normalizeStopReason(delta?.stop_reason) ?? finishReason;
      usage = mergeUsage(usage, anthropicUsage(payload));
    } else if (eventType === "message_stop") {
      yield { type: "done", model, finishReason, usage };
      completed = true;
      break;
    } else if (eventType === "error") {
      throw new LLMTransportProtocolError("stream_error");
    }
  }
  if (!completed) {
    // Some local Chat endpoints omit [DONE] but send an explicit finish_reason.
    // EOF alone is not completion; other dialects require their terminal event.
    if (input.target.dialect !== "openai_chat_completions" || !finishReason?.trim()) {
      throw new LLMTransportProtocolError("stream_error");
    }
    yield { type: "done", model, finishReason, usage };
  }
}
