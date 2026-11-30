// 联网搜索适配层：对接 SearXNG 兼容的 JSON 检索协议（GET /search?q=…&format=json）。
// WEB_SEARCH_ENDPOINT 为检索服务基址，WEB_SEARCH_API_KEY 可选并作为 Bearer 头发送。

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export type WebSearchIntent = "academic" | "current" | "general";
export type WebSearchCategory = "science" | "general";
export type WebSearchStatus = "ok" | "empty" | "degraded" | "failed";
export type WebSearchCircuitState = "closed" | "open" | "half_open";
export type WebSearchErrorCategory =
  | "not_configured"
  | "invalid_config"
  | "invalid_request"
  | "rate_limited"
  | "http_4xx"
  | "http_error"
  | "server_error"
  | "timeout"
  | "network"
  | "invalid_response"
  | "circuit_open"
  | "upstream_degraded";

export interface WebSearchUnresponsiveEngine {
  engine: string;
  reason: string;
}

export interface WebSearchFailure {
  attempt: number;
  category: WebSearchErrorCategory;
  message: string;
  httpStatus?: number;
  retryAfterMs?: number;
}

export interface WebSearchMetadata {
  intent: WebSearchIntent;
  category: WebSearchCategory;
  attempts: number;
  retryCount: number;
  latencyMs: number;
  unresponsiveEngines: WebSearchUnresponsiveEngine[];
  failures: WebSearchFailure[];
  circuit: WebSearchCircuitState;
  httpStatus?: number;
  errorCategory?: WebSearchErrorCategory;
  fallbackFrom?: WebSearchCategory;
}

export interface WebSearchResponse {
  status: WebSearchStatus;
  results: WebSearchResult[];
  metadata: WebSearchMetadata;
}

export interface WebSearchRequestOptions {
  intent?: WebSearchIntent;
  limit?: number;
  /** 综合引擎全部受限时，用学术引擎为科研问答兜底；真实空结果不会触发。 */
  academicFallback?: boolean;
}

export type WebSearchFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface WebSearchClientOptions {
  endpoint?: string | (() => string | undefined);
  apiKey?: string | (() => string | undefined);
  fetchImpl?: WebSearchFetch;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  maxRetryAfterMs?: number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  breakerFailureThreshold?: number;
  breakerCooldownMs?: number;
}

export interface WebSearchClient {
  search(query: string, options?: WebSearchRequestOptions): Promise<WebSearchResponse>;
}

/** Keep upstream diagnostics for operators, but do not alarm users when fallback engines supplied enough evidence. */
export function shouldSurfacePartialSearchNotice(status: WebSearchStatus, verifiedResultCount: number): boolean {
  return status === "degraded" && verifiedResultCount < 2;
}

interface SearxngResult {
  title?: unknown;
  url?: unknown;
  content?: unknown;
  snippet?: unknown;
}

interface SearchAttemptSuccess {
  results: WebSearchResult[];
  unresponsiveEngines: WebSearchUnresponsiveEngine[];
  httpStatus: number;
}

class SearchAttemptError extends Error {
  constructor(
    message: string,
    readonly category: WebSearchErrorCategory,
    readonly retryable: boolean,
    readonly httpStatus?: number,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "SearchAttemptError";
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function clampInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.trunc(value as number)));
}

function resolveOption(value: string | (() => string | undefined) | undefined): string | undefined {
  const resolved = typeof value === "function" ? value() : value;
  const trimmed = resolved?.trim();
  return trimmed || undefined;
}

function categoryForIntent(intent: WebSearchIntent): WebSearchCategory {
  return intent === "academic" ? "science" : "general";
}

