import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseClassroomArgs } from "../scripts/classroom-test.js";
import {
  createClassroomTransport,
  runClassroomScenario,
  type ClassroomFixture,
  type ClassroomScenarioOptions,
  type ClassroomTransport,
  type RpcReply,
  type RpcRequest
} from "../scripts/lib/classroom-scenario.js";

const options: ClassroomScenarioOptions = { rounds: 1, pauseMs: 0, timeoutMs: 1_000, network: "shared" };
const baseUrl = new URL("http://127.0.0.1:8790");
type Report = Awaited<ReturnType<typeof runClassroomScenario>>["report"];
type Annotation = { id: number; userId: number; resourceId: number; content: string };
type ReplyData = Record<string, unknown> & { items?: Record<string, unknown>[] };
type ReplyHook = (request: RpcRequest, reply: RpcReply) => RpcReply | Promise<RpcReply>;

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function stage(request: RpcRequest) {
  if (request.procedure === "resources.unifiedSearch") {
    return (request.input as Record<string, unknown>).subject ? "filter" : "search";
  }
  return ({
    "localAuth.login": "login", "auth.me": "identity", "annotations.create": "annotate",
    "annotations.listMine": "read-own", "stats.overview": "stats", "annotations.update": "cross-update",
    "annotations.remove": "cross-remove", "annotations.listAllMine": "final-data"
  } as Record<string, string>)[request.procedure] ?? request.procedure;
}

// This service authenticates by credentials/token and stores rows by owner. It has no
// knowledge of runner rounds, expected counters, or the runner's annotation map.
function fakeClassroom(sessions = 80, hook?: ReplyHook) {
  const marker = "pure-classroom-fixture";
  const accounts = Array.from({ length: sessions }, (_, i) => ({
    id: 10_001 + i, username: `fake-student-${i}`, password: `test-only-password-${i}`
  }));
  const resources = Array.from({ length: 100 }, (_, i) => ({
    id: 20_001 + i, title: `${marker} resource ${i}`, subject: i % 4 === 0 ? "mathematics" : "history",
    resourceType: i % 2 === 0 ? "paper" : "book", sourceKind: "resource"
  }));
  const fixture: ClassroomFixture = {
    marker, accounts, resourceId: resources[0]!.id, resourceIds: resources.map((row) => row.id),
    query: marker, subject: "mathematics", resourceCount: resources.length, filteredResourceCount: 25
  };
  // JWT-shaped tokens use a deterministic, test-only signature, never production signing material.
  const tokens = accounts.map((account) => {
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ sub: String(account.id), role: "user", testOnly: true })).toString("base64url");
    const signature = createHash("sha256").update(`fake-signature:${account.id}`).digest("base64url");
    return `${header}.${payload}.${signature}`;
  });
  const owners = new Map(tokens.map((token, i) => [token, accounts[i]!]));
  const rows = new Map<number, Annotation>();
  const requests: RpcRequest[] = [];
  const events: Array<{ kind: "start" | "finish"; request: RpcRequest }> = [];
  let nextId = 30_001;
  const ok = (data: unknown): RpcReply => ({ status: 200, data, durationMs: 7, rateLimitObserved: true });
  const denied = (status: number, errorCode: string): RpcReply => ({ status, errorCode, durationMs: 11, rateLimitObserved: true });
  const handle = (request: RpcRequest): RpcReply => {
    const input = (request.input ?? {}) as Record<string, unknown>;
    if (request.procedure === "localAuth.login") {
      const i = accounts.findIndex((account) => account.username === input.username && account.password === input.password);
      return i < 0 ? denied(401, "UNAUTHORIZED") : ok({ token: tokens[i], user: { id: accounts[i]!.id, role: "user" } });
    }
    const owner = owners.get(request.token ?? "");
    if (!owner) return denied(401, "UNAUTHORIZED");
    const ownRows = () => [...rows.values()].filter((row) => row.userId === owner.id);
    switch (request.procedure) {
      case "auth.me": return ok({ id: owner.id, role: "user" });
      case "resources.unifiedSearch": {
        const matches = resources.filter((row) => row.title.includes(String(input.keyword))
          && (!input.subject || row.subject === input.subject) && (!input.type || row.resourceType === input.type));
        const pageSize = Number(input.pageSize);
        const offset = (Number(input.page) - 1) * pageSize;
        return ok({ total: matches.length, items: matches.slice(offset, offset + pageSize).map((row) => ({ ...row })) });
      }
      case "annotations.create": {
        if (!resources.some((row) => row.id === input.resourceId) || typeof input.content !== "string") return denied(400, "BAD_REQUEST");
        const id = nextId++;
        rows.set(id, { id, userId: owner.id, resourceId: Number(input.resourceId), content: input.content });
        return ok({ ok: true, id });
      }
      case "annotations.listMine": return ok({ items: ownRows().filter((row) => row.resourceId === input.resourceId).map((row) => ({ ...row })) });
      case "annotations.listAllMine": {
        const items = ownRows();
        const offset = (Number(input.page) - 1) * Number(input.pageSize);
        return ok({ total: items.length, items: items.slice(offset, offset + Number(input.pageSize)).map((row) => ({ ...row })) });
      }
      case "stats.overview": return ok({ annotations: ownRows().length, favorites: 0, browsed: 0,
        publications: 0, registrations: 0, reports: 0, journalReviews: 0 });
      case "annotations.update":
      case "annotations.remove": {
        const row = rows.get(Number(input.id));
        if (!row || row.userId !== owner.id) return denied(404, "NOT_FOUND");
        if (request.procedure === "annotations.remove") rows.delete(row.id);
        else row.content = String(input.content);
        return ok({ ok: true, id: row.id });
      }
      default: throw new Error(`Unexpected fake procedure: ${request.procedure}`);
    }
  };
  const execute: ClassroomTransport = async (request) => {
    requests.push(request);
    events.push({ kind: "start", request });
    try {
      await Promise.resolve();
      const reply = handle(request);
      return hook ? await hook(request, reply) : reply;
    } finally { events.push({ kind: "finish", request }); }
  };
  return { fixture, tokens, rows, requests, events, execute };
}

