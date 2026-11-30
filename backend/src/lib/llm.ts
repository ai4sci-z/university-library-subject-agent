import { existsSync } from "node:fs";
import { and, eq, or, like, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { knowledgeChunks, knowledgeDocuments, siteSettings } from "../db/schema.js";
import { loadChunkContents, searchVectors } from "./vector-store.js";
import { assertBreakerClosed, recordBreakerFailure, recordBreakerSuccess } from "./circuit-breaker.js";
import { backoffDelay, classifyHttpStatus, classifyThrown, MAX_ATTEMPTS, type ClassifiedError } from "./llm-errors.js";
import { detectCapabilities, modelDrivenToolPlanningEnabled } from "./llm-capabilities.js";
import { availableModels } from "./model-registry.js";
import {
  validateOpenAISseCompletion,
  type OpenAICompatibleStreamPayload
} from "./openai-sse.js";
import {
  completeLLMTransport,
  LLMTransportHttpError,
  LLMTransportProtocolError,
  prepareLLMTransportRequest,
  streamLLMTransport,
  type LLMTransportDialect
} from "./llm-provider-transport.js";
import {
  embedResearchTexts,
  type ResearchEmbeddingConfig,
  type ResearchEmbeddingDependencies
} from "./research-embedding.js";

/** 带分类信息的模型调用错误，供上层决定给用户看什么、往台账写什么 */
export class LLMCallError extends Error {
  constructor(readonly detail: ClassifiedError) {
    super(detail.userMessage);
    this.name = "LLMCallError";
  }
}

// LLM 接入层：OpenAI 兼容协议（Kimi、DeepSeek、通义等均可直连）。
// 密钥只从环境变量读取，永不写入数据库或代码仓库；
// 模型名、端点、温度等策略由管理端「LLM 配置」页维护（site_settings.llm.config）。

export interface LLMMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface RetrievedChunk {
  documentId: number;
  documentTitle: string;
  content: string;
}

export interface LLMConfig {
  provider: string;
  modelName: string;
  endpoint: string;
  recallLimit: number;
  temperature: number;
  maxTokens: number;
  embeddingModel?: string;
  /** 部署预检选出的注册表模型；主问答优先使用，失败后仍走跨供应商降级链。 */
  defaultModelId?: string;
}

const fallbackConfig: LLMConfig = {
  provider: "OpenAI 兼容接口",
  modelName: "academic-assistant",
  endpoint: "",
  recallLimit: 8,
  temperature: 0.3,
  maxTokens: 4096
};

export async function loadLLMConfig(): Promise<LLMConfig> {
  const [row] = await db
    .select({ value: siteSettings.settingValue })
    .from(siteSettings)
    .where(eq(siteSettings.settingKey, "llm.config"))
    .limit(1);
  const stored = (row?.value ?? {}) as Partial<LLMConfig>;
  const merged = { ...fallbackConfig, ...stored };
  // 输出长度上限收敛：库里存过一个 4096 的旧值，导致模型写出 7500 字、单次耗时 127 秒。
  // 代码里改默认值管不到已存在的记录，所以这里对读到的值做一次封顶。
  // 要放开就调 LLM_MAX_OUTPUT_TOKENS，不要直接把库里的值改大。
  // 学科智能体的主场景是综述、大纲、长文润色——2048 会把正经产出拦腰砍断。
  // 默认封顶放宽到 8192；具体每次调用给多少仍由意图路由决定（寒暄依旧只给 120）。
  const ceiling = Number(process.env.LLM_MAX_OUTPUT_TOKENS) || 8192;
  if (merged.maxTokens > ceiling) merged.maxTokens = ceiling;
  return merged;
}

// 容器内才能解析 host.docker.internal。评测、导入这类脚本跑在主机上，
// 拿到同一份配置会连不上，全部报失败——这个坑真实踩过（评测一度全 0）。
// 因此按运行环境自动改写地址：不在容器里就换成 127.0.0.1。
const insideContainer = existsSync("/.dockerenv");

function resolveEndpoint(config: LLMConfig, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = config.endpoint?.trim() || environment.LLM_BASE_URL?.trim();
  if (!raw) return undefined;
  const endpoint = raw.replace(/\/+$/, "");
  if (!insideContainer && endpoint.includes("host.docker.internal")) {
    return endpoint.replace("host.docker.internal", "127.0.0.1");
  }
  return endpoint;
}

export async function isLLMConfigured(): Promise<boolean> {
  // 主问答已改为服务端模型注册表路由。只配置 SiliconFlow 或 DeepSeek 密钥时同样是
  // 完整可用部署，不能再被旧的 LLM_API_KEY + 单端点条件误判为“尚未配置”。
  if (availableModels().length > 0) return true;
  if (!process.env.LLM_API_KEY) return false;
  return Boolean(resolveEndpoint(await loadLLMConfig()));
}

function resolveEmbeddingModel(config: LLMConfig, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  return config.embeddingModel?.trim() || environment.LLM_EMBED_MODEL?.trim() || undefined;
}

/**
 * Legacy knowledge documents use the LLM_* channel. Keep that channel separate
 * from RESEARCH_EMBED_* so a campus research endpoint is never selected merely
 * because it happens to be configured for a different data domain.
 *
 * The request implementation is shared with the durable research indexer, so
 * both paths enforce the same batch ordering, dimension and response checks.
 */
export function resolveKnowledgeEmbeddingConfig(
  config: LLMConfig,
  environment: NodeJS.ProcessEnv = process.env
): ResearchEmbeddingConfig | null {
  const apiKey = environment.LLM_API_KEY?.trim();
  const baseUrl = resolveEndpoint(config, environment);
  const model = resolveEmbeddingModel(config, environment);
  if (!apiKey || !baseUrl || !model) return null;
  const normalizedModelVersion = environment.LLM_EMBED_MODEL_VERSION?.trim() || model;
  return {
    provider: "openai-compatible",
    baseUrl,
    apiKey,
    model,
    modelVersion: normalizedModelVersion,
    batchSize: Math.max(1, Math.min(128, Number(environment.LLM_EMBED_BATCH_SIZE) || 32)),
    timeoutMs: Math.max(1_000, Math.min(180_000, Number(environment.LLM_EMBED_TIMEOUT_MS) || LLM_TIMEOUT_MS)),
    maxAttempts: Math.max(1, Math.min(5, Number(environment.LLM_EMBED_MAX_ATTEMPTS) || 3))
  };
}

export async function isEmbeddingConfigured(): Promise<boolean> {
  const config = await loadLLMConfig();
  return Boolean(resolveKnowledgeEmbeddingConfig(config));
}

// OpenAI 兼容 /embeddings：把文本转为向量。
// 统一复用 research-embedding 的严格协议适配器，避免知识库导入与科研语料
// 索引各自维护一套超时、重试和响应校验规则。
export async function embedKnowledgeTexts(
  texts: string[],
  config: LLMConfig,
  options: {
    dependencies?: ResearchEmbeddingDependencies;
    environment?: NodeJS.ProcessEnv;
  } = {}
): Promise<number[][]> {
  const embeddingConfig = resolveKnowledgeEmbeddingConfig(config, options.environment);
  if (!embeddingConfig) throw new Error("嵌入服务未配置");
  return (await embedResearchTexts(texts, { config: embeddingConfig, dependencies: options.dependencies })).vectors;
}

export async function embedTexts(texts: string[]): Promise<number[][]> {
  return embedKnowledgeTexts(texts, await loadLLMConfig());
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA && normB ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
}

// 知识库召回：配置了嵌入服务且分块带向量时走余弦相似度检索，否则回退关键词召回。
// 两条路径共用同一接口，数据灌入 knowledge_* 表后立即可用。
export async function retrieveKnowledge(question: string, subject: string | undefined, limit: number): Promise<RetrievedChunk[]> {
  const cap = Math.max(1, Math.min(limit, 20));
  if (await isEmbeddingConfigured()) {
    try {
      const vectorHits = await retrieveByVector(question, subject, cap);
      // null 表示库里还没有向量数据，回退关键词；空数组表示确认没有相关材料，不再回退
      if (vectorHits !== null) return vectorHits;
    } catch {
      // 向量检索失败时静默回退关键词召回
    }
  }
  return retrieveByKeyword(question, subject, cap);
}

// 绝对相关度下限：顶分低于该余弦相似度视为库内无相关材料（寒暄、闲聊不携带任何引用）。
// 默认值按 nomic 系嵌入实测标定（无关提问顶分≤0.64，相关提问顶分≥0.72）；
// 更换嵌入模型后如分布不同，可用 KNOWLEDGE_MIN_SIMILARITY 环境变量覆盖。
const MIN_SIMILARITY = Number(process.env.KNOWLEDGE_MIN_SIMILARITY) || 0.68;

async function retrieveByVector(question: string, subject: string | undefined, limit: number): Promise<RetrievedChunk[] | null> {
  const [queryVector] = await embedTexts([question]);
  const readyDocs = await db
    .select({ id: knowledgeDocuments.id, title: knowledgeDocuments.title })
    .from(knowledgeDocuments)
    .where(subject
      ? and(eq(knowledgeDocuments.ingestStatus, "ready"), eq(knowledgeDocuments.subject, subject))
      : eq(knowledgeDocuments.ingestStatus, "ready"));
  if (readyDocs.length === 0) return [];

  // 检索交给可插拔的向量存储层：默认 MySQL 分批扫描，配置 VECTOR_DB_URL 后走专业向量库
  const hits = await searchVectors(queryVector, readyDocs.map((doc) => doc.id), subject, limit);
  if (hits === null) return null;
  if (hits.length === 0 || hits[0].score < MIN_SIMILARITY) return [];

  // 只保留与最高分足够接近的分块，避免弱相关内容混入上下文与引用
  const floor = hits[0].score * 0.94;
  const kept = hits.filter((hit, index) => index === 0 || hit.score >= floor);
  const contents = await loadChunkContents(kept.map((hit) => hit.chunkId));
  return kept
    .map((hit) => {
      const row = contents.get(hit.chunkId);
      return row ? { documentId: row.documentId, documentTitle: row.title, content: row.content } : null;
    })
    .filter((item): item is RetrievedChunk => item !== null);
}

async function retrieveByKeyword(question: string, subject: string | undefined, limit: number): Promise<RetrievedChunk[]> {
  // 中文没有空格分词：英文按词、中文按二元词组提取检索项。
  const tokens = question.replace(/[\s，。？！、,.?!:：；;“”‘’（）()\[\]【】]+/g, " ").split(" ").filter(Boolean);
  const terms = new Set<string>();
  for (const token of tokens) {
    if (/^[\x00-\x7F]+$/.test(token)) {
      if (token.length >= 2) terms.add(token);
    } else {
      for (let index = 0; index + 2 <= token.length && terms.size < 12; index += 1) {
        terms.add(token.slice(index, index + 2));
      }
    }
  }
  if (terms.size === 0) return [];
  const readyDocs = await db
    .select({ id: knowledgeDocuments.id, title: knowledgeDocuments.title })
    .from(knowledgeDocuments)
    .where(subject
      ? and(eq(knowledgeDocuments.ingestStatus, "ready"), eq(knowledgeDocuments.subject, subject))
      : eq(knowledgeDocuments.ingestStatus, "ready"));
  if (readyDocs.length === 0) return [];
  const titles = new Map(readyDocs.map((doc) => [doc.id, doc.title]));
  const rows = await db
    .select({ documentId: knowledgeChunks.documentId, content: knowledgeChunks.content })
    .from(knowledgeChunks)
    .where(and(
      inArray(knowledgeChunks.documentId, [...titles.keys()]),
      or(...[...terms].map((term) => like(knowledgeChunks.content, `%${term}%`)))
    ))
    .limit(Math.max(1, Math.min(limit, 20)));
  return rows.map((row) => ({
    documentId: row.documentId,
    documentTitle: titles.get(row.documentId) ?? "知识库文档",
    content: row.content
  }));
}

// 模型响应超时：大模型生成长文需要更久，默认 180 秒，可用 LLM_TIMEOUT_MS 覆盖。
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 180_000;
// 超时必须分级。只设一个总超时的后果是：连接早就断了、或模型吐了一个字就卡死，
// 用户仍要干等到总超时才看到报错。
const CONNECT_TIMEOUT_MS = Number(process.env.LLM_CONNECT_TIMEOUT_MS) || 8_000;    // 建连
const TTFT_TIMEOUT_MS = Number(process.env.LLM_TTFT_TIMEOUT_MS) || 45_000;         // 首字
const IDLE_TIMEOUT_MS = Number(process.env.LLM_IDLE_TIMEOUT_MS) || 30_000;         // 字与字之间

/**
 * 流式对话：逐段产出模型输出，供前端打字机式显示。
 * 采用 OpenAI 兼容的 SSE 协议（stream: true），任何兼容厂商均可直接切换。
 */
/** 单次流式调用的结果状态。
 *  ⚠️ 必须按调用传入，绝不能用模块级全局变量——并发上限默认是 4，
 *  全局变量会让 A 的「回答被截断」状态串到 B 的回答上（真实缺陷，已返工）。 */
export interface StreamStatus {
  /** 结束原因，"length" 表示回答被输出上限硬切 */
  finishReason: string | null;
  /** 是否来自推理型模型（先思考再作答）。上层据此调整输出预算 */
  usedReasoning: boolean;
  /** 供应商返回的匿名请求标识，报障使用；不含 prompt 或凭据。 */
  providerRequestId: string | null;
  /** 部分 OpenAI 兼容供应商会在流尾返回 usage；没有时由上层明确标记为 estimated。 */
  usage: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  } | null;
}

