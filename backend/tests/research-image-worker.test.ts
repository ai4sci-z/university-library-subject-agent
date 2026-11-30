import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ResearchImageObserverError,
  type GeneratedResearchImageObservations,
  type ResearchImageObserverInput
} from "../src/lib/research-image-observer.js";
import type { ResearchImagePageReceipt } from "../src/lib/research-image-contract.js";
import type { ResearchImageObservationRunRow } from "../src/lib/research-image-store.js";
import {
  runOneResearchImageObservationJob,
  writeResearchImageWorkerHeartbeat,
  type ResearchImageWorkerDependencies,
  type ResearchImageWorkerPayload
} from "../src/lib/research-image-worker.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function job(overrides: Partial<ResearchImageObservationRunRow> = {}): ResearchImageObservationRunRow {
  return {
    id: 41,
    version: 7,
    status: "running",
    attempt: 1,
    maxAttempts: 3,
    modelAlias: "paddleocr-vl-1.5",
    modelVersion: "paddleocr-vl-1.5",
    capability: "document_vision",
    confirmedBy: 12,
    ...overrides
  } as ResearchImageObservationRunRow;
}

const page: ResearchImagePageReceipt = {
  attachmentRef: "image-attachment-1",
  attachmentSha256: HASH_B,
  sourceSha256: HASH_A,
  pageIndex: 0,
  width: 1,
  height: 1,
  pixelCount: 1,
  orientationNormalized: true,
  metadataStripped: true,
  staticImage: true,
  sanitizerVersion: "research-image-sanitizer-v1",
  decoderVersion: "vips-test"
};

const generated: GeneratedResearchImageObservations = {
  observations: [{ kind: "caption", content: "only selected observation" }] as GeneratedResearchImageObservations["observations"],
  provenance: {
    source: "model",
    modelAlias: "paddleocr-vl-1.5",
    modelVersion: "paddleocr-vl-1.5",
    promptVersion: "research-image-observer-prompt-v1",
    observerVersion: "research-image-observer-v1",
    schemaContractVersion: "research-image-v1",
    attemptCount: 1,
    capability: "document_vision",
    attachmentSha256: HASH_B
  }
};

function dependencies(input: {
  claimed?: ResearchImageObservationRunRow | null;
  renew?: () => Promise<boolean>;
  observe?: (observerInput: ResearchImageObserverInput, authorize: () => Promise<boolean>) => Promise<GeneratedResearchImageObservations>;
  complete?: ResearchImageWorkerDependencies["complete"];
  fail?: ResearchImageWorkerDependencies["fail"];
  calls?: string[];
} = {}): ResearchImageWorkerDependencies {
  const claimed = input.claimed === undefined ? job() : input.claimed;
  const calls = input.calls ?? [];
  const payload: ResearchImageWorkerPayload = {
    job: claimed ?? job(),
    page,
    sanitizedBytes: Buffer.from("sanitized-png")
  };
  return {
    claim: async () => { calls.push("claim"); return claimed; },
    load: async () => { calls.push("load"); return payload; },
    renew: async () => { calls.push("renew"); return input.renew ? input.renew() : true; },
    observe: input.observe ?? (async (_observerInput, authorize) => {
      calls.push("observe");
      assert.equal(await authorize(), true);
      calls.push("provider");
      return generated;
    }),
    complete: input.complete ?? (async (completeInput) => {
      calls.push("complete");
      assert.equal(completeInput.expectedVersion, 7);
      assert.deepEqual(completeInput.observations, generated.observations);
      return true;
    }),
    fail: input.fail ?? (async () => { calls.push("fail"); return "failed"; })
  };
}

test("worker 在 provider 外呼和持久化前分别重验租约、ACL、hash 与配置", async () => {
  const calls: string[] = [];
  const result = await runOneResearchImageObservationJob({
    owner: "worker-1",
    leaseMs: 30_000,
    dependencies: dependencies({ calls })
  });
  assert.equal(result, "completed");
  assert.deepEqual(calls, ["claim", "load", "observe", "renew", "provider", "renew", "complete"]);
});

