import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { summarizePerformance, type RequestSample } from "../../src/lib/performance-metrics.js";

export type ClassroomAccount = { id: number; username: string; password: string };
export type ClassroomFixture = {
  marker: string; accounts: ClassroomAccount[]; resourceId: number; resourceIds: number[];
  query: string; subject: string; resourceCount: number;
  filteredResourceCount: number;
};
export type ClassroomScenarioOptions = {
  rounds: number; pauseMs: number; timeoutMs: number; network: "shared" | "distinct";
  signal?: AbortSignal;
};
export type RpcRequest = {
  procedure: string; mutation?: boolean; input?: unknown; token?: string; session: number;
};
export type RpcReply = {
  status: number; data?: unknown; errorCode?: string; durationMs: number; rateLimitObserved: boolean;
};
export type ClassroomTransport = (request: RpcRequest) => Promise<RpcReply>;
export type ClassroomSample = RequestSample & { phase: "setup" | "business" | "isolation"; session: number; round: number; startedAtMs: number };
export type ExpectedAnnotation = { id?: number; userId: number; resourceId: number; content: string };
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const positiveId = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const fixedError = (code: string | undefined) => code && ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "TOO_MANY_REQUESTS",
  "BAD_REQUEST", "INTERNAL_SERVER_ERROR", "TIMEOUT", "NETWORK_ERROR", "INVALID_RESPONSE", "CANCELLED"].includes(code) ? code : "HTTP_ERROR";

export function createClassroomTransport(baseUrl: URL, options: ClassroomScenarioOptions): ClassroomTransport {
  if (baseUrl.origin !== "http://127.0.0.1:8790" || baseUrl.href !== `${baseUrl.origin}/`) {
    throw new Error("Classroom HTTP target must be the isolated 127.0.0.1:8790 origin");
  }
  return async (request) => {
    if (options.signal?.aborted) return { status: 0, durationMs: 0, errorCode: "CANCELLED", rateLimitObserved: false };
    const startedAt = performance.now();
    const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json",
      "x-subject-agent-client-ip": options.network === "shared" ? "198.51.100.42" : `192.0.2.${request.session + 1}` };
    if (request.token) headers["x-local-auth-token"] = request.token;
    const url = new URL(`/trpc/${request.procedure}`, baseUrl);
    if (!request.mutation && request.input !== undefined) url.searchParams.set("input", JSON.stringify(request.input));
    try {
      const response = await fetch(url, { method: request.mutation ? "POST" : "GET", headers,
        ...(request.mutation ? { body: JSON.stringify(request.input ?? {}) } : {}),
        // Drain already-issued writes on cancellation; aborting fetch alone does not cancel server-side SQL.
        redirect: "error", signal: AbortSignal.timeout(options.timeoutMs) });
      const limited = response.headers.get("x-ratelimit-remaining");
      const rateLimitObserved = limited !== null && /^\d+$/.test(limited);
      let body: Record<string, unknown> | null = null;
      try { body = record(await response.json()); } catch { /* Invalid JSON must fail, including HTTP 200. */ }
      const error = record(body?.error);
      const result = record(body?.result);
      return { status: response.status, data: result?.data, durationMs: performance.now() - startedAt, rateLimitObserved,
        ...(!response.ok || error || !result ? { errorCode: response.status === 429 ? "TOO_MANY_REQUESTS"
          : fixedError(String(record(error?.data)?.code ?? "INVALID_RESPONSE")) } : {}) };
    } catch (error) {
      return { status: 0, durationMs: performance.now() - startedAt, rateLimitObserved: false,
        errorCode: options.signal?.aborted ? "CANCELLED"
          : error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name) ? "TIMEOUT" : "NETWORK_ERROR" };
    }
  };
}

