import assert from "node:assert/strict";
import test from "node:test";
import {
  buildResearchEvalProductLineage,
  RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION,
  ResearchEvalProductLineageError,
  traceScopeLabel,
  type ResearchEvalProductLineageMaterial
} from "../src/lib/research-eval-product-lineage.js";

const hash = (character: string) => character.repeat(64);

function material(): ResearchEvalProductLineageMaterial {
  return {
    bindingVersion: 3,
    bindingHash: hash("a"),
    inputRevisionHash: hash("b"),
    outputProposalHash: hash("c"),
    sourceSnapshotHashes: [hash("e"), hash("d")],
    claimHashes: [hash("2"), hash("1")],
    evidence: [{
      evidenceHash: hash("4"),
      claimHash: hash("2"),
      sourceSnapshotHash: hash("e"),
      regionContentHash: hash("5"),
      regionLocatorHash: hash("6")
    }, {
      evidenceHash: hash("3"),
      claimHash: hash("1"),
      sourceSnapshotHash: hash("d"),
      regionContentHash: null,
      regionLocatorHash: null
    }],
    artifactHashes: [hash("8"), hash("7")]
  };
}

test("full product lineage is canonical, hash-only and safely summarized", () => {
  const first = buildResearchEvalProductLineage(material());
  const reversed = material();
  reversed.sourceSnapshotHashes = [...reversed.sourceSnapshotHashes].reverse();
  reversed.claimHashes = [...reversed.claimHashes].reverse();
  reversed.evidence = [...reversed.evidence].reverse();
  reversed.artifactHashes = [...reversed.artifactHashes].reverse();
  const second = buildResearchEvalProductLineage(reversed);

  assert.equal(first.manifestHash, second.manifestHash);
  assert.deepEqual(first.summary, {
    scope: "product_lineage",
    contractVersion: RESEARCH_EVAL_PRODUCT_LINEAGE_CONTRACT_VERSION,
    sourceCount: 2,
    claimCount: 2,
    evidenceCount: 2,
    artifactCount: 2
  });
  assert.equal(JSON.stringify(first).includes("prompt"), false);
  assert.equal(JSON.stringify(first).includes("excerpt"), false);
  assert.equal(JSON.stringify(first).includes("answer"), false);
  assert.deepEqual([
    traceScopeLabel("infrastructure"), traceScopeLabel("ledger"),
    traceScopeLabel("agent_binding"), traceScopeLabel("product_lineage")
  ], ["基础设施不变量", "执行账本", "Agent 绑定", "完整产品血缘"]);
});

test("full product lineage rejects partial, duplicate and orphaned references", () => {
  const missingRegion = material();
  missingRegion.evidence = [{ ...missingRegion.evidence[0]!, regionLocatorHash: null }];
  assert.throws(() => buildResearchEvalProductLineage(missingRegion), (error: unknown) =>
    error instanceof ResearchEvalProductLineageError && error.category === "missing_lineage");

  const duplicatedSource = material();
  duplicatedSource.sourceSnapshotHashes = [hash("d"), hash("d")];
  assert.throws(() => buildResearchEvalProductLineage(duplicatedSource), (error: unknown) =>
    error instanceof ResearchEvalProductLineageError && error.category === "duplicate_lineage");

  const orphanedEvidence = material();
  orphanedEvidence.evidence = [{ ...orphanedEvidence.evidence[0]!, claimHash: hash("9") }];
  assert.throws(() => buildResearchEvalProductLineage(orphanedEvidence), (error: unknown) =>
    error instanceof ResearchEvalProductLineageError && error.category === "orphan_evidence");

  const rawOrUppercaseHash = material();
  rawOrUppercaseHash.bindingHash = hash("A");
  assert.throws(() => buildResearchEvalProductLineage(rawOrUppercaseHash), (error: unknown) =>
    error instanceof ResearchEvalProductLineageError && error.category === "invalid_hash");
});
