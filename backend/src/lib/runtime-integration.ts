import { randomUUID } from "node:crypto";
import { createCsv } from "./csv.js";
import { parseCsv } from "./csv-parser.js";

export const RUNTIME_INTEGRATION_PROTOCOL = "runtime-export-integration-v1" as const;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_FIELD_MAP_ENTRIES = 100;

export type RuntimeIntegrationFormat = "json" | "csv";

export interface RuntimeIntegrationConfig {
  targetUrl: string | null;
  authToken: string | null;
  timeoutMs: number;
  maxResponseBytes: number;
  fieldMap: Readonly<Record<string, string>>;
}

export interface RuntimeIntegrationPayload {
  object: string;
  format: RuntimeIntegrationFormat;
  schemaVersion: string;
  columns?: readonly string[];
  rows?: readonly Record<string, unknown>[];
  csv?: string;
  [key: string]: unknown;
}

export interface RuntimeIntegrationEnvelope {
  protocol: typeof RUNTIME_INTEGRATION_PROTOCOL;
  requestId: string;
  idempotencyKey: string;
  object: string;
  format: RuntimeIntegrationFormat;
  schemaVersion: string;
  fieldMap: Readonly<Record<string, string>>;
  payload: RuntimeIntegrationPayload;
}

export interface RuntimeIntegrationDependencies {
  fetch?: typeof fetch;
}

export class RuntimeIntegrationError extends Error {
  constructor(
    public readonly code: "invalid_config" | "target_not_configured" | "timeout" | "network" | "response_too_large" | "target_rejected",
    public readonly status?: number
  ) {
    super(code === "invalid_config" ? "运行数据对接配置无效"
      : code === "target_not_configured" ? "运行数据对接目标尚未配置"
        : code === "timeout" ? "运行数据对接请求超时"
          : code === "network" ? "运行数据对接目标不可达"
            : code === "response_too_large" ? "运行数据对接响应超过大小上限"
              : "运行数据对接目标拒绝请求");
    this.name = "RuntimeIntegrationError";
  }
}

function configured(value: string | undefined): string | null {
  const normalized = value?.trim();
  if (!normalized || /^(?:none|null|placeholder|changeme)$/iu.test(normalized) || normalized.startsWith("<")) return null;
  return normalized;
}

function boundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function normalizeTargetUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:")
      || url.username || url.password || url.search || url.hash) return null;
    return url.toString().replace(/\/$/u, "");
  } catch {
    return null;
  }
}

function parseFieldMap(value: string | null): Readonly<Record<string, string>> {
  if (!value) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new RuntimeIntegrationError("invalid_config"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new RuntimeIntegrationError("invalid_config");
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > MAX_FIELD_MAP_ENTRIES) throw new RuntimeIntegrationError("invalid_config");
  const result: Record<string, string> = {};
  const targets = new Set<string>();
  for (const [source, target] of entries) {
    if (!source || source === "__proto__" || typeof target !== "string" || !target.trim() || target === "__proto__"
      || source.length > 120 || target.length > 120 || targets.has(target)) {
      throw new RuntimeIntegrationError("invalid_config");
    }
    targets.add(target);
    result[source] = target.trim();
  }
  return result;
}

export function loadRuntimeIntegrationConfig(environment: NodeJS.ProcessEnv = process.env): RuntimeIntegrationConfig {
  const targetUrl = normalizeTargetUrl(configured(environment.RUNTIME_INTEGRATION_TARGET_URL));
  if (configured(environment.RUNTIME_INTEGRATION_TARGET_URL) && !targetUrl) throw new RuntimeIntegrationError("invalid_config");
  return {
    targetUrl,
    authToken: configured(environment.RUNTIME_INTEGRATION_AUTH_TOKEN),
    timeoutMs: boundedInteger(environment.RUNTIME_INTEGRATION_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 1_000, 120_000),
    maxResponseBytes: boundedInteger(environment.RUNTIME_INTEGRATION_MAX_RESPONSE_BYTES, DEFAULT_MAX_RESPONSE_BYTES, 1_024, 4 * 1024 * 1024),
    fieldMap: parseFieldMap(configured(environment.RUNTIME_INTEGRATION_FIELD_MAP_JSON))
  };
}

function mappedField(name: string, fieldMap: Readonly<Record<string, string>>): string {
  return fieldMap[name] ?? name;
}

function mapRecord(row: Record<string, unknown>, fieldMap: Readonly<Record<string, string>>): Record<string, unknown> {
  const mapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const target = mappedField(key, fieldMap);
    if (Object.hasOwn(mapped, target)) throw new RuntimeIntegrationError("invalid_config");
    mapped[target] = value;
  }
  return mapped;
}