export interface ModelTarget {
  baseUrl: string;
  model: string;
  apiKey: string;
  /** Provider wire protocol. Historical callers default to Chat Completions. */
  transport?: LLMTransportDialect;
  /** Optional per-target sampling value; registry calls otherwise use the safe default. */
  temperature?: number;
  /** 自动跨供应商降级时每个候选只试一次，避免 3×首字超时后才换下一个。 */
  maxAttempts?: number;
  /** 候选级首字超时；显式选中的慢模型可使用更长预算。 */
  ttftTimeoutMs?: number;
  /** DeepSeek V4 等支持显式思考开关的供应商参数。 */
  thinkingMode?: "enabled" | "disabled";
  reasoningEffort?: "high" | "max";
  /** 兼容端点支持流尾 usage 时，由服务端注册表显式打开。 */
  includeStreamUsage?: boolean;
  /** 只传匿名 HMAC 标识；严禁传用户名、邮箱、内部 ID 或会话正文。 */
  providerUserId?: string;
}

/**
 * 全部 OpenAI-compatible 文本生成通道复用同一组安全请求头。
 * 显式 User-Agent 可避免部分兼容网关把运行时默认客户端误判为脚本攻击。
 */
export function openAICompatibleHeaders(apiKey: string): Record<string, string> {
  return prepareLLMTransportRequest({
    target: {
      dialect: "openai_chat_completions",
      baseUrl: "https://placeholder.invalid/v1",
      model: "placeholder",
      apiKey
    },
    messages: [],
    temperature: 0,
    maxTokens: 1,
    stream: false
  }).headers;
}

