import assert from "node:assert/strict";
import { test } from "node:test";
import { materializeResearchRevisionPatchSet, materializeResearchRevisionReview } from "../src/lib/research-revision-contract.ts";
import { runOneResearchRevisionJob, type ResearchRevisionWorkerDependencies } from "../src/lib/research-revision-worker.ts";
import { sha256 } from "../src/lib/manuscript-sections.ts";
import type { ResearchRevisionJobInput, ResearchRevisionJobRow } from "../src/lib/research-revision-store.ts";
import { RESEARCH_REVISION_GENERATOR_PROMPT_VERSION, RESEARCH_REVISION_REVIEWER_PROMPT_VERSION, ResearchRevisionModelError } from "../src/lib/research-revision-model.ts";

const content = "样本数量为十个。";
const baseSection = { sectionKey: "intro", heading: "引言", content, contentHash: sha256(content) };
const start = content.indexOf("十个");
const patchSet = materializeResearchRevisionPatchSet({
  baseSection,
  allowedEvidenceKeys: ["ev-count"],
  output: {
    summary: "修正样本数",
    patches: [{ sectionKey: "intro", start, end: start + 2, before: "十个", replacement: "十二个",
      intent: "factual", rationale: "授权证据明确", evidenceKeys: ["ev-count"] }]
  }
});
const review = materializeResearchRevisionReview({
  patchSet,
  allowedEvidenceKeys: ["ev-count"],
  output: {
    overall: "approve", summary: "可进入人工逐项决策", findings: [],
    patchReviews: [{ patchKey: patchSet.patches[0]!.patchKey, recommendation: "accept", reason: "证据一致", evidenceKeys: ["ev-count"] }]
  }
});

function fixtureJob(): ResearchRevisionJobRow {
  return {
    id: 41, publicId: "00000000-0000-4000-8000-000000000041", projectId: 1, manuscriptId: 2,
    baseRevisionId: 3, targetSectionId: 4, targetSectionKey: "intro", baseRevisionHash: "a".repeat(64),
    baseSectionHash: baseSection.contentHash, evidenceSetHash: "b".repeat(64), objective: "修正样本数",
    status: "running", phase: "generate", version: 2, attempt: 1, maxAttempts: 2,
    requestKey: "revision-fixture", requestHash: "c".repeat(64), generatorModelAlias: "generator-model",
    reviewerModelAlias: "reviewer-model", generatorPromptVersion: RESEARCH_REVISION_GENERATOR_PROMPT_VERSION,
    reviewerPromptVersion: RESEARCH_REVISION_REVIEWER_PROMPT_VERSION, schemaContractVersion: "research-revision-patch-v1",
    rubricVersion: "research-revision-rubric-v1", processingPolicyVersion: "research-revision-egress-v1",
    confirmedBy: 7, confirmedAt: new Date(), maxInputCharacters: 100_000, maxOutputTokens: 4_096,
    maxCostMicros: 1_000_000, usedInputTokens: 0, usedOutputTokens: 0, usedCostMicros: 0,
    leaseOwner: "worker", leaseExpiresAt: new Date(Date.now() + 60_000), heartbeatAt: new Date(),
    nextAttemptAt: null, checkpointVersion: 0, checkpoint: { evidenceIds: [8] }, outputProposalId: null,
    errorCategory: null, createdBy: 7, startedAt: new Date(), completedAt: null,
    createdAt: new Date(), updatedAt: new Date()
  };
}

function loaded(job: ResearchRevisionJobRow): ResearchRevisionJobInput {
  return {
    job,
    baseSection,
    evidence: [{ id: 8, evidenceKey: "ev-count", evidenceKind: "fulltext", supportType: "support",
      locator: "chunk:1", excerpt: "样本数量为十二个。", sourceSnapshotId: 9, evidenceRegionId: 10 }]
  };
}