function gate(report: Report, name: string) {
  const check = report.checks.find((check) => check.name === name);
  assert.ok(check, `Missing acceptance gate: ${name}`);
  return check.passed;
}

function assertRedacted(value: unknown, secrets: string[]) {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, "Report leaked test-only private data");
}

test("80 distinct logins and identities form barriers before all five business stages and final isolation", { timeout: 5_000 }, async () => {
  const login = { arrived: deferred(), done: deferred() };
  const identity = { arrived: deferred(), done: deferred() };
  const search = { arrived: deferred(), done: deferred() };
  const held = new Set<string>();
  const fake = fakeClassroom(80, async (request, reply) => {
    const name = stage(request);
    const barrier = ({ login, identity, search } as Record<string, typeof login>)[name];
    if (request.session === 79 && barrier && !held.has(name)) {
      held.add(name);
      barrier.arrived.release();
      await barrier.done.promise;
    }
    return reply;
  });
  const running = runClassroomScenario(fake.fixture, { ...options, rounds: 2 }, fake.execute);
  try {
    await login.arrived.promise;
    await nextTurn();
    assert.equal(fake.requests.length, 80);
    assert.ok(fake.requests.every((request) => stage(request) === "login"));
    login.done.release();
    await identity.arrived.promise;
    await nextTurn();
    assert.equal(fake.requests.length, 160);
    assert.ok(fake.requests.every((request) => ["login", "identity"].includes(stage(request))));
    identity.done.release();
    await search.arrived.promise;
    await nextTurn();
    assert.equal(fake.requests.length, 240);
    assert.equal(new Set(fake.requests.filter((request) => stage(request) === "search").map((request) => request.token)).size, 80);
    search.done.release();
  } finally {
    login.done.release(); identity.done.release(); search.done.release();
    await running;
  }
  const { report, expectedAnnotations } = await running;
  assert.equal(report.passed, true);
  assert.equal(report.authenticatedSessions, 80);
  assert.equal(report.distinctSessions, 80);
  assert.equal(report.completedRounds, 2);
  assert.equal(report.peakInFlight, 80);
  assert.equal(report.integrityFailures, 0);
  assert.equal(report.setup.totalRequests, 160);
  assert.equal(report.isolation.totalRequests, 320);
  assert.equal(report.isolation.successfulRequests, 320);
  assert.deepEqual(report.isolation.statusCodes, { "200": 160, "404": 160 });
  assert.equal(report.summary.totalRequests, 800);
  assert.equal(report.summary.successfulRequests, 800);
  assert.equal(report.samples.length, 1_280);
  assert.deepEqual(report.summary.latencyMs, { min: 7, average: 7, p50: 7, p95: 7, p99: 7, max: 7 });
  for (const endpoint of ["search", "filter", "annotate", "read-own", "stats"]) {
    assert.equal(report.summary.endpoints[endpoint]!.requests, 160);
    assert.equal(report.summary.endpoints[endpoint]!.successfulRequests, 160);
    for (const round of [1, 2]) {
      const samples = report.samples.filter((sample) => sample.endpoint === endpoint && sample.round === round);
      assert.equal(samples.length, 80);
      assert.equal(new Set(samples.map((sample) => sample.session)).size, 80);
    }
  }
  const stages = ["login", "identity", "search", "filter", "annotate", "read-own", "stats",
    "search", "filter", "annotate", "read-own", "stats", "cross-update", "cross-remove", "identity", "final-data"];
  assert.deepEqual(fake.requests.map(stage), stages.flatMap((name) => Array<string>(80).fill(name)));
  let outstanding = 0; let previousStage = "login"; let peakLogins = 0;
  for (const event of fake.events) {
    if (event.kind === "start") {
      const name = stage(event.request);
      if (name !== previousStage) assert.equal(outstanding, 0, `${name} started before ${previousStage} finished`);
      previousStage = name;
      outstanding += 1;
      if (name === "login") peakLogins = Math.max(peakLogins, outstanding);
    } else outstanding -= 1;
  }
  assert.equal(outstanding, 0);
  assert.equal(peakLogins, 8);
  for (const request of fake.requests) {
    assert.equal(request.token, stage(request) === "login" ? undefined : fake.tokens[request.session]);
    if (stage(request).startsWith("cross-")) {
      const row = fake.rows.get(Number((request.input as { id: number }).id));
      assert.ok(row);
      assert.notEqual(row.userId, fake.fixture.accounts[request.session]!.id);
    }
  }
  const persisted = [...fake.rows.values()];
  assert.equal(expectedAnnotations.length, 160);
  assert.deepEqual([...expectedAnnotations].sort((a, b) => a.id! - b.id!), persisted);
  assertRedacted(report, [...fake.tokens, ...fake.fixture.accounts.flatMap((account) => [account.username, account.password]),
    fake.fixture.marker, ...persisted.map((row) => row.content)]);
});