export function buildChatCompletionRequest(input: {
  model: string;
  messages: LLMMessage[];
  temperature: number;
  maxTokens: number;
  stream: boolean;
  target?: Pick<ModelTarget, "thinkingMode" | "reasoningEffort" | "includeStreamUsage" | "providerUserId">;
}) {
  return prepareLLMTransportRequest({
    target: {
      dialect: "openai_chat_completions",
      baseUrl: "https://placeholder.invalid/v1",
      model: input.model,
      apiKey: "test-placeholder",
      thinkingMode: input.target?.thinkingMode,
      reasoningEffort: input.target?.reasoningEffort,
      includeStreamUsage: input.target?.includeStreamUsage,
      providerUserId: input.target?.providerUserId
    },
    messages: input.messages,
    temperature: input.temperature,
    maxTokens: input.maxTokens,
    stream: input.stream
  }).body;
}

/** 供应商排障 ID 只取响应头；SSE completion id 是生成对象身份，不能冒充请求 ID。 */
export function providerRequestIdFromHeaders(headers: Headers): string | null {
  const value = headers.get("x-request-id")?.trim();
  return value && /^[A-Za-z0-9._:-]{1,120}$/.test(value) ? value : null;
}

function safeUsageTokenCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

/** 将 OpenAI-compatible 流尾 usage 归一成平台台账字段；缺失字段明确记 0。 */
export function streamUsageFromPayload(
  payload: OpenAICompatibleStreamPayload
): StreamStatus["usage"] {
  if (!payload.usage) return null;
  return {
    inputTokens: safeUsageTokenCount(payload.usage.prompt_tokens),
    outputTokens: safeUsageTokenCount(payload.usage.completion_tokens),
    reasoningTokens: safeUsageTokenCount(payload.usage.completion_tokens_details?.reasoning_tokens),
    cacheReadTokens: safeUsageTokenCount(
      payload.usage.prompt_cache_hit_tokens
      ?? payload.usage.prompt_tokens_details?.cached_tokens
    ),
    cacheWriteTokens: safeUsageTokenCount(payload.usage.cache_write_tokens)
  };
}

