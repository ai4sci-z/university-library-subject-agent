import { fileURLToPath } from "node:url";
import {
  assertModelAllowed,
  findModel,
  resolveApiKey,
  type ModelOption
} from "./model-registry.js";
import {
  LLMTransportHttpError,
  LLMTransportProtocolError,
  streamLLMTransport
} from "./llm-provider-transport.js";

const MANUAL_MODEL_IDS = ["claude-configured", "openai-configured", "customer-openai"] as const;
const PROBE_TIMEOUT_MS = 45_000;
const PROBE_ATTEMPTS = 3;

type ProviderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface ConfiguredModelProbeResult {
  id: string;
  ok: true;
}

type ProbeRetryOptions = {
  providerFetch?: ProviderFetch;
  timeoutMs?: number;
  attempts?: number;
  sleep?: (delayMs: number) => Promise<void>;
};

export async function probeConfiguredModel(
  option: ModelOption,
  apiKey: string,
  providerFetch: ProviderFetch = globalThis.fetch,
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<ConfiguredModelProbeResult> {
  assertModelAllowed(option);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let sawText = false;
  let sawDone = false;
  try {
    for await (const event of streamLLMTransport({
      target: {
        dialect: option.transport,
        baseUrl: option.baseUrl,
        model: option.model,
        apiKey,
        thinkingMode: option.thinkingMode,
        reasoningEffort: option.reasoningEffort,
        includeStreamUsage: option.includeStreamUsage
      },
      messages: [{ role: "user", content: "只回复：OK" }],
      temperature: 0,
      maxTokens: 128,
      fetch: providerFetch,
      signal: controller.signal
    })) {
      if (event.type === "text_delta" && event.text.trim()) sawText = true;
      if (event.type === "done") {
        // A terminal event can still represent truncated or filtered output.
        // null remains valid for compatible endpoints that only send [DONE].
        if (event.finishReason !== null && event.finishReason !== "stop" && event.finishReason !== "stop_sequence") {
          throw new LLMTransportProtocolError("invalid_response");
        }
        sawDone = true;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  if (!sawText || !sawDone) throw new LLMTransportProtocolError("invalid_response");
  return { id: option.id, ok: true };
}

function isRetryableProbeError(error: unknown): boolean {
  if (error instanceof LLMTransportHttpError) return error.status === 429 || error.status >= 500;
  if (error instanceof Error && error.name === "AbortError") return true;
  return error instanceof TypeError;
}

export async function probeConfiguredModelWithRetry(
  option: ModelOption,
  apiKey: string,
  {
    providerFetch = globalThis.fetch,
    timeoutMs = PROBE_TIMEOUT_MS,
    attempts = PROBE_ATTEMPTS,
    sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs))
  }: ProbeRetryOptions = {}
): Promise<ConfiguredModelProbeResult> {
  const boundedAttempts = Math.max(1, Math.min(PROBE_ATTEMPTS, Math.floor(attempts)));
  let lastError: unknown;
  for (let attempt = 0; attempt < boundedAttempts; attempt += 1) {
    try {
      return await probeConfiguredModel(option, apiKey, providerFetch, timeoutMs);
    } catch (error) {
      lastError = error;
      if (!isRetryableProbeError(error) || attempt === boundedAttempts - 1) throw error;
      await sleep(1_000 * (2 ** attempt));
    }
  }
  throw lastError;
}

function safeFailureCategory(error: unknown): string {
  if (error instanceof LLMTransportHttpError) return `http_${error.status}`;
  if (error instanceof LLMTransportProtocolError) return `protocol_${error.code}`;
  if (error instanceof Error && error.name === "AbortError") return "timeout";
  return "transport_error";
}

export async function verifyConfiguredManualModels(): Promise<ConfiguredModelProbeResult[]> {
  const results: ConfiguredModelProbeResult[] = [];
  for (const id of MANUAL_MODEL_IDS) {
    const option = findModel(id);
    if (!option) continue;
    const apiKey = resolveApiKey(option);
    if (!apiKey) throw new Error(`configured_model_missing_key:${id}`);
    try {
      results.push(await probeConfiguredModelWithRetry(option, apiKey));
    } catch (error) {
      process.stderr.write(`${JSON.stringify({ ok: false, id, category: safeFailureCategory(error) })}\n`);
      throw new Error(`configured_model_probe_failed:${id}`);
    }
  }
  return results;
}

async function main() {
  const results = await verifyConfiguredManualModels();
  process.stdout.write(`${JSON.stringify({ ok: true, probed: results })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(() => process.exit(1));
}