test("successful runs with 2 or 79 sessions cannot pass the 80-session requirement", async (t) => {
  for (const sessions of [2, 79]) await t.test(String(sessions), async () => {
    const fake = fakeClassroom(sessions);
    const { report } = await runClassroomScenario(fake.fixture, options, fake.execute);
    assert.equal(report.passed, false);
    assert.equal(report.authenticatedSessions, sessions);
    assert.equal(report.distinctSessions, sessions);
    assert.equal(report.summary.successfulRequests, sessions * 5);
    assert.equal(report.isolation.successfulRequests, sessions * 4);
    assert.deepEqual(report.checks.filter((check) => !check.passed).map((check) => check.name), ["at-least-80-distinct-sessions"]);
  });
});

test("one duplicate token prevents business even when 80 login responses succeeded", async () => {
  const fake = fakeClassroom(80, (request, reply) => request.procedure === "localAuth.login" && request.session === 79
    ? { ...reply, data: { ...(reply.data as ReplyData), token: fake.tokens[0] } } : reply);
  const { report, expectedAnnotations } = await runClassroomScenario(fake.fixture, options, fake.execute);
  assert.equal(report.authenticatedSessions, 80);
  assert.equal(report.distinctSessions, 79);
  assert.equal(report.passed, false);
  assert.equal(gate(report, "at-least-80-distinct-sessions"), false);
  assert.equal(report.summary.totalRequests, 0);
  assert.equal(fake.requests.length, 80);
  assert.deepEqual(expectedAnnotations, []);
});

test("a login 429 closes the barrier without identities, business, or writes", async () => {
  const fake = fakeClassroom(80, (request, reply) => request.procedure === "localAuth.login" && request.session === 79
    ? { ...reply, status: 429, errorCode: "TOO_MANY_REQUESTS" } : reply);
  const { report, expectedAnnotations } = await runClassroomScenario(fake.fixture, options, fake.execute);
  assert.equal(report.passed, false);
  assert.equal(report.authenticatedSessions, 79);
  assert.equal(report.distinctSessions, 79);
  assert.equal(report.completedRounds, 0);
  assert.deepEqual(report.setup.statusCodes, { "200": 79, "429": 1 });
  assert.deepEqual(report.setup.errors, { TOO_MANY_REQUESTS: 1 });
  assert.equal(report.summary.totalRequests, 0);
  assert.equal(report.isolation.totalRequests, 0);
  assert.ok(fake.requests.every((request) => request.procedure === "localAuth.login"));
  assert.equal(fake.rows.size, 0);
  assert.deepEqual(expectedAnnotations, []);
});

test("HTTP 200 with the wrong login user or wrong authenticated identity never opens business", async (t) => {
  for (const procedure of ["localAuth.login", "auth.me"]) await t.test(procedure, async () => {
    const fake = fakeClassroom(80, (request, reply) => request.procedure === procedure && request.session === 0
      ? { ...reply, data: procedure === "localAuth.login"
        ? { token: fake.tokens[0], user: { id: fake.fixture.accounts[1]!.id, role: "user" } }
        : { id: fake.fixture.accounts[0]!.id, role: "admin" } } : reply);
    const { report } = await runClassroomScenario(fake.fixture, options, fake.execute);
    assert.equal(report.passed, false);
    assert.equal(report.integrityFailures, 1);
    assert.equal(report.summary.totalRequests, 0);
    assert.equal(gate(report, "no-data-mismatch"), false);
    assert.equal(fake.rows.size, 0);
  });
});

