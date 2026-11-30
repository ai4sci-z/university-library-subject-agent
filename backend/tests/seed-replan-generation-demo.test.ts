import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  assertReplanDemoTarget, DEMO_DESCRIPTION, DEMO_ROLES, demoFixtureResponse, demoFrozenInput,
  demoIdentity, demoModelDependencies, demoPlan, demoSections, type DemoReferences
} from "../scripts/seed-replan-generation-demo.js";
import { manuscriptContentHash } from "../src/lib/manuscript-sections.js";
import { compileReworkProposal, freezeReplanInput, hashReplanInput } from "../src/lib/research-replan-generation-contract.js";
import { prepareReplanGenerationCall } from "../src/lib/research-replan-generation-model.js";
import { ResearchNodeModelError } from "../src/lib/research-node-model.js";

const baseUrl = "http://127.0.0.1:49152/replan-demo-11111111-1111-4111-8111-111111111111/v1";
const fakeToken = "fake-token-local-demo";
const stamp = "2026-09-19T00:00:00.000Z";
const ref: DemoReferences = { userId: 11, role: "user", projectId: 12, manuscriptId: 13, revisionId: 14,
  planId: 15, planVersionId: 16, runId: 17, analyzeId: 18, draftId: 19 };
const noNetwork: typeof fetch = async () => { throw new Error("Pure tests must not open a socket"); };
const frozen = () => demoFrozenInput(ref, demoModelDependencies(baseUrl, fakeToken, noNetwork), stamp);
const remaining = { tokens: 180_000, costMicros: 0, wallTimeMs: 90_000 };

test("demo import neither reads service environment nor starts a database, listener or network request", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import net from "node:net";
    import { mock } from "node:test";
    const connect = mock.method(net.Socket.prototype, "connect", () => { throw new Error("FORBIDDEN_CONNECT"); });
    const listen = mock.method(net.Server.prototype, "listen", () => { throw new Error("FORBIDDEN_LISTEN"); });
    const request = mock.method(globalThis, "fetch", () => { throw new Error("FORBIDDEN_FETCH"); });
    const envBefore = JSON.stringify(process.env);
    await import(${JSON.stringify(new URL("../scripts/seed-replan-generation-demo.ts", import.meta.url).href)});
    assert.equal(JSON.stringify(process.env), envBefore, "Import must not load .env");
    assert.equal(connect.mock.callCount(), 0);
    assert.equal(listen.mock.callCount(), 0);
    assert.equal(request.mock.callCount(), 0);
    mock.restoreAll();
  `], { encoding: "utf8", timeout: 15_000, env: { PATH: process.env.PATH,
    NODE_ENV: "test", DATABASE_URL: "mysql://invalid:fake-password@127.0.0.1:1/forbidden",
    OPENAI_API_KEY: "fake-token-unused-vendor", OPENAI_BASE_URL: "https://unused.example.invalid/v1" } });
  assert.equal(result.status, 0, result.stderr || String(result.error ?? "Import check failed"));
});

test("demo target admits only exact daily or explicit isolated-test database with deterministic configuration", () => {
  const daily = "mysql://u:p@127.0.0.1:3306/subject_agent";
  const isolated = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
  for (const mode of [undefined, "", "deterministic"]) {
    assert.deepEqual(assertReplanDemoTarget(daily, "development", mode), { isolated: false });
    assert.deepEqual(assertReplanDemoTarget(isolated, "test", mode), { isolated: true });
  }
  for (const url of ["not-a-url", daily.replace("127.0.0.1", "localhost"), daily.replace("127.0.0.1", "203.0.113.4"),
    daily.replace("mysql:", "https:"), daily.replace("3306", "3307"), isolated.replace("3307", "3306"),
    daily.replace("subject_agent", "%73ubject_agent"), `${daily}?socketPath=/tmp/mysql.sock`, `${daily}#ignored`]) {
    assert.throws(() => assertReplanDemoTarget(url, "test"));
  }
  for (const mode of ["model", "auto"]) assert.throws(() => assertReplanDemoTarget(daily, "test", mode));
  for (const env of [undefined, "development", "production", "staging"]) assert.throws(() => assertReplanDemoTarget(isolated, env));
  assert.throws(() => assertReplanDemoTarget(daily, "production"));
});

test("per-account demo identities are stable and separate; manuscript and frozen plan pass actual contracts", () => {
  const allIds = new Set<string>();
  for (const [i, role] of DEMO_ROLES.entries()) {
    const ids = demoIdentity(ref.userId + i, role);
    assert.match(ids.title, /^\[本地合成演示\]/);
    for (const kind of ["run", "plan", "plan-version", "generation", "revision", "session", "analyze", "draft", "review"]) {
      const id = ids.id(kind);
      assert.equal(demoIdentity(ref.userId + i, role).id(kind), id);
      assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/);
      assert.equal(allIds.has(id), false); allIds.add(id);
    }
    const input = demoFrozenInput({ ...ref, userId: ref.userId + i, role }, demoModelDependencies(baseUrl, fakeToken, noNetwork), stamp);
    assert.deepEqual(freezeReplanInput(input), input);
    assert.ok(Object.isFrozen(input) && Object.isFrozen(input.execution.config));
    assert.equal(input.inputRevisionHash, manuscriptContentHash(demoSections()));
    assert.equal(input.binding.planContentHash, demoPlan().contentHash);
    assert.deepEqual(input.contextEvidence, []); assert.deepEqual(input.sources, []);
    assert.match(input.draft.outputContent, /^\[本地合成演示\]/);
    assert.match(hashReplanInput(input), /^[a-f0-9]{64}$/);
    assert.equal(input.execution.confirmation?.confirmedBy, ref.userId + i);
    const config = Object.fromEntries(Object.entries(input.execution.config).sort(([a], [b]) => a.localeCompare(b)));
    assert.equal(input.execution.confirmation?.configHash,
      createHash("sha256").update(JSON.stringify({ version: "research-execution-confirmation-v1", config })).digest("hex"));
  }
  assert.notEqual(demoIdentity(11, "user").id("run"), demoIdentity(12, "user").id("run"));
  assert.throws(() => demoIdentity(0, "user"));
  assert.match(DEMO_DESCRIPTION, /无|不代表真实模型/);
  assert.match(DEMO_DESCRIPTION, /字节计数/); assert.match(DEMO_DESCRIPTION, /新建运行/);
});

