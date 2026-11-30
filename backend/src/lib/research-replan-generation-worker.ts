import { randomUUID } from "node:crypto";
import { compileReworkProposal, type Compilation, type FrozenReplanInput } from "./research-replan-generation-contract.js";
import { prepareReplanGenerationCall } from "./research-replan-generation-model.js";
import { ResearchNodeModelError } from "./research-node-model.js";
import { ResearchNodeBudgetError } from "./research-node-budget-store.js";
import {
  armGenerationCall, claimNextGeneration, failGeneration, loadGenerationInput,
  recordGenerationReceipt, renewGenerationLease
} from "./research-replan-generation-store.js";
import { completeGenerationPreview } from "./research-agent-replan-store.js";

export interface GenerationWorkerDependencies {
  claim: typeof claimNextGeneration;
  load: typeof loadGenerationInput;
  renew: typeof renewGenerationLease;
  arm: typeof armGenerationCall;
  record: typeof recordGenerationReceipt;
  fail: typeof failGeneration;
  prepare: typeof prepareReplanGenerationCall;
  complete: typeof completeGenerationPreview;
}

const defaults: GenerationWorkerDependencies = {
  claim: claimNextGeneration, load: loadGenerationInput, renew: renewGenerationLease,
  arm: armGenerationCall, record: recordGenerationReceipt, fail: failGeneration,
  prepare: prepareReplanGenerationCall, complete: completeGenerationPreview
};

function compileResponse(content: string, frozen: FrozenReplanInput): Compilation {
  let raw: unknown;
  try { raw = JSON.parse(content); }
  catch { return { ok: false, category: "invalid_json" }; }
  try { return compileReworkProposal(raw, frozen); }
  catch { return { ok: false, category: "schema_invalid" }; }
}

export async function runOneReplanGeneration(input: {
  owner: string; leaseMs?: number; dependencies?: GenerationWorkerDependencies;
}): Promise<"idle" | "ready" | "failed" | "lease_lost"> {
  const deps = input.dependencies ?? defaults;
  const leaseMs = input.leaseMs ?? 30_000;
  if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 120_000) throw new Error("Invalid generation lease duration");
  const claim = await deps.claim(input.owner, leaseMs);
  if (!claim) return "idle";
  const { lease } = claim;
  const controller = new AbortController();
  let heartbeat: Promise<void> | null = null;
  let received = claim.dispatchState === "received";
  const renew = async () => {
    try {
      if (!await deps.renew(lease, leaseMs)) controller.abort();
    } catch { controller.abort(); }
  };
  const timer = setInterval(() => {
    if (heartbeat || controller.signal.aborted) return;
    heartbeat = renew().finally(() => { heartbeat = null; });
  }, Math.max(250, Math.floor(leaseMs / 3)));
  timer.unref();
  try {
    const loaded = await deps.load(lease);
    if (controller.signal.aborted) return "lease_lost";
    if (!received) {
      const prepared = deps.prepare({ frozen: loaded.frozen, inputHash: loaded.inputHash, remaining: loaded.remaining });
      const armed = await deps.arm(lease, prepared);
      // Only the transaction that first armed this job may dispatch. A crash
      // after this point keeps its reservation and never retries the model.
      if (controller.signal.aborted) {
        await deps.fail({ lease, category: "lease_lost" });
        return "lease_lost";
      }
      const started = performance.now();
      const response = await prepared.execute(controller.signal);
      const compilation = compileResponse(response.content, loaded.frozen);
      const recorded = await deps.record({ armed, usage: response.usage,
        latencyMs: Math.max(0, Math.ceil(performance.now() - started)), compilation });
      if (recorded === "lease_lost") return "lease_lost";
      if (recorded === "failed") return "failed";
      received = true;
    } else if (!loaded.compiled) {
      await deps.fail({ lease, category: "invalid_saved_result" });
      return "failed";
    }
    if (controller.signal.aborted) return "lease_lost";
    await deps.complete(lease);
    return "ready";
  } catch (error) {
    // A saved receipt may be recovered to finish the local preview transaction;
    // do not turn that path back into a model request after a database failure.
    if (received) return "lease_lost";
    const category = controller.signal.aborted ? "lease_lost"
      : error instanceof ResearchNodeModelError || error instanceof ResearchNodeBudgetError ? error.category : "generation_failed";
    try { return await deps.fail({ lease, category }); }
    catch { return "lease_lost"; }
  } finally {
    clearInterval(timer);
    if (heartbeat) await heartbeat;
  }
}

const owner = `replan-${process.pid}-${randomUUID().slice(0, 8)}`;
let active: Promise<void> | null = null;
let requested = false;
let recoveryTimer: ReturnType<typeof setInterval> | null = null;
let lastWarningAt = 0;

export function kickReplanGeneration(): Promise<void> {
  requested = true;
  if (active) return active;
  active = (async () => {
    do {
      requested = false;
      for (let count = 0; count < 4; count++) {
        if (await runOneReplanGeneration({ owner }) === "idle") break;
      }
    } while (requested);
  })().catch(() => {
    if (Date.now() - lastWarningAt >= 30_000) {
      lastWarningAt = Date.now();
      console.warn("Research replan generation recovery unavailable; queued work remains persisted");
    }
  }).finally(() => { active = null; });
  return active;
}

export function startReplanGenerationRecoveryWorker(): void {
  if (recoveryTimer) return;
  void kickReplanGeneration();
  recoveryTimer = setInterval(() => { void kickReplanGeneration(); }, 2_000);
  recoveryTimer.unref();
}