test("HTTP 200 data corruption fails integrity even above the business success threshold", async (t) => {
  const cases: Array<{ name: string; endpoint: string; patch: (data: ReplyData, fake: ReturnType<typeof fakeClassroom>) => ReplyData }> = [
    { name: "incorrect search total", endpoint: "search", patch: (data) => ({ ...data, total: 99 }) },
    { name: "duplicate search ids", endpoint: "search", patch: (data) => ({ ...data, items: data.items!.map(() => data.items![0]!) }) },
    { name: "search returns a resource outside the fixture", endpoint: "search", patch: (data) => ({ ...data,
      items: data.items!.map((row, i) => i === 0 ? { ...row, id: 999_999 } : row) }) },
    { name: "wrong filtered subject", endpoint: "filter", patch: (data) => ({ ...data, items: data.items!.map((row) => ({ ...row, subject: "other" })) }) },
    { name: "wrong filtered total despite a complete correct page", endpoint: "filter", patch: (data) => ({ ...data, total: 21 }) },
    { name: "duplicate filtered ids", endpoint: "filter", patch: (data) => ({ ...data, items: data.items!.map(() => data.items![0]!) }) },
    { name: "truncated filtered page", endpoint: "filter", patch: (data) => ({ ...data, items: data.items!.slice(0, 1) }) },
    { name: "invalid create id", endpoint: "annotate", patch: () => ({ ok: true, id: 0 }) },
    { name: "own annotation omits content", endpoint: "read-own", patch: (data) => ({ ...data, items: data.items!.map(({ content: _content, ...row }) => row) }) },
    { name: "own annotation has foreign id and omitted content", endpoint: "read-own", patch: (data, fake) => ({ ...data,
      items: [{ id: [...fake.rows.values()].find((row) => row.userId === fake.fixture.accounts[1]!.id)!.id, resourceId: data.items![0]!.resourceId }] }) },
    { name: "wrong stats", endpoint: "stats", patch: (data) => ({ ...data, annotations: 999 }) },
    { name: "final annotation has foreign id and omitted content", endpoint: "final-data", patch: (data, fake) => ({ ...data,
      items: [{ id: [...fake.rows.values()].find((row) => row.userId === fake.fixture.accounts[1]!.id)!.id, resourceId: data.items![0]!.resourceId }] }) },
    { name: "final annotation content changed", endpoint: "final-data", patch: (data) => ({ ...data, items: data.items!.map((row) => ({ ...row, content: "foreign content" })) }) }
  ];
  for (const fault of cases) await t.test(fault.name, async () => {
    const fake = fakeClassroom(80, (request, reply) => stage(request) === fault.endpoint && request.session === 0
      ? { ...reply, data: fault.patch(reply.data as ReplyData, fake) } : reply);
    const { report } = await runClassroomScenario(fake.fixture, options, fake.execute);
    assert.equal(report.passed, false);
    assert.equal(gate(report, "no-data-mismatch"), false);
    assert.ok(report.integrityFailures >= 1);
    const sample = report.samples.find((sample) => sample.endpoint === fault.endpoint && sample.session === 0);
    assert.equal(sample?.status, 200);
    assert.equal(sample?.ok, false);
    assert.equal(sample?.error, "DATA_MISMATCH");
    if (fault.endpoint !== "final-data") assert.equal(gate(report, `${fault.endpoint}-success-at-least-95-percent`), true);
  });
});

test("numeric and string aliases cannot duplicate one annotation and hide the second round", async (t) => {
  for (const endpoint of ["read-own", "final-data"]) await t.test(endpoint, async () => {
    let corruptedReplies = 0;
    const fake = fakeClassroom(80, (request, reply) => {
      const data = reply.data as ReplyData | undefined;
      if (stage(request) !== endpoint || request.session !== 0 || data?.items?.length !== 2) return reply;
      corruptedReplies += 1;
      const first = data.items[0]!;
      return { ...reply, data: { ...data, items: [first, { ...first, id: String(first.id) }] } };
    });
    const { report, expectedAnnotations } = await runClassroomScenario(fake.fixture, { ...options, rounds: 2 }, fake.execute);
    assert.equal(corruptedReplies, 1);
    assert.equal(fake.rows.size, 160);
    assert.equal(expectedAnnotations.length, 160);
    assert.equal(report.passed, false);
    assert.equal(report.integrityFailures, 1);
    assert.equal(gate(report, "no-data-mismatch"), false);
    const failed = report.samples.filter((sample) => !sample.ok);
    assert.equal(failed.length, 1);
    assert.equal(failed[0]!.endpoint, endpoint);
    assert.equal(failed[0]!.session, 0);
    assert.equal(failed[0]!.status, 200);
    assert.equal(failed[0]!.error, "DATA_MISMATCH");
    assert.equal(report.summary.successfulRequests, endpoint === "read-own" ? 799 : 800);
  });
});