/**
 * 流式对话。target 由服务端注册表提供（见 model-registry.ts）——
 * 绝不接受前端传来的接口地址或密钥，否则等于把服务端变成任意 HTTP 代理。
 */
type ProviderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

async function* chatCompletionStreamWithFetch(
  providerFetch: ProviderFetch,
  messages: LLMMessage[],
  maxTokensOverride?: number,
  target?: ModelTarget,
  status?: StreamStatus
): AsyncGenerator<string, void, unknown> {
  if (status) {
    status.finishReason = null;
    status.usedReasoning = false;
    status.providerRequestId = null;
    status.usage = null;
  }
  const config = target ? null : await loadLLMConfig();
  const endpoint = target?.baseUrl ?? (config ? resolveEndpoint(config) : undefined);
  const apiKey = target?.apiKey ?? process.env.LLM_API_KEY;
  const modelName = target?.model ?? config?.modelName ?? fallbackConfig.modelName;
  if (!endpoint || !apiKey) throw new Error("LLM 服务未配置");

  // 熔断键按「接口地址 + 模型名」隔离：某个模型失败不影响其他模型
  const breakerKey = `${endpoint}::${modelName}`;
  await assertBreakerClosed(breakerKey);
  const maxAttempts = Math.max(1, Math.min(target?.maxAttempts ?? MAX_ATTEMPTS, MAX_ATTEMPTS));
  const ttftTimeoutMs = Math.max(1_000, target?.ttftTimeoutMs ?? TTFT_TIMEOUT_MS);

  // 只在「还没吐出第一个字」之前重试。已经开始输出再重试，用户会看到重复内容。
  let lastError: LLMCallError | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (status && attempt > 0) {
      status.finishReason = null;
      status.usedReasoning = false;
      status.providerRequestId = null;
      status.usage = null;
    }
    if (attempt > 0) {
      const wait = lastError?.detail.retryAfterMs ?? backoffDelay(attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }

    const controller = new AbortController();
    const totalTimer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
    let stageTimer: ReturnType<typeof setTimeout> | null = null;
    const armStageTimeout = (ms: number) => {
      if (stageTimer) clearTimeout(stageTimer);
      stageTimer = setTimeout(() => controller.abort(), ms);
    };
    const clearTimers = () => {
      clearTimeout(totalTimer);
      if (stageTimer) clearTimeout(stageTimer);
    };

    let started = false;   // 是否已产出内容；产出后不再重试
    let sawAnswerContent = false;
    let sawReasoning = false;   // 是否见到推理型模型的思考流
    try {
      armStageTimeout(CONNECT_TIMEOUT_MS);
      for await (const event of streamLLMTransport({
        target: {
          dialect: target?.transport ?? "openai_chat_completions",
          baseUrl: endpoint,
          model: modelName,
          apiKey,
          thinkingMode: target?.thinkingMode,
          reasoningEffort: target?.reasoningEffort,
          includeStreamUsage: target?.includeStreamUsage,
          providerUserId: target?.providerUserId
        },
        messages,
        temperature: target?.temperature ?? config?.temperature ?? fallbackConfig.temperature,
        maxTokens: maxTokensOverride ?? config?.maxTokens ?? fallbackConfig.maxTokens,
        fetch: providerFetch,
        signal: controller.signal
      })) {
        if (event.type === "metadata") {
          if (status) status.providerRequestId = event.providerRequestId;
          armStageTimeout(ttftTimeoutMs);
          continue;
        }
        // Every valid provider event proves the connection is alive. Text and
        // hidden reasoning share the same idle timeout, but only visible text
        // marks the response as started for duplicate-safe retry semantics.
        armStageTimeout(IDLE_TIMEOUT_MS);
        if (event.type === "reasoning_delta") {
          sawReasoning = true;
          continue;
        }
        if (event.type === "text_delta") {
          const piece = event.text;
          if (piece) {
            started = true;
            if (piece.trim()) sawAnswerContent = true;
            yield piece;
          }
          continue;
        }
        if (status) {
          status.finishReason = event.finishReason;
          status.usage = event.usage;
        }
      }
      clearTimers();
      if (status) status.usedReasoning = sawReasoning;
      const completion = validateOpenAISseCompletion(sawAnswerContent, 0);
      if (!completion.ok) {
        const classified: ClassifiedError = {
          category: "server_error",
          retryable: true,
          userMessage: "回答服务暂时没有返回有效内容，请稍后重试。",
          logReason: completion.safeReason
        };
        lastError = new LLMCallError(classified);
        if (!started && attempt < maxAttempts - 1) continue;
        await recordBreakerFailure(breakerKey, classified.category);
        throw lastError;
      }
      await recordBreakerSuccess(breakerKey);
      return;
    } catch (error) {
      clearTimers();
      if (error instanceof LLMCallError) throw error;
      const classified: ClassifiedError = error instanceof LLMTransportHttpError
        ? classifyHttpStatus(error.status, "", error.retryAfter)
        : error instanceof LLMTransportProtocolError
          ? {
              category: "server_error",
              retryable: true,
              userMessage: "回答服务暂时没有返回有效内容，请稍后重试。",
              logReason: `transport_${error.code}`
            }
          : classifyThrown(error);
      lastError = new LLMCallError(classified);
      // 已经开始输出后不再重试，避免用户看到重复内容
      if (classified.retryable && !started && attempt < maxAttempts - 1) continue;
      if (!["quota", "auth"].includes(classified.category)) {
        await recordBreakerFailure(breakerKey, classified.category);
      }
      throw lastError;
    }
  }
  throw lastError ?? new Error("模型调用失败");
}