/** Apply the server-owned field map while preserving the export schema and row order. */
export function mapRuntimeExportPayload(
  payload: RuntimeIntegrationPayload,
  fieldMap: Readonly<Record<string, string>>
): RuntimeIntegrationPayload {
  const mapped = { ...payload };
  if (payload.format === "json") {
    if (payload.columns) mapped.columns = payload.columns.map((column) => mappedField(column, fieldMap));
    if (payload.rows) mapped.rows = payload.rows.map((row) => mapRecord(row, fieldMap));
    return mapped;
  }
  if (typeof payload.csv !== "string") throw new RuntimeIntegrationError("invalid_config");
  const columns = payload.columns?.map(String) ?? Object.keys(parseCsv(payload.csv, { strictColumns: true })[0] ?? {});
  const rows = parseCsv(payload.csv, { strictColumns: true });
  const mappedColumns = columns.map((column) => mappedField(column, fieldMap));
  if (new Set(mappedColumns).size !== mappedColumns.length) throw new RuntimeIntegrationError("invalid_config");
  mapped.columns = mappedColumns;
  mapped.csv = createCsv(mappedColumns, rows.map((row) => columns.map((column) => row[column] ?? "")));
  return mapped;
}

function requestKey(value: string | undefined): string {
  const normalized = value?.trim();
  return normalized && /^[A-Za-z0-9_-]{8,64}$/u.test(normalized) ? normalized : randomUUID();
}

async function consumeResponse(response: Response, maxBytes: number): Promise<number> {
  if (!response.body) {
    const text = await response.text();
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > maxBytes) throw new RuntimeIntegrationError("response_too_large");
    return bytes;
  }
  const reader = response.body.getReader();
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) return bytes;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new RuntimeIntegrationError("response_too_large");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function dispatchRuntimeExport(input: {
  payload: RuntimeIntegrationPayload;
  requestId: string;
  idempotencyKey?: string;
  dryRun?: boolean;
  config?: RuntimeIntegrationConfig;
  dependencies?: RuntimeIntegrationDependencies;
}): Promise<{
  status: "dry_run" | "sent";
  protocol: typeof RUNTIME_INTEGRATION_PROTOCOL;
  object: string;
  format: RuntimeIntegrationFormat;
  requestId: string;
  idempotencyKey: string;
  mappedFieldCount: number;
  payloadBytes: number;
  targetConfigured: boolean;
  responseStatus?: number;
  responseBytes?: number;
}> {
  const config = input.config ?? loadRuntimeIntegrationConfig();
  const key = requestKey(input.idempotencyKey);
  const mappedPayload = mapRuntimeExportPayload(input.payload, config.fieldMap);
  const envelope: RuntimeIntegrationEnvelope = {
    protocol: RUNTIME_INTEGRATION_PROTOCOL,
    requestId: input.requestId,
    idempotencyKey: key,
    object: mappedPayload.object,
    format: mappedPayload.format,
    schemaVersion: mappedPayload.schemaVersion,
    fieldMap: config.fieldMap,
    payload: mappedPayload
  };
  const body = JSON.stringify(envelope);
  const payloadBytes = new TextEncoder().encode(body).byteLength;
  if (input.dryRun !== false) {
    return {
      status: "dry_run", protocol: RUNTIME_INTEGRATION_PROTOCOL, object: mappedPayload.object,
      format: mappedPayload.format, requestId: input.requestId, idempotencyKey: key,
      mappedFieldCount: Object.keys(config.fieldMap).length, payloadBytes,
      targetConfigured: Boolean(config.targetUrl)
    };
  }
  if (!config.targetUrl) throw new RuntimeIntegrationError("target_not_configured");
  const fetchImpl = input.dependencies?.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchImpl(config.targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-request-id": input.requestId,
          "idempotency-key": key,
          ...(config.authToken ? { authorization: `Bearer ${config.authToken}` } : {})
        },
        body,
        signal: controller.signal
      });
    } catch (error) {
      if (controller.signal.aborted) throw new RuntimeIntegrationError("timeout");
      throw new RuntimeIntegrationError("network");
    }
    const responseBytes = await consumeResponse(response, config.maxResponseBytes);
    if (!response.ok) throw new RuntimeIntegrationError("target_rejected", response.status);
    return {
      status: "sent", protocol: RUNTIME_INTEGRATION_PROTOCOL, object: mappedPayload.object,
      format: mappedPayload.format, requestId: input.requestId, idempotencyKey: key,
      mappedFieldCount: Object.keys(config.fieldMap).length, payloadBytes,
      targetConfigured: true, responseStatus: response.status, responseBytes
    };
  } finally {
    clearTimeout(timer);
  }
}