test("worker 按生成→重验→独立评审→最终重验持久化，且只交付待人工决策补丁", async () => {
  const job = fixtureJob();
  const calls: string[] = [];
  const dependencies: ResearchRevisionWorkerDependencies = {
    claim: async () => { calls.push("claim"); return job; },
    load: async () => { calls.push("load"); return loaded(job); },
    beginReview: async () => { calls.push("beginReview"); return true; },
    renew: async () => true,
    generate: async () => {
      calls.push("generate");
      return { patchSet, provenance: { modelAlias: "generator-model", modelMode: "json", promptVersion: job.generatorPromptVersion,
        schemaContractVersion: "research-revision-patch-v1", rubricVersion: "research-revision-rubric-v1",
        attemptCount: 1, inputCharacters: 100, evidenceCount: 1 }, usage: { inputTokens: 20, outputTokens: 10, costMicros: 30 } };
    },
    review: async () => {
      calls.push("review");
      return { review, provenance: { modelAlias: "reviewer-model", modelMode: "thinking_json", promptVersion: job.reviewerPromptVersion,
        schemaContractVersion: "research-revision-patch-v1", rubricVersion: job.rubricVersion,
        attemptCount: 1, inputCharacters: 150, evidenceCount: 1 }, usage: { inputTokens: 30, outputTokens: 10, costMicros: 40 } };
    },
    complete: async (input) => {
      calls.push("complete");
      assert.equal(input.patchSet.patchSetHash, patchSet.patchSetHash);
      assert.equal(input.review.reviewHash, review.reviewHash);
      return true;
    },
    fail: async () => { calls.push("fail"); return "failed"; }
  };
  assert.equal(await runOneResearchRevisionJob({ owner: "worker", dependencies }), "completed");
  assert.deepEqual(calls, ["claim", "load", "generate", "beginReview", "load", "review", "complete"]);
});

test("生成后撤权/基线漂移使 review 门禁失败，旧 worker 不评审也不持久化", async () => {
  const job = fixtureJob();
  let reviewCalls = 0;
  let completeCalls = 0;
  const dependencies: ResearchRevisionWorkerDependencies = {
    claim: async () => job,
    load: async () => loaded(job),
    beginReview: async () => false,
    renew: async () => true,
    generate: async () => ({ patchSet, provenance: { modelAlias: "generator-model", modelMode: "json",
      promptVersion: job.generatorPromptVersion, schemaContractVersion: "research-revision-patch-v1",
      rubricVersion: "research-revision-rubric-v1", attemptCount: 1, inputCharacters: 100, evidenceCount: 1 },
      usage: { inputTokens: 20, outputTokens: 10, costMicros: 30 } }),
    review: async () => { reviewCalls += 1; throw new Error("must not run"); },
    complete: async () => { completeCalls += 1; return true; },
    fail: async () => "lease_lost"
  };
  assert.equal(await runOneResearchRevisionJob({ owner: "worker", dependencies }), "lease_lost");
  assert.equal(reviewCalls, 0);
  assert.equal(completeCalls, 0);
});

test("模型适配器耗尽重试后 durable job 不再重复排队，旧 prompt 作业在外发前失败", async () => {
  const current = fixtureJob();
  let failRetryable: boolean | undefined;
  let generateCalls = 0;
  const dependencies: ResearchRevisionWorkerDependencies = {
    claim: async () => current,
    load: async () => loaded(current),
    beginReview: async () => true,
    renew: async () => true,
    generate: async () => {
      generateCalls += 1;
      throw new ResearchRevisionModelError("schema_invalid", true, "safe", 2);
    },
    review: async () => { throw new Error("must not run"); },
    complete: async () => false,
    fail: async (input) => { failRetryable = input.retryable; return "failed"; }
  };
  assert.equal(await runOneResearchRevisionJob({ owner: "worker", dependencies }), "failed");
  assert.equal(generateCalls, 1);
  assert.equal(failRetryable, false);

  const legacy = { ...fixtureJob(), generatorPromptVersion: "research-revision-generator-json-v1" };
  generateCalls = 0;
  assert.equal(await runOneResearchRevisionJob({ owner: "worker", dependencies: {
    ...dependencies,
    claim: async () => legacy,
    load: async () => { throw new Error("must fail before loading frozen input"); },
    generate: async () => { generateCalls += 1; throw new Error("must not run"); }
  } }), "failed");
  assert.equal(generateCalls, 0);
});