export async function* chatCompletionStream(
  messages: LLMMessage[],
  maxTokensOverride?: number,
  target?: ModelTarget,
  status?: StreamStatus
): AsyncGenerator<string, void, unknown> {
  yield* chatCompletionStreamWithFetch(fetch, messages, maxTokensOverride, target, status);
}

/**
 * 仅供服务端集成测试把供应商网络替换为确定性字节流。生产路由不会暴露或读取此依赖，
 * 因此浏览器仍不能注入接口地址、请求实现或密钥；测试同时保留真实协议解析与重试逻辑。
 */
export function createChatCompletionFetchTestAdapter(providerFetch: ProviderFetch): typeof chatCompletionStream {
  return async function* testChatCompletionStream(messages, maxTokensOverride, target, status) {
    yield* chatCompletionStreamWithFetch(providerFetch, messages, maxTokensOverride, target, status);
  };
}

export async function chatCompletion(messages: LLMMessage[]): Promise<{ content: string; model: string }> {
  const config = await loadLLMConfig();
  const endpoint = resolveEndpoint(config);
  const apiKey = process.env.LLM_API_KEY;
  if (!endpoint || !apiKey) throw new Error("LLM 服务未配置");

  await assertBreakerClosed();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
  try {
    const result = await completeLLMTransport({
      target: {
        dialect: "openai_chat_completions",
        baseUrl: endpoint,
        model: config.modelName,
        apiKey
      },
      messages,
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      signal: controller.signal
    });
    const content = result.content;
    if (!content) {
      await recordBreakerFailure(undefined, "empty_response");
      throw new Error("模型服务没有返回内容");
    }
    await recordBreakerSuccess();
    return { content, model: result.model };
  } catch (error) {
    if (error instanceof LLMTransportHttpError) {
      await recordBreakerFailure(undefined, `http_${error.status}`);
      throw new Error(`模型服务返回 ${error.status}`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}


/**
 * 让模型自己决定调用哪些工具。模型不支持工具协议时返回 null，由上层退回规则匹配。
 * 这是「换成甲方的大模型后自动升档」的关键：不用改代码，能力强了自然走更准的路径。
 */
export async function planToolsByModel(
  question: string, toolDefs: unknown[]
): Promise<{ name: string; args: Record<string, unknown> }[] | null> {
  if (!modelDrivenToolPlanningEnabled()) return null;   // 默认关闭，见 llm-capabilities.ts 的说明
  const config = await loadLLMConfig();
  const endpoint = resolveEndpoint(config);
  const apiKey = process.env.LLM_API_KEY;
  if (!endpoint || !apiKey) return null;

  const capabilities = await detectCapabilities(endpoint, apiKey, config.modelName);
  if (!capabilities.nativeToolCalls) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const result = await completeLLMTransport({
      target: {
        dialect: "openai_chat_completions",
        baseUrl: endpoint,
        model: config.modelName,
        apiKey
      },
      messages: [
        { role: "system", content: "你是高校图书馆学科智能体的调度环节。判断回答用户这个问题需要查平台的哪些数据源，需要就调用对应工具，不需要就不调用任何工具。不要回答问题本身。" },
        { role: "user", content: question }
      ],
      temperature: config.temperature,
      maxTokens: 200,
      tools: toolDefs,
      signal: controller.signal
    });
    return result.toolCalls
      .map((call) => {
        if (!call.name) return null;
        return { name: call.name, args: call.arguments };
      })
      .filter((item): item is { name: string; args: Record<string, unknown> } => item !== null)
      .slice(0, 3);
  } catch {
    return null;   // 探测或调度失败一律回落规则路径，不影响用户拿到回答
  } finally {
    clearTimeout(timer);
  }
}
