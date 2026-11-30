import assert from "node:assert/strict";
import { test } from "node:test";
import { replanBudgetArgsSchema, readResearchNodeBudgetLedger } from "../src/lib/research-node-budget-store.ts";
import type { agentRunSteps } from "../src/db/schema.ts";

const args = { schemaVersion: 2 as const, purpose: "replan_generation" as const, projectId: 1, runId: 2,
  planVersionId: 3, generationId: 4, leaseEpoch: 1, inputHash: "a".repeat(64), owner: "worker-1",
  modelAlias: "fixture-model", promptVersion: "research-replan-generation-json.v1", requestHash: "b".repeat(64),
  reserved: { inputTokens: 100, outputTokens: 50, costMicros: 5 }, reservedWallTimeMs: 1000 };
const step = (overrides: Partial<typeof agentRunSteps.$inferSelect> = {}): typeof agentRunSteps.$inferSelect => ({
  id: 1, runId: 2, ordinal: 1, attempt: 1, kind: "research_model", status: "running", actionName: "research_model", actionHash: args.requestHash,
  args, result: { schemaVersion: 1, accounting: "unknown" }, newInfoHash: null, latencyMs: null,
  errorCategory: null, startedAt: new Date(), completedAt: null, createdAt: new Date(), ...overrides
});
test("v2 generation args reject node fields, widening labels, overflow and zero reservations", () => {
  assert.equal(replanBudgetArgsSchema.safeParse(args).success, true);
  for (const invalid of [{ ...args, nodeKey: "draft" }, { ...args, purpose: "node" }, { ...args, schemaVersion: 1 },
    { ...args, leaseEpoch: 0 }, { ...args, generationId: 2147483648 }, { ...args, owner: "a".repeat(65) },
    { ...args, modelAlias: "a".repeat(81) }, { ...args, promptVersion: "with spaces" }, { ...args, inputHash: "A".repeat(64) },
    { ...args, reservedWallTimeMs: 0 }, { ...args, reserved: { inputTokens: 0, outputTokens: 0, costMicros: 0 } },
    { ...args, reserved: { ...args.reserved, reasoningTokens: 1 } },
    { ...args, reserved: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1, costMicros: 0 } }]) {
    assert.equal(replanBudgetArgsSchema.safeParse(invalid).success, false);
  }
});
test("generation calls contribute to totals without ever entering the node bucket", () => {
  const read = readResearchNodeBudgetLedger([step()], 2);
  assert.deepEqual(read.total, { inputTokens: 100, outputTokens: 50, costMicros: 5, activeWallTimeMs: 1000, unknownCalls: 1 });
  assert.equal(read.nodes.size, 0); assert.equal(read.generations.size, 1);
  const verified = readResearchNodeBudgetLedger([step({ status: "completed", latencyMs: 10,
    result: { schemaVersion: 1, accounting: "verified", usage: { inputTokens: 2, outputTokens: 3, reasoningTokens: 1, costMicros: 1 } } })], 2);
  assert.equal(verified.total.activeWallTimeMs, 10); assert.equal(verified.total.unknownCalls, 0);
});
test("each generation has at most one ledger entry regardless of lease epoch or request hash", () => {
  assert.throws(() => readResearchNodeBudgetLedger([step(), step({ id: 2, ordinal: 2, actionHash: "c".repeat(64),
    args: { ...args, leaseEpoch: 2, requestHash: "c".repeat(64) } })], 2));
  assert.throws(() => readResearchNodeBudgetLedger([step({ args: { ...args, reserved: { ...args.reserved, inputTokens: -1 } } })], 2));
});