test("provider 重试前授权被撤销时 fail-closed，且不持久化观察结果", async () => {
  const calls: string[] = [];
  let renewals = 0;
  let failureInput: Parameters<ResearchImageWorkerDependencies["fail"]>[0] | undefined;
  const result = await runOneResearchImageObservationJob({
    owner: "worker-2",
    dependencies: dependencies({
      calls,
      renew: async () => ++renewals === 1,
      observe: async (_observerInput, authorize) => {
        calls.push("observe");
        assert.equal(await authorize(), true);
        calls.push("provider-attempt-1");
        assert.equal(await authorize(), false);
        throw new ResearchImageObserverError("authorization_revoked", false, "provider body must not persist", 2);
      },
      complete: async () => { calls.push("complete"); return true; },
      fail: async (value) => { calls.push("fail"); failureInput = value; return "failed"; }
    })
  });
  assert.equal(result, "failed");
  assert.equal(calls.includes("complete"), false);
  assert.equal(failureInput?.errorCategory, "authorization_revoked");
  assert.equal(failureInput?.retryable, false);
  assert.equal("message" in (failureInput as unknown as Record<string, unknown>), false);
});

test("模型返回后、落库前的最终复核失败时不调用 complete", async () => {
  const calls: string[] = [];
  let renewals = 0;
  const result = await runOneResearchImageObservationJob({
    owner: "worker-3",
    dependencies: dependencies({
      calls,
      renew: async () => ++renewals === 1,
      observe: async (_observerInput, authorize) => {
        calls.push("observe");
        assert.equal(await authorize(), true);
        calls.push("provider");
        return generated;
      },
      complete: async () => { calls.push("complete"); return true; },
      fail: async () => { calls.push("fail"); return "lease_lost"; }
    })
  });
  assert.equal(result, "lease_lost");
  assert.equal(calls.includes("complete"), false);
  assert.equal(calls.at(-1), "fail");
});

test("可重试 provider 故障只持久化固定错误类别并进入有界重试", async () => {
  let failureInput: Parameters<ResearchImageWorkerDependencies["fail"]>[0] | undefined;
  const result = await runOneResearchImageObservationJob({
    owner: "worker-4",
    dependencies: dependencies({
      observe: async () => {
        throw new ResearchImageObserverError("server", true, "sensitive upstream response", 3);
      },
      fail: async (value) => { failureInput = value; return "retry_scheduled"; }
    })
  });
  assert.equal(result, "retry_scheduled");
  assert.deepEqual(failureInput && {
    errorCategory: failureInput.errorCategory,
    retryable: failureInput.retryable
  }, { errorCategory: "server", retryable: true });
  assert.equal(JSON.stringify(failureInput).includes("sensitive upstream response"), false);
});

test("claim 可交付已过期 running 的恢复代，worker 使用该精确 version 完成", async () => {
  const recovered = job({ status: "running", attempt: 2, version: 19 });
  let expectedVersion = 0;
  const result = await runOneResearchImageObservationJob({
    owner: "worker-recovery",
    dependencies: dependencies({
      claimed: recovered,
      complete: async (value) => { expectedVersion = value.expectedVersion; return true; }
    })
  });
  assert.equal(result, "completed");
  assert.equal(expectedVersion, 19);
});

test("无队列任务返回 idle，且不触发 load/provider/complete", async () => {
  const calls: string[] = [];
  const result = await runOneResearchImageObservationJob({
    owner: "worker-idle",
    dependencies: dependencies({ claimed: null, calls })
  });
  assert.equal(result, "idle");
  assert.deepEqual(calls, ["claim"]);
});

test("worker 心跳原子落盘且权限不宽于 0600", async () => {
  const directory = await mkdtemp(join(tmpdir(), "research-image-worker-"));
  const path = join(directory, "state", "heartbeat.json");
  try {
    await writeResearchImageWorkerHeartbeat(path, {
      schemaVersion: 1,
      owner: "worker-heartbeat",
      pid: 123,
      status: "working",
      lastResult: "completed",
      updatedAt: "2026-08-10T00:00:00.000Z"
    });
    const parsed = JSON.parse(await readFile(path, "utf8"));
    assert.equal(parsed.owner, "worker-heartbeat");
    assert.equal(parsed.lastResult, "completed");
    assert.equal((await stat(path)).mode & 0o077, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