test("fabricated annotation IDs shared by users cannot turn nonexistent-target 404s into an isolation pass", async () => {
  const creates = new Map<number, number>();
  const fake = fakeClassroom(80, (request, reply) => {
    if (request.procedure === "annotations.create") {
      const round = (creates.get(request.session) ?? 0) + 1;
      creates.set(request.session, round);
      return { ...reply, data: { ok: true, id: round } };
    }
    if (["annotations.listMine", "annotations.listAllMine"].includes(request.procedure)) {
      const data = reply.data as ReplyData;
      return { ...reply, data: { ...data, items: data.items!.map((row, i) => ({ ...row, id: i + 1 })) } };
    }
    return reply;
  });
  const { report, expectedAnnotations } = await runClassroomScenario(fake.fixture, { ...options, rounds: 2 }, fake.execute);
  assert.equal(fake.rows.size, 160, "The underlying writes succeed with globally unique persisted IDs");
  assert.equal(fake.rows.has(1) || fake.rows.has(2), false);
  const probes = fake.requests.filter((request) => stage(request).startsWith("cross-"));
  assert.ok(probes.length > 0);
  assert.ok(probes.every((request) => !fake.rows.has((request.input as { id: number }).id)));
  assert.equal(report.passed, false);
  assert.equal(gate(report, "no-data-mismatch"), false);
  assert.equal(gate(report, "annotate-success-at-least-95-percent"), false);
  const rejectedCreates = report.samples.filter((sample) => sample.endpoint === "annotate" && !sample.ok);
  assert.equal(rejectedCreates.length, 158);
  assert.ok(rejectedCreates.every((sample) => sample.status === 200 && sample.error === "DATA_MISMATCH"));
  assert.equal(expectedAnnotations.length, 160, "Rejected replies must not erase attempted writes from reconciliation");
  assert.equal(expectedAnnotations.filter((row) => row.id !== undefined).length, 2);
  assert.deepEqual(expectedAnnotations.map(({ id: _id, ...row }) => row).sort((a, b) => a.content.localeCompare(b.content)),
    [...fake.rows.values()].map(({ id: _id, ...row }) => row).sort((a, b) => a.content.localeCompare(b.content)));
});

test("accepted cross-user mutations fail integrity, and actual damage fails final reconciliation", async (t) => {
  for (const fault of ["accept-only", "update", "remove"] as const) await t.test(fault, async () => {
    const procedure = fault === "remove" ? "annotations.remove" : "annotations.update";
    const fake = fakeClassroom(80, (request, reply) => {
      if (request.procedure !== procedure || request.session !== 0) return reply;
      const input = request.input as { id: number; content?: string };
      if (fault === "update") fake.rows.get(input.id)!.content = input.content!;
      if (fault === "remove") fake.rows.delete(input.id);
      return { ...reply, status: 200, errorCode: undefined, data: { ok: true, id: input.id } };
    });
    const { report } = await runClassroomScenario(fake.fixture, options, fake.execute);
    assert.equal(report.passed, false);
    assert.equal(report.summary.successfulRequests, 400);
    assert.equal(report.summary.failedRequests, 0);
    assert.equal(gate(report, "no-data-mismatch"), false);
    assert.equal(gate(report, "setup-and-isolation"), false);
    assert.equal(report.integrityFailures, fault === "accept-only" ? 1 : 2);
    const final = report.samples.filter((sample) => sample.endpoint === "final-data");
    assert.equal(final.length, 80);
    assert.equal(final.filter((sample) => !sample.ok).length, fault === "accept-only" ? 0 : 1);
  });
});

test("final identity checks detect session substitution after successful business", async () => {
  let identities = 0;
  const fake = fakeClassroom(80, (request, reply) => {
    if (request.procedure === "auth.me" && request.session === 0 && ++identities === 2) {
      return { ...reply, data: { id: fake.fixture.accounts[1]!.id, role: "user" } };
    }
    return reply;
  });
  const { report } = await runClassroomScenario(fake.fixture, options, fake.execute);
  assert.equal(report.passed, false);
  assert.equal(report.summary.successfulRequests, 400);
  assert.equal(report.integrityFailures, 1);
  assert.equal(gate(report, "setup-and-isolation"), false);
  assert.equal(report.samples.find((sample) => sample.endpoint === "final-identity" && sample.session === 0)?.error, "DATA_MISMATCH");
});