test("injected loopback dependencies reject vendor endpoints, wrong credentials and paths before transport", async () => {
  let calls = 0;
  const deps = demoModelDependencies(baseUrl, fakeToken, async (_url, init) => {
    calls++; assert.equal(init?.redirect, "error"); return Response.json({ ok: true });
  });
  for (const url of [baseUrl.replace("127.0.0.1", "api.example.invalid"), baseUrl.replace("http:", "https:"),
    baseUrl.replace("127.0.0.1", "localhost"), `${baseUrl}?proxy=1`, `${baseUrl}#fragment`, `${baseUrl}/`,
    baseUrl.replace("127.0.0.1", "2130706433")]) assert.throws(() => demoModelDependencies(url, fakeToken, noNetwork));
  assert.equal(deps.findModel("deepseek-pro"), undefined);
  for (const [url, init] of [
    ["https://api.example.invalid/chat/completions", { method: "POST", body: "{}" }],
    [`${baseUrl}/chat/completions`, { method: "GET", body: "{}" }],
    [`${baseUrl}/chat/completions`, { method: "POST", body: "{}", headers: { authorization: "Bearer vendor-token" } }]
  ] as const) await assert.rejects(deps.fetch(url, init), /DEMO_REQUEST_OUT_OF_SCOPE/);
  assert.equal(calls, 0);
  await deps.fetch(`${baseUrl}/chat/completions`, { method: "POST", body: "{}", headers: { authorization: `Bearer ${fakeToken}` } });
  assert.equal(calls, 1);
});

test("real generation adapter calls the pure fixture once, with bounded truthful usage and a valid preview", async () => {
  let calls = 0, expectedUsage: ReturnType<typeof demoFixtureResponse>["usage"] | undefined;
  const deps = demoModelDependencies(baseUrl, fakeToken, async (url, init) => {
    calls++; assert.equal(String(url), `${baseUrl}/chat/completions`);
    const body = String(init?.body), response = demoFixtureResponse(body);
    expectedUsage = response.usage;
    assert.equal(response.usage.prompt_tokens, Buffer.byteLength(JSON.stringify(JSON.parse(body).messages)));
    assert.equal(response.usage.completion_tokens, Buffer.byteLength(response.choices[0]!.message.content));
    return Response.json(response);
  });
  const input = demoFrozenInput(ref, deps, stamp);
  const prepared = prepareReplanGenerationCall({ frozen: input, inputHash: hashReplanInput(input), remaining }, deps);
  assert.equal(calls, 0);
  const response = await prepared.execute(new AbortController().signal);
  assert.equal(calls, 1); assert.ok(expectedUsage);
  assert.deepEqual(response.usage, { inputTokens: expectedUsage.prompt_tokens, outputTokens: expectedUsage.completion_tokens,
    reasoningTokens: 0, costMicros: 0 });
  assert.ok(response.usage.inputTokens <= prepared.reserved.inputTokens && response.usage.outputTokens <= prepared.reserved.outputTokens);
  const compiled = compileReworkProposal(JSON.parse(response.content), input);
  assert.ok(compiled.ok);
  assert.match(compiled.value.constraint, /本地合成演示/);
  assert.ok(compiled.value.constraint.includes(input.feedback.normalized));
  assert.notEqual(compiled.value.candidatePlanContentHash, input.binding.planContentHash);
  await assert.rejects(prepared.execute(new AbortController().signal), (error: unknown) => error instanceof ResearchNodeModelError && error.category === "invalid_input");
  assert.equal(calls, 1);
});

test("fixture rejects unrelated and over-budget requests; mutated frozen data fails closed", () => {
  const valid = { model: "local-replan-demo-v1", stream: false, max_tokens: 1024,
    messages: [{ role: "system", content: "json" }, { role: "user", content: "[本地合成演示]" }] };
  for (const patch of [{ model: "vendor-model" }, { stream: true }, { max_tokens: 1 }, { messages: [] },
    { messages: [{ role: "system", content: "json" }, { role: "user", content: "unrelated" }] }]) {
    assert.throws(() => demoFixtureResponse(JSON.stringify({ ...valid, ...patch })));
  }
  assert.throws(() => demoFixtureResponse(" ".repeat(128_001)), /TOO_LARGE/);
  const changed = structuredClone(frozen()); changed.draft.outputContent += "changed";
  assert.throws(() => freezeReplanInput(changed));
  const input = frozen();
  const unknownEvidence = compileReworkProposal({ schemaVersion: 1, actions: ["保留演示边界"], checkpoints: ["不伪造证据"],
    evidenceKeys: [`evidence-1-${"a".repeat(64)}`] }, input);
  assert.deepEqual(unknownEvidence, { ok: false, category: "invalid_evidence" });
});