function parseUnresponsiveEngines(value: unknown): WebSearchUnresponsiveEngine[] {
  if (!Array.isArray(value)) return [];

  const parsed: WebSearchUnresponsiveEngine[] = [];
  for (const item of value) {
    if (Array.isArray(item)) {
      const engine = typeof item[0] === "string" ? item[0].trim() : "";
      const reason = typeof item[1] === "string" ? item[1].trim() : "unknown";
      if (engine) parsed.push({ engine, reason: reason || "unknown" });
      continue;
    }
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const engineValue = record.engine ?? record.name;
      const reasonValue = record.reason ?? record.error;
      const engine = typeof engineValue === "string" ? engineValue.trim() : "";
      const reason = typeof reasonValue === "string" ? reasonValue.trim() : "unknown";
      if (engine) parsed.push({ engine, reason: reason || "unknown" });
      continue;
    }
    if (typeof item === "string" && item.trim()) {
      parsed.push({ engine: item.trim(), reason: "unknown" });
    }
  }
  return parsed;
}

function normalizeResults(value: unknown, limit: number): WebSearchResult[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is SearxngResult => Boolean(item && typeof item === "object"))
    .flatMap((item) => {
      if (typeof item.title !== "string" || typeof item.url !== "string") return [];
      const title = item.title.trim();
      const url = item.url.trim();
      if (!title || !url) return [];
      const rawSnippet = typeof item.content === "string"
        ? item.content
        : typeof item.snippet === "string" ? item.snippet : "";
      return [{ title, url, snippet: rawSnippet }];
    })
    .slice(0, limit);
}

function retryAfterMilliseconds(header: string | null, now: number, maximum: number): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  const rawMilliseconds = Number.isFinite(seconds)
    ? Math.max(0, seconds * 1_000)
    : Math.max(0, Date.parse(header) - now);
  if (!Number.isFinite(rawMilliseconds)) return undefined;
  return Math.min(maximum, Math.round(rawMilliseconds));
}

async function responseDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.replace(/\s+/g, " ").trim().slice(0, 200);
  } catch {
    return "";
  }
}

function httpFailure(response: Response, detail: string, retryAfterMs?: number): SearchAttemptError {
  const suffix = detail ? `: ${detail}` : "";
  if (response.status === 429) {
    return new SearchAttemptError(`检索服务限流 (${response.status})${suffix}`, "rate_limited", true, response.status, retryAfterMs);
  }
  if (response.status === 408) {
    return new SearchAttemptError(`检索服务请求超时 (${response.status})${suffix}`, "timeout", true, response.status);
  }
  if (response.status >= 500) {
    return new SearchAttemptError(`检索服务错误 (${response.status})${suffix}`, "server_error", true, response.status);
  }
  if (response.status >= 400 && response.status < 500) {
    return new SearchAttemptError(`检索请求错误 (${response.status})${suffix}`, "http_4xx", false, response.status);
  }
  return new SearchAttemptError(`检索服务返回非成功状态 (${response.status})${suffix}`, "http_error", false, response.status);
}

function failureFrom(error: unknown, attempt: number): WebSearchFailure {
  if (error instanceof SearchAttemptError) {
    return {
      attempt,
      category: error.category,
      message: error.message,
      httpStatus: error.httpStatus,
      retryAfterMs: error.retryAfterMs
    };
  }
  return {
    attempt,
    category: "network",
    message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)
  };
}

function failedResponse(
  startedAt: number,
  now: () => number,
  intent: WebSearchIntent,
  category: WebSearchCategory,
  circuit: WebSearchCircuitState,
  failures: WebSearchFailure[],
  attempts: number,
  errorCategory: WebSearchErrorCategory,
  httpStatus?: number
): WebSearchResponse {
  return {
    status: "failed",
    results: [],
    metadata: {
      intent,
      category,
      attempts,
      retryCount: Math.max(0, attempts - 1),
      latencyMs: Math.max(0, now() - startedAt),
      unresponsiveEngines: [],
      failures,
      circuit,
      errorCategory,
      httpStatus
    }
  };
}

export function isWebSearchConfigured(): boolean {
  return Boolean(process.env.WEB_SEARCH_ENDPOINT?.trim());
}

