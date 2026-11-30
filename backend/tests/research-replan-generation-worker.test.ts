import assert from "node:assert/strict";
import { test } from "node:test";
import { compileReworkProposal, hashReplanInput, type CompiledRework } from "../src/lib/research-replan-generation-contract.ts";
import { ResearchNodeModelError } from "../src/lib/research-node-model.ts";
import { runOneReplanGeneration, type GenerationWorkerDependencies } from "../src/lib/research-replan-generation-worker.ts";
import { generationFixture } from "./fixtures/replan-generation.ts";

function fixture() {
  const { input: frozen, proposal } = generationFixture();
  const events: string[] = [];
  const lease = { generationId: 1, owner: "worker-fixture", leaseEpoch: 1 };
  let state: "unarmed" | "received" | "terminal" = "unarmed";
  let compiled: CompiledRework | null = null;
  let sends = 0;
  let record: Parameters<GenerationWorkerDependencies["record"]>[0] | null = null;
  const usage = { inputTokens: 100, outputTokens: 40, reasoningTokens: 5, costMicros: 181 };
  const prepared = {
    modelAlias: "replan-fixture", promptVersion: "research-replan-generation-json.v1" as const,
    requestHash: "b".repeat(64), reserved: { inputTokens: 2_000, outputTokens: 1_024, costMicros: 5_000 }, timeoutMs: 1_000,
    execute: async (_signal: AbortSignal) => {
      events.push("execute"); sends += 1;
      return { content: JSON.stringify(proposal), usage };
    }
  };
  const dependencies: GenerationWorkerDependencies = {
    claim: async () => { events.push("claim"); return state === "terminal" ? null : { lease, dispatchState: state }; },
    load: async () => { events.push("load"); return { frozen, inputHash: hashReplanInput(frozen),
      remaining: { tokens: 100_000, costMicros: 100_000, wallTimeMs: 30_000 }, compiled }; },
    renew: async () => { events.push("renew"); return true; },
    prepare: () => { events.push("prepare"); return prepared; },
    arm: async () => { events.push("arm"); return { lease, runId: 1, stepId: 1,
      requestHash: prepared.requestHash, timeoutMs: prepared.timeoutMs }; },
    record: async (value) => {
      events.push("record"); record = value;
      if (!value.compilation.ok) { state = "terminal"; return "failed"; }
      compiled = value.compilation.value; state = "received";
      return "received";
    },
    fail: async ({ category }) => { events.push(`fail:${category}`); state = "terminal"; return "failed"; },
    complete: async () => { events.push("complete"); state = "terminal";
      return { generationId: "11111111-1111-4111-8111-111111111111", replanId: "22222222-2222-4222-8222-222222222222" }; }
  };
  return { dependencies, prepared, events, frozen, proposal, usage,
    sends: () => sends, receipt: () => record,
    saved: (value: CompiledRework | null) => { compiled = value; state = "received"; } };
}

test("generation worker persists usage and compiled preview before completing, then has no second send", async () => {
  const f = fixture();
  assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", dependencies: f.dependencies }), "ready");
  assert.deepEqual(f.events, ["claim", "load", "prepare", "arm", "execute", "record", "complete"]);
  assert.equal(f.receipt()?.compilation.ok, true);
  assert.deepEqual(f.receipt()?.usage, f.usage);
  assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", dependencies: f.dependencies }), "idle");
  assert.equal(f.sends(), 1);
});

test("an arm conflict cannot reach the model or receipt path", async () => {
  const f = fixture();
  f.dependencies.arm = async () => { throw new Error("arm conflict"); };
  f.dependencies.fail = async () => "lease_lost";
  assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", dependencies: f.dependencies }), "lease_lost");
  assert.equal(f.sends(), 0);
  assert.equal(f.receipt(), null);
  assert.ok(!f.events.includes("complete"));
});

test("bad JSON and unsupported evidence still record trusted usage without publishing a plan", async (t) => {
  for (const [content, category] of [
    ["invalid JSON", "invalid_json"],
    [JSON.stringify({ ...fixture().proposal, evidenceKeys: [`evidence-99-${"f".repeat(64)}`] }), "invalid_evidence"]
  ]) await t.test(category!, async () => {
    const f = fixture();
    f.prepared.execute = async () => ({ content: content!, usage: f.usage });
    assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", dependencies: f.dependencies }), "failed");
    assert.deepEqual(f.receipt()?.usage, f.usage);
    assert.deepEqual(f.receipt()?.compilation, { ok: false, category });
    assert.ok(!f.events.includes("complete"));
  });
});

test("a model error after dispatch is failed once and never automatically resent", async () => {
  const f = fixture();
  let calls = 0;
  f.prepared.execute = async () => { calls += 1; throw new ResearchNodeModelError("invalid_usage", true); };
  assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", dependencies: f.dependencies }), "failed");
  assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", dependencies: f.dependencies }), "idle");
  assert.equal(calls, 1);
  assert.ok(f.events.includes("fail:invalid_usage"));
  assert.equal(f.receipt(), null);
});

test("configuration failure does not arm or charge a model request", async () => {
  const f = fixture();
  f.dependencies.prepare = () => { throw new ResearchNodeModelError("configuration"); };
  assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", dependencies: f.dependencies }), "failed");
  assert.ok(f.events.includes("fail:configuration"));
  assert.ok(!f.events.includes("arm"));
  assert.equal(f.sends(), 0);
});

test("post-receipt preview failure recovers only local publication on the next lease", async () => {
  const f = fixture();
  const complete = f.dependencies.complete;
  f.dependencies.complete = async () => { f.events.push("complete-unavailable"); throw new Error("database unavailable"); };
  assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", dependencies: f.dependencies }), "lease_lost");
  assert.equal(f.sends(), 1);
  assert.ok(!f.events.some((event) => event.startsWith("fail:")));
  f.events.length = 0;
  f.dependencies.complete = complete;
  assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", dependencies: f.dependencies }), "ready");
  assert.deepEqual(f.events, ["claim", "load", "complete"]);
  assert.equal(f.sends(), 1);
});

test("received state without a saved result fails without any generation", async () => {
  const f = fixture();
  f.saved(null);
  assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", dependencies: f.dependencies }), "failed");
  assert.ok(f.events.includes("fail:invalid_saved_result"));
  assert.equal(f.sends(), 0);
});

test("saved valid compilation skips prepare, arm, execute and charging on recovery", async () => {
  const f = fixture();
  const compiled = compileReworkProposal(f.proposal, f.frozen);
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;
  f.saved(compiled.value);
  assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", dependencies: f.dependencies }), "ready");
  assert.deepEqual(f.events, ["claim", "load", "complete"]);
  assert.equal(f.sends(), 0);
  assert.equal(f.receipt(), null);
});

test("lost generation heartbeat aborts an in-flight request and cannot publish its result", async () => {
  const f = fixture();
  let aborts = 0;
  f.dependencies.renew = async () => false;
  f.dependencies.fail = async ({ category }) => { f.events.push(`fail:${category}`); return "lease_lost"; };
  f.prepared.execute = (signal) => new Promise((_resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("worker did not abort")), 2_000);
    signal.addEventListener("abort", () => { clearTimeout(timeout); aborts += 1; reject(new Error("aborted")); }, { once: true });
  });
  assert.equal(await runOneReplanGeneration({ owner: "worker-fixture", leaseMs: 1_000, dependencies: f.dependencies }), "lease_lost");
  assert.equal(aborts, 1);
  assert.ok(f.events.includes("fail:lease_lost"));
  assert.equal(f.receipt(), null);
  assert.ok(!f.events.includes("complete"));
});