test("a persisted write with a lost response remains in the expected dataset", async () => {
  const fake = fakeClassroom(80, (request, reply) => {
    if (request.procedure === "annotations.create" && request.session === 0) throw new Error("private upstream body");
    return reply;
  });
  const { report, expectedAnnotations } = await runClassroomScenario(fake.fixture, options, fake.execute);
  assert.equal(fake.rows.size, 80);
  assert.equal(expectedAnnotations.length, 80);
  assert.deepEqual([...expectedAnnotations].sort((a, b) => a.userId - b.userId), [...fake.rows.values()].map(({ id, ...row }) =>
    row.userId === fake.fixture.accounts[0]!.id ? row : { id, ...row }));
  assert.equal(expectedAnnotations.filter((row) => row.id === undefined).length, 1);
  assert.equal(report.passed, false);
  assert.equal(gate(report, "no-service-or-transport-errors"), false);
  assert.equal(report.summary.errors.NETWORK_ERROR, 1);
  assertRedacted(report, ["private upstream body"]);
});

test("the per-stage 95 percent gate uses failed request counts rather than the aggregate", async (t) => {
  for (const failures of [4, 5]) await t.test(`${failures} of 80 searches rate limited`, async () => {
    const fake = fakeClassroom(80, (request, reply) => stage(request) === "search" && request.session < failures
      ? { ...reply, status: 429, errorCode: "TOO_MANY_REQUESTS" } : reply);
    const { report } = await runClassroomScenario(fake.fixture, options, fake.execute);
    assert.equal(report.summary.failedRequests, failures);
    assert.equal(report.summary.endpoints.search!.successfulRequests, 80 - failures);
    assert.equal(report.integrityFailures, 0);
    assert.equal(gate(report, "search-success-at-least-95-percent"), failures === 4);
    assert.equal(report.passed, failures === 4);
  });
});

test("missing trusted limiter evidence fails at setup or after business starts", async (t) => {
  for (const endpoint of ["login", "stats", "final-data"]) await t.test(endpoint, async () => {
    const fake = fakeClassroom(80, (request, reply) => request.session === 0 && stage(request) === endpoint
      ? { ...reply, rateLimitObserved: false } : reply);
    const { report } = await runClassroomScenario(fake.fixture, options, fake.execute);
    assert.equal(report.passed, false);
    assert.equal(gate(report, "trusted-proxy-rate-limit-active"), false);
    assert.equal(report.integrityFailures, 0);
    assert.equal(report.summary.totalRequests, endpoint === "login" ? 0 : 400);
  });
});

test("real transport serializes the full scenario through fake fetch with isolated tokens and client addresses", async (t) => {
  for (const network of ["shared", "distinct"] as const) await t.test(network, async (t) => {
    const fake = fakeClassroom();
    const wire: Array<{ url: URL; init: RequestInit }> = [];
    const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit) => {
      const url = new URL(String(input));
      wire.push({ url, init });
      const headers = new Headers(init.headers);
      const token = headers.get("x-local-auth-token") ?? undefined;
      const body = init.method === "POST" ? JSON.parse(String(init.body)) : JSON.parse(url.searchParams.get("input") ?? "null");
      const session = token ? fake.tokens.indexOf(token) : fake.fixture.accounts.findIndex((account) => account.username === body.username);
      const reply = await fake.execute({ procedure: url.pathname.slice("/trpc/".length), mutation: init.method === "POST", input: body, token, session });
      return Response.json(reply.errorCode ? { error: { data: { code: reply.errorCode } } } : { result: { data: reply.data } },
        { status: reply.status, headers: { "x-ratelimit-remaining": "0" } });
    });
    const { report } = await runClassroomScenario(fake.fixture, { ...options, network }, createClassroomTransport(baseUrl, { ...options, network }));
    assert.equal(report.passed, true);
    assert.equal(fetchMock.mock.callCount(), 880);
    const addresses = new Set<string>();
    for (const { url, init } of wire) {
      assert.equal(url.origin, baseUrl.origin);
      assert.equal(init.redirect, "error");
      assert.ok(init.signal instanceof AbortSignal);
      const headers = new Headers(init.headers);
      addresses.add(headers.get("x-subject-agent-client-ip")!);
      assert.equal(headers.get("content-type"), "application/json");
      assert.equal(headers.get("accept"), "application/json");
      if (init.method === "POST") assert.equal(url.search, "");
      else assert.equal(init.body, undefined);
      assertRedacted(url.href, [...fake.tokens, ...fake.fixture.accounts.map((account) => account.password)]);
    }
    assert.deepEqual(addresses, network === "shared" ? new Set(["198.51.100.42"])
      : new Set(Array.from({ length: 80 }, (_, i) => `192.0.2.${i + 1}`)));
  });
});