export async function runClassroomScenario(fixture: ClassroomFixture, options: ClassroomScenarioOptions, execute: ClassroomTransport) {
  if (fixture.accounts.length < 2 || fixture.accounts.length > 100 || new Set(fixture.accounts.map((a) => a.id)).size !== fixture.accounts.length
    || !Number.isInteger(options.rounds) || options.rounds < 1 || options.rounds > 20
    || !Number.isInteger(options.pauseMs) || options.pauseMs < 0 || options.pauseMs > 5_000) {
    throw new Error("Invalid bounded classroom scenario");
  }
  const samples: ClassroomSample[] = [];
  const tokens: Array<string | undefined> = [];
  const expected: ExpectedAnnotation[] = [];
  const annotations = fixture.accounts.map(() => new Map<number, string>());
  const createdIds = new Set<number>();
  let inFlight = 0;
  let peakInFlight = 0;
  let integrityFailures = 0;
  let rateLimitObserved = true;
  const startedAt = performance.now();
  const perform = async (session: number, phase: ClassroomSample["phase"], endpoint: string, request: Omit<RpcRequest, "session" | "token">,
    validate: (reply: RpcReply) => boolean, round = 0, expectedDenied = false) => {
    const requestStartedAt = performance.now();
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    let reply: RpcReply;
    try { reply = options.signal?.aborted ? { status: 0, durationMs: 0, errorCode: "CANCELLED", rateLimitObserved: false }
      : await execute({ ...request, session, token: tokens[session] }); }
    catch { reply = { status: 0, durationMs: 0, errorCode: "NETWORK_ERROR", rateLimitObserved: false }; }
    finally { inFlight -= 1; }
    rateLimitObserved &&= reply.rateLimitObserved;
    const transportOk = expectedDenied ? reply.status === 404 && reply.errorCode === "NOT_FOUND"
      : reply.status === 200 && !reply.errorCode;
    let valid = false;
    try { valid = transportOk && validate(reply); } catch { valid = false; }
    if ((transportOk && !valid) || (expectedDenied && reply.status === 200)) integrityFailures += 1;
    samples.push({ phase, session, round, startedAtMs: requestStartedAt - startedAt, endpoint, status: reply.status, durationMs: reply.durationMs, ok: valid,
      ...(!valid ? { error: transportOk ? "DATA_MISMATCH" : fixedError(reply.errorCode) } : {}) });
    return valid ? reply.data : undefined;
  };

  // Real logins are paced; the business barrier opens only after every distinct session is authenticated.
  let nextLogin = 0;
  await Promise.all(Array.from({ length: Math.min(8, fixture.accounts.length) }, async () => {
    for (;;) {
      if (options.signal?.aborted) return;
      const session = nextLogin++;
      const account = fixture.accounts[session];
      if (!account) return;
      const result = record(await perform(session, "setup", "login", { procedure: "localAuth.login", mutation: true,
        input: { username: account.username, password: account.password, expectedRole: "user" } }, ({ data }) => {
        const result = record(data); const user = record(result?.user);
        return typeof result?.token === "string" && result.token.length > 0 && user?.id === account.id && user.role === "user";
      }));
      if (typeof result?.token === "string") tokens[session] = result.token;
    }
  }));
  const authenticatedSessions = tokens.filter(Boolean).length;
  const distinctSessions = new Set(tokens.filter(Boolean)).size;
  let businessDurationMs = 0;
  let setupDurationMs = performance.now() - startedAt;
  let isolationDurationMs = 0;
  let completedRounds = 0;
  if (authenticatedSessions === fixture.accounts.length && distinctSessions === authenticatedSessions) {
    await Promise.all(fixture.accounts.map((account, session) => perform(session, "setup", "identity", { procedure: "auth.me" },
      ({ data }) => record(data)?.id === account.id && record(data)?.role === "user")));
    setupDurationMs = performance.now() - startedAt;
    if (samples.every((sample) => sample.ok) && rateLimitObserved) {
      const businessStart = performance.now();
      for (let round = 1; round <= options.rounds; round++) {
        if (options.signal?.aborted) break;
        await Promise.all(fixture.accounts.map((_, session) => perform(session, "business", "search", { procedure: "resources.unifiedSearch",
          input: { keyword: fixture.query, page: 1, pageSize: 20 } }, ({ data }) => {
          const result = record(data); const items = result?.items;
          return result?.total === fixture.resourceCount && Array.isArray(items) && items.length === Math.min(20, fixture.resourceCount)
            && new Set(items.map((item) => record(item)?.id)).size === items.length
            && items.every((item) => record(item)?.sourceKind === "resource" && fixture.resourceIds.includes(Number(record(item)?.id)));
        }, round)));
        await Promise.all(fixture.accounts.map((_, session) => perform(session, "business", "filter", { procedure: "resources.unifiedSearch",
          input: { keyword: fixture.query, subject: fixture.subject, type: "paper", page: 1, pageSize: 20 } }, ({ data }) => {
          const result = record(data); const items = result?.items;
          return result?.total === fixture.filteredResourceCount && typeof result.total === "number" && result.total > 0
            && result.total < fixture.resourceCount && Array.isArray(items)
            && items.length === Math.min(20, result.total) && new Set(items.map((item) => record(item)?.id)).size === items.length
            && items.every((item) => record(item)?.subject === fixture.subject && record(item)?.resourceType === "paper"
              && record(item)?.sourceKind === "resource" && fixture.resourceIds.includes(Number(record(item)?.id)));
        }, round)));
        await Promise.all(fixture.accounts.map(async (account, session) => {
          const content = `${fixture.marker} session-${session} round-${round}`;
          const result = record(await perform(session, "business", "annotate", { procedure: "annotations.create", mutation: true,
            input: { resourceId: fixture.resourceId, content } }, ({ data }) => {
            const value = record(data);
            if (value?.ok !== true || !positiveId(value.id) || createdIds.has(value.id)) return false;
            createdIds.add(value.id);
            return true;
          }, round));
          // Failed writes remain expected; successful replies also reconcile their persisted IDs.
          expected.push({ userId: account.id, resourceId: fixture.resourceId, content,
            ...(positiveId(result?.id) ? { id: result.id } : {}) });
          if (positiveId(result?.id)) annotations[session]!.set(result.id, content);
        }));
        await Promise.all(fixture.accounts.map((_, session) => perform(session, "business", "read-own", { procedure: "annotations.listMine",
          input: { resourceId: fixture.resourceId } }, ({ data }) => {
          const items = record(data)?.items;
          return Array.isArray(items) && items.length === round && annotations[session]!.size === round && new Set(items.map((x) => record(x)?.id)).size === round
            && items.every((item) => positiveId(record(item)?.id) && record(item)?.resourceId === fixture.resourceId && annotations[session]!.has(Number(record(item)?.id))
              && annotations[session]!.get(Number(record(item)?.id)) === record(item)?.content);
        }, round)));
        await Promise.all(fixture.accounts.map((_, session) => perform(session, "business", "stats", { procedure: "stats.overview" }, ({ data }) => {
          const stats = record(data);
          return stats?.annotations === round && ["favorites", "browsed", "publications", "registrations", "reports", "journalReviews"]
            .every((key) => stats[key] === 0);
        }, round)));
        completedRounds += 1;
        if (round < options.rounds && options.pauseMs) {
          try { await delay(options.pauseMs, undefined, { signal: options.signal }); } catch { break; }
        }
      }
      businessDurationMs = performance.now() - businessStart;
      const isolationStart = performance.now();
      for (const mutation of ["update", "remove"] as const) {
        await Promise.all(fixture.accounts.map((_, session) => {
          const otherId = annotations[(session + 1) % fixture.accounts.length]!.keys().next().value;
          if (!otherId) { integrityFailures += 1; return; }
          return perform(session, "isolation", `cross-${mutation}`, { procedure: `annotations.${mutation}`, mutation: true,
            input: mutation === "update" ? { id: otherId, content: "Must never be persisted" } : { id: otherId } }, () => true, 0, true);
        }));
      }
      await Promise.all(fixture.accounts.map((account, session) => perform(session, "isolation", "final-identity", { procedure: "auth.me" },
        ({ data }) => record(data)?.id === account.id && record(data)?.role === "user")));
      await Promise.all(fixture.accounts.map((_, session) => perform(session, "isolation", "final-data", { procedure: "annotations.listAllMine",
        input: { page: 1, pageSize: 50 } }, ({ data }) => {
        const result = record(data); const items = result?.items;
        return result?.total === options.rounds && Array.isArray(items) && items.length === options.rounds
          && new Set(items.map((item) => record(item)?.id)).size === options.rounds
          && items.every((item) => positiveId(record(item)?.id) && record(item)?.resourceId === fixture.resourceId && annotations[session]!.has(Number(record(item)?.id))
            && annotations[session]!.get(Number(record(item)?.id)) === record(item)?.content);
      })));
      isolationDurationMs = performance.now() - isolationStart;
    }
  }
  const business = samples.filter((sample) => sample.phase === "business");
  const summary = summarizePerformance(business, businessDurationMs);
  // Use exact integer counts, not rounded displayed error rates, at the 95% boundary.
  const checks = [
    { name: "not-interrupted", passed: !options.signal?.aborted },
    { name: "at-least-80-distinct-sessions", passed: authenticatedSessions >= 80 && distinctSessions === fixture.accounts.length },
    { name: "all-sessions-authenticated", passed: authenticatedSessions === fixture.accounts.length },
    { name: "trusted-proxy-rate-limit-active", passed: rateLimitObserved },
    { name: "all-rounds-completed", passed: completedRounds === options.rounds },
    { name: "no-data-mismatch", passed: integrityFailures === 0 },
    { name: "setup-and-isolation", passed: samples.filter((sample) => sample.phase !== "business").every((sample) => sample.ok) },
    ...["search", "filter", "annotate", "read-own", "stats"].map((name) => {
      const rows = business.filter((sample) => sample.endpoint === name);
      return { name: `${name}-success-at-least-95-percent`, passed: rows.length === fixture.accounts.length * options.rounds
        && rows.filter((sample) => sample.ok).length * 100 >= rows.length * 95 };
    }),
    { name: "no-service-or-transport-errors", passed: samples.every((sample) => sample.status > 0 && sample.status < 500) }
  ];
  return {
    report: { authenticatedSessions, distinctSessions, peakInFlight, completedRounds, integrityFailures,
      durationMs: performance.now() - startedAt, businessDurationMs, setupDurationMs, isolationDurationMs, summary,
      setup: summarizePerformance(samples.filter((s) => s.phase === "setup"), setupDurationMs),
      isolation: summarizePerformance(samples.filter((s) => s.phase === "isolation"), isolationDurationMs),
      checks, passed: checks.every((check) => check.passed), samples },
    expectedAnnotations: expected
  };
}
