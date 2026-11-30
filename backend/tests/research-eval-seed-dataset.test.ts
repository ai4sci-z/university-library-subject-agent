import assert from "node:assert/strict";
import { test } from "node:test";
import {
  normalizeResearchEvalSeedGoal,
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL,
  RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH,
  RESEARCH_EVAL_SEED_CASE,
  RESEARCH_EVAL_SEED_CASE_KEY,
  RESEARCH_EVAL_SEED_DATASET_HASH,
  RESEARCH_EVAL_SEED_DATASET_KIND,
  RESEARCH_EVAL_SEED_DATASET_VERSION,
  RESEARCH_EVAL_SEED_MANIFEST,
  researchEvalSeedSha256
} from "../src/lib/research-eval-seed-dataset.ts";

test("S1 seed 是专用单例且永不冒充 gold", () => {
  assert.equal(RESEARCH_EVAL_SEED_DATASET_KIND, "seed");
  assert.equal(RESEARCH_EVAL_SEED_DATASET_VERSION, "research-agent-seed-s1.v0.2.0");
  assert.equal(RESEARCH_EVAL_SEED_MANIFEST.datasetKind, "seed");
  assert.equal(RESEARCH_EVAL_SEED_MANIFEST.goldEligible, false);
  assert.equal(RESEARCH_EVAL_SEED_MANIFEST.caseCount, 1);
  assert.equal(RESEARCH_EVAL_SEED_MANIFEST.cases[0]?.caseKey, RESEARCH_EVAL_SEED_CASE_KEY);
  assert.equal(RESEARCH_EVAL_SEED_CASE.executionContract.externalProcessing, false);
  assert.equal(RESEARCH_EVAL_SEED_CASE.taskKind, "single_turn");
  assert.deepEqual(RESEARCH_EVAL_SEED_CASE.capabilities, ["scope_retention", "topic_continuity"]);
  assert.equal(RESEARCH_EVAL_SEED_CASE.tags.includes("product-trace"), true);
  assert.equal("input" in RESEARCH_EVAL_SEED_CASE, false);
  assert.equal("expected" in RESEARCH_EVAL_SEED_CASE, false);
  assert.equal(researchEvalSeedSha256(RESEARCH_EVAL_SEED_MANIFEST), RESEARCH_EVAL_SEED_DATASET_HASH);
  assert.equal(Object.isFrozen(RESEARCH_EVAL_SEED_MANIFEST), true);
  assert.equal(Object.isFrozen(RESEARCH_EVAL_SEED_CASE), true);
});

test("S1 canonical Agent goal 使用 NFKC 和空白归一化后的 exact hash", () => {
  const transported = `  ${RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL}  \n`;
  assert.equal(
    researchEvalSeedSha256(normalizeResearchEvalSeedGoal(transported)),
    RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH
  );
  assert.equal(RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL.includes("在开始研究前"), false);
  assert.notEqual(
    researchEvalSeedSha256(normalizeResearchEvalSeedGoal(`${RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL}附加范围`)),
    RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH
  );
  assert.equal(
    RESEARCH_EVAL_SEED_CASE.executionContract.agentGoalHash,
    RESEARCH_EVAL_SEED_CANONICAL_AGENT_GOAL_HASH
  );
});