test("real transport rejects absent or malformed limiter headers even for successful logins", async (t) => {
  for (const header of [undefined, "", "NaN", "-1", "1.5"]) await t.test(`remaining=${String(header)}`, async (t) => {
    const fake = fakeClassroom();
    t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init: RequestInit) => {
      const token = new Headers(init.headers).get("x-local-auth-token") ?? undefined;
      const input = init.body === undefined ? undefined : JSON.parse(String(init.body));
      const session = token ? fake.tokens.indexOf(token) : fake.fixture.accounts.findIndex((account) => account.username === input.username);
      const reply = await fake.execute({ procedure: new URL(String(url)).pathname.slice("/trpc/".length),
        mutation: init.method === "POST", input, token, session });
      return Response.json({ result: { data: reply.data } }, { headers: header === undefined ? {} : { "x-ratelimit-remaining": header } });
    });
    const { report } = await runClassroomScenario(fake.fixture, options, createClassroomTransport(baseUrl, options));
    assert.equal(report.authenticatedSessions, 80);
    assert.equal(report.passed, false);
    assert.equal(gate(report, "trusted-proxy-rate-limit-active"), false);
    assert.equal(report.summary.totalRequests, 0);
    assert.equal(report.setup.successfulRequests, 160);
    assert.equal(report.setup.failedRequests, 0);
    assert.equal(report.integrityFailures, 0);
  });
});

test("malicious upstream errors and bodies never escape through transport or runner reports", async (t) => {
  const secret = "PRIVATE_BODY fake-password secret-token mysql://fake:fake@db.invalid/private";
  const cases: Array<{ name: string; response: () => Response; code: string; status: number }> = [
    { name: "malicious error code", response: () => Response.json({ error: { message: secret, stack: secret, data: { code: secret } } }, { status: 502 }), code: "HTTP_ERROR", status: 502 },
    { name: "HTTP 200 error envelope", response: () => Response.json({ error: { message: secret, data: { code: "FORBIDDEN", sql: secret } } }), code: "FORBIDDEN", status: 200 },
    { name: "raw non-JSON body", response: () => new Response(`<html>${secret}</html>`), code: "INVALID_RESPONSE", status: 200 },
    { name: "rate limit body", response: () => new Response(secret, { status: 429 }), code: "TOO_MANY_REQUESTS", status: 429 },
    { name: "thrown upstream error", response: () => { throw new Error(secret); }, code: "NETWORK_ERROR", status: 0 },
    { name: "timeout message", response: () => { throw new DOMException(secret, "TimeoutError"); }, code: "TIMEOUT", status: 0 }
  ];
  for (const fault of cases) await t.test(fault.name, async (t) => {
    const fake = fakeClassroom();
    t.mock.method(globalThis, "fetch", async () => fault.response());
    const transport = createClassroomTransport(baseUrl, options);
    const reply = await transport({ procedure: "auth.me", token: fake.tokens[0], session: 0 });
    assert.equal(reply.status, fault.status);
    assert.equal(reply.errorCode, fault.code);
    assertRedacted(reply, [secret, "PRIVATE_BODY", "mysql://"]);
    const { report } = await runClassroomScenario(fake.fixture, options, transport);
    assert.equal(report.passed, false);
    assert.equal(report.authenticatedSessions, 0);
    assert.equal(report.setup.failedRequests, 80);
    assert.equal(report.setup.errors[fault.code], 80);
    assert.equal(report.summary.totalRequests, 0);
    assertRedacted(report, [secret, "PRIVATE_BODY", "mysql://", ...fake.tokens]);
  });
  await t.test("untrusted injected transport error code", async () => {
    const fake = fakeClassroom(80, (request, reply) => stage(request) === "search" && request.session === 0
      ? { ...reply, status: 502, errorCode: secret, data: { body: secret } } : reply);
    const { report } = await runClassroomScenario(fake.fixture, options, fake.execute);
    assert.equal(report.passed, false);
    assert.equal(report.summary.errors.HTTP_ERROR, 1);
    assertRedacted(report, [secret, "PRIVATE_BODY", "mysql://"]);
  });
});

const requiredArgs = ["--output", "tests/reports/classroom-pure.json", "--api-pid", "12345"];

test("classroom CLI has bounded defaults and resolves evidence output from the repository root", () => {
  const parsed = parseClassroomArgs(requiredArgs);
  assert.equal(parsed.baseUrl.href, "http://127.0.0.1:8790/");
  assert.equal(parsed.sessions, 80);
  assert.equal(parsed.rounds, 3);
  assert.equal(parsed.resourceCount, 5_000);
  assert.equal(parsed.apiPid, 12345);
  assert.equal(parsed.network, "shared");
  assert.equal(parsed.serverProfile, "defaults");
  assert.equal(parsed.output, resolve(fileURLToPath(new URL("../../", import.meta.url)), "tests/reports/classroom-pure.json"));
  const overrides = parseClassroomArgs([...requiredArgs, "--network", "distinct", "--server-profile", "classroom-nat"]);
  assert.equal(overrides.network, "distinct");
  assert.equal(overrides.serverProfile, "classroom-nat");
});