export function createWebSearchClient(options: WebSearchClientOptions = {}): WebSearchClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = clampInteger(options.timeoutMs, 8_000, 1, 120_000);
  const maxAttempts = clampInteger(options.maxAttempts, 3, 1, 5);
  const retryBaseMs = clampInteger(options.retryBaseMs, 400, 0, 30_000);
  const maxRetryAfterMs = clampInteger(options.maxRetryAfterMs, 30_000, 0, 300_000);
  const failureThreshold = clampInteger(options.breakerFailureThreshold, 3, 1, 100);
  const breakerCooldownMs = clampInteger(options.breakerCooldownMs, 30_000, 1, 3_600_000);
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;

  let consecutiveFailures = 0;
  let circuitOpenedAt: number | undefined;
  let halfOpenInFlight = false;

  const registerSuccess = () => {
    consecutiveFailures = 0;
    circuitOpenedAt = undefined;
  };

  const registerFailure = (wasHalfOpen: boolean): WebSearchCircuitState => {
    consecutiveFailures = wasHalfOpen ? failureThreshold : consecutiveFailures + 1;
    if (consecutiveFailures >= failureThreshold) {
      circuitOpenedAt = now();
      return "open";
    }
    return "closed";
  };

  const searchOnce = async (
    endpoint: string,
    apiKey: string | undefined,
    query: string,
    category: WebSearchCategory,
    limit: number
  ): Promise<SearchAttemptSuccess> => {
    let url: URL;
    try {
      url = new URL(`${endpoint.replace(/\/$/, "")}/search`);
    } catch {
      throw new SearchAttemptError("WEB_SEARCH_ENDPOINT 不是有效 URL", "invalid_config", false);
    }
    url.searchParams.set("q", query);
    url.searchParams.set("format", "json");
    url.searchParams.set("categories", category);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        signal: controller.signal,
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : undefined
      });
    } catch (error) {
      clearTimeout(timer);
      if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        throw new SearchAttemptError(`检索请求超过 ${timeoutMs}ms`, "timeout", true);
      }
      throw new SearchAttemptError(
        `检索网络错误: ${error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160)}`,
        "network",
        true
      );
    }
    try {
      if (!response.ok) {
        const retryAfterMs = response.status === 429
          ? retryAfterMilliseconds(response.headers.get("retry-after"), now(), maxRetryAfterMs)
          : undefined;
        throw httpFailure(response, await responseDetail(response), retryAfterMs);
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw new SearchAttemptError(`检索响应超过 ${timeoutMs}ms`, "timeout", true, response.status);
        }
        throw new SearchAttemptError("检索服务返回了无效 JSON", "invalid_response", true, response.status);
      }
      if (!payload || typeof payload !== "object") {
        throw new SearchAttemptError("检索服务响应不是 JSON 对象", "invalid_response", true, response.status);
      }
      const record = payload as Record<string, unknown>;
      return {
        results: normalizeResults(record.results, limit),
        unresponsiveEngines: parseUnresponsiveEngines(record.unresponsive_engines),
        httpStatus: response.status
      };
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async search(query, requestOptions = {}) {
      const startedAt = now();
      const intent = requestOptions.intent ?? "general";
      const category = categoryForIntent(intent);
      const limit = clampInteger(requestOptions.limit, 5, 1, 10);

      if (!query.trim()) {
        return failedResponse(startedAt, now, intent, category, "closed", [], 0, "invalid_request");
      }

      let requestCircuit: WebSearchCircuitState = "closed";
      if (circuitOpenedAt !== undefined) {
        const cooldownElapsed = now() - circuitOpenedAt >= breakerCooldownMs;
        if (!cooldownElapsed || halfOpenInFlight) {
          return failedResponse(startedAt, now, intent, category, "open", [], 0, "circuit_open");
        }
        requestCircuit = "half_open";
        halfOpenInFlight = true;
      }

      let endpoint: string | undefined;
      let apiKey: string | undefined;
      try {
        endpoint = resolveOption(options.endpoint ?? (() => process.env.WEB_SEARCH_ENDPOINT));
        apiKey = resolveOption(options.apiKey ?? (() => process.env.WEB_SEARCH_API_KEY));
      } catch {
        if (requestCircuit === "half_open") halfOpenInFlight = false;
        return failedResponse(startedAt, now, intent, category, requestCircuit, [], 0, "invalid_config");
      }
      if (!endpoint) {
        if (requestCircuit === "half_open") halfOpenInFlight = false;
        return failedResponse(startedAt, now, intent, category, requestCircuit, [], 0, "not_configured");
      }

      const failures: WebSearchFailure[] = [];
      let attempts = 0;
      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          attempts = attempt;
          try {
            let result = await searchOnce(endpoint, apiKey, query.trim(), category, limit);
            let effectiveCategory = category;
            let fallbackFrom: WebSearchCategory | undefined;
            if (
              category === "general"
              && requestOptions.academicFallback === true
              && result.results.length === 0
              && result.unresponsiveEngines.length > 0
            ) {
              try {
                const fallback = await searchOnce(endpoint, apiKey, query.trim(), "science", limit);
                attempts += 1;
                if (fallback.results.length > 0) {
                  result = {
                    ...fallback,
                    unresponsiveEngines: [...result.unresponsiveEngines, ...fallback.unresponsiveEngines]
                  };
                  effectiveCategory = "science";
                  fallbackFrom = "general";
                }
              } catch (fallbackError) {
                attempts += 1;
                failures.push(failureFrom(fallbackError, attempts));
              }
            }
            const degraded = result.unresponsiveEngines.length > 0;
            const status: WebSearchStatus = degraded ? "degraded" : result.results.length > 0 ? "ok" : "empty";

            let outcomeCircuit: WebSearchCircuitState = requestCircuit;
            if (!degraded || result.results.length > 0) {
              registerSuccess();
            } else {
              const nextCircuit = registerFailure(requestCircuit === "half_open");
              if (requestCircuit === "closed") outcomeCircuit = nextCircuit;
            }

            return {
              status,
              results: result.results,
              metadata: {
                intent,
                category: effectiveCategory,
                attempts,
                retryCount: Math.max(0, attempts - 1),
                latencyMs: Math.max(0, now() - startedAt),
                unresponsiveEngines: result.unresponsiveEngines,
                failures,
                circuit: outcomeCircuit,
                httpStatus: result.httpStatus,
                errorCategory: degraded ? "upstream_degraded" : undefined,
                fallbackFrom
              }
            };
          } catch (error) {
            const normalized = error instanceof SearchAttemptError
              ? error
              : new SearchAttemptError(String(error), "network", true);
            const failure = failureFrom(normalized, attempt);
            failures.push(failure);
            if (!normalized.retryable || attempt === maxAttempts) break;

            const exponentialCeiling = retryBaseMs * (2 ** (attempt - 1));
            const jitterDelay = Math.round(Math.max(0, Math.min(1, random())) * exponentialCeiling);
            await sleep(normalized.retryAfterMs ?? jitterDelay);
          }
        }

        const lastFailure = failures[failures.length - 1];
        const circuit = registerFailure(requestCircuit === "half_open");
        return failedResponse(
          startedAt,
          now,
          intent,
          category,
          circuit,
          failures,
          attempts,
          lastFailure?.category ?? "network",
          lastFailure?.httpStatus
        );
      } finally {
        if (requestCircuit === "half_open") halfOpenInFlight = false;
      }
    }
  };
}

const defaultWebSearchClient = createWebSearchClient({
  timeoutMs: Number(process.env.WEB_SEARCH_TIMEOUT_MS) || 12_000,
  maxAttempts: Number(process.env.WEB_SEARCH_MAX_ATTEMPTS) || 3,
  breakerFailureThreshold: Number(process.env.WEB_SEARCH_BREAKER_THRESHOLD) || 3,
  breakerCooldownMs: Number(process.env.WEB_SEARCH_BREAKER_COOLDOWN_MS) || 30_000
});

/** 类型化检索接口：区分真实空结果、上游降级与请求失败。 */
export async function searchWebDetailed(
  query: string,
  options: WebSearchRequestOptions = {}
): Promise<WebSearchResponse> {
  return defaultWebSearchClient.search(query, options);
}

/** 兼容旧调用：上层只需要结果数组时继续使用该包装。 */
export async function searchWeb(query: string, limit = 5): Promise<WebSearchResult[]> {
  const response = await searchWebDetailed(query, { limit, academicFallback: true });
  return response.results;
}