test("CLI and transport accept only the isolated 127.0.0.1:8790 origin", () => {
  for (const target of ["http://127.0.0.1:8790", "http://127.0.0.1:8790/"]) {
    assert.equal(parseClassroomArgs([...requiredArgs, "--base-url", target]).baseUrl.origin, baseUrl.origin);
    assert.equal(typeof createClassroomTransport(new URL(target), options), "function");
  }
  for (const target of ["https://127.0.0.1:8790", "http://localhost:8790", "http://[::1]:8790",
    "http://127.0.0.1:8787", "http://127.0.0.1", "http://example.invalid:8790", "http://0.0.0.0:8790",
    "http://127.0.0.1:8790/trpc", "http://127.0.0.1:8790/?x=1", "http://127.0.0.1:8790/#fragment",
    "http://fake:fake-password@127.0.0.1:8790", "http://127.0.0.1:8790@evil.invalid"]) {
    assert.throws(() => parseClassroomArgs([...requiredArgs, "--base-url", target]), /isolated/);
    assert.throws(() => createClassroomTransport(new URL(target), options), /isolated/);
  }
});

test("CLI enforces resource, session, round, pause, timeout and API PID bounds", () => {
  const bounds = [
    ["--sessions", "sessions", 2, 100], ["--rounds", "rounds", 1, 20], ["--resources", "resourceCount", 100, 10_000],
    ["--pause-ms", "pauseMs", 0, 5_000], ["--timeout-ms", "timeoutMs", 100, 120_000], ["--api-pid", "apiPid", 1, 2_147_483_647]
  ] as const;
  for (const [flag, property, min, max] of bounds) {
    const args = flag === "--api-pid" ? requiredArgs.slice(0, 2) : requiredArgs;
    for (const value of [min, max]) assert.equal(parseClassroomArgs([...args, flag, String(value)])[property], value);
    for (const value of [String(min - 1), String(max + 1), "1.5", "NaN", "Infinity", "9007199254740992", "80students"]) {
      assert.throws(() => parseClassroomArgs([...args, flag, value]), new RegExp(`Invalid ${flag}`));
    }
  }
});

test("CLI requires output and API PID and rejects unexpected, duplicate, dangling or invalid profile arguments", () => {
  assert.throws(() => parseClassroomArgs([]), /--output/);
  assert.throws(() => parseClassroomArgs(["--api-pid", "12345"]), /--output/);
  assert.throws(() => parseClassroomArgs(["--output", "report.json"]), /--api-pid/);
  assert.throws(() => parseClassroomArgs(["--output", "", "--api-pid", "12345"]), /--output/);
  for (const args of [["--unexpected", "value"], ["positional"], ["--sessions"], ["--sessions", "--rounds", "2"],
    ["--output", "another.json"], ["--sessions", "80", "--sessions", "79"], ["--network", "public"], ["--server-profile", "production"]]) {
    assert.throws(() => parseClassroomArgs([...requiredArgs, ...args]), /Invalid/);
  }
});

test("invalid CLI input exits before execution and prints only a fixed redacted error", () => {
  const secret = "PRIVATE_CLI_INPUT_fake-password";
  const script = fileURLToPath(new URL("../scripts/classroom-test.ts", import.meta.url));
  const child = spawnSync(process.execPath, ["--import", "tsx", script, ...requiredArgs, "--base-url", secret], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8", timeout: 5_000
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.equal(child.stderr, "CLASSROOM_SETUP_OR_REPORT_FAILED: check isolated database, CLI options and output path\n");
  assertRedacted(child.stderr, [secret]);
});

test("runner rejects unbounded or duplicate-session input before any transport request", async () => {
  const fake = fakeClassroom();
  const variants = [
    { fixture: fakeClassroom(1).fixture, options }, { fixture: fakeClassroom(101).fixture, options },
    { fixture: { ...fake.fixture, accounts: [fake.fixture.accounts[0]!, fake.fixture.accounts[0]!] }, options },
    ...[0, 21, 1.5].map((rounds) => ({ fixture: fake.fixture, options: { ...options, rounds } })),
    ...[-1, 5_001, 0.5].map((pauseMs) => ({ fixture: fake.fixture, options: { ...options, pauseMs } }))
  ];
  for (const variant of variants) await assert.rejects(runClassroomScenario(variant.fixture, variant.options, fake.execute), /bounded classroom/);
  assert.equal(fake.requests.length, 0);
});
