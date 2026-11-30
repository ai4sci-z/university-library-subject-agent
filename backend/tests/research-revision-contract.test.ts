import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyResearchRevisionPatchDecisions,
  materializeResearchRevisionPatchSet,
  materializeResearchRevisionReview,
  ResearchRevisionContractError,
  type ResearchRevisionGeneratorOutput
} from "../src/lib/research-revision-contract.ts";
import { sha256 } from "../src/lib/manuscript-sections.ts";

const content = "现有研究指出样本数量为十个。该结论仍需进一步讨论。";
const baseSection = { sectionKey: "intro", heading: "引言", content, contentHash: sha256(content) };
const factualStart = content.indexOf("十个");
const styleStart = content.indexOf("仍需进一步讨论");

function generatorOutput(): ResearchRevisionGeneratorOutput {
  return {
    summary: "校正样本数量并收紧结论表述",
    patches: [
      {
        sectionKey: "intro",
        start: styleStart,
        end: styleStart + "仍需进一步讨论".length,
        before: "仍需进一步讨论",
        replacement: "仍需结合研究边界审慎解释",
        intent: "style",
        rationale: "明确解释边界",
        evidenceKeys: []
      },
      {
        sectionKey: "intro",
        start: factualStart,
        end: factualStart + "十个".length,
        before: "十个",
        replacement: "十二个",
        intent: "factual",
        rationale: "依据核验后的样本表修正数量",
        evidenceKeys: ["ev-sample-count"]
      }
    ]
  };
}

test("生成器补丁按精确基线、授权证据和稳定顺序物化", () => {
  const first = materializeResearchRevisionPatchSet({
    baseSection, allowedEvidenceKeys: ["ev-sample-count"], output: generatorOutput()
  });
  const reordered = generatorOutput();
  reordered.patches.reverse();
  const second = materializeResearchRevisionPatchSet({
    baseSection, allowedEvidenceKeys: ["ev-sample-count"], output: reordered
  });
  assert.equal(first.patchSetHash, second.patchSetHash);
  assert.deepEqual(first.patches.map((patch) => patch.start), [factualStart, styleStart]);
  assert.ok(first.patches.every((patch, index) => patch.ordinal === index));
});

test("事实补丁缺证据、跨章节、伪 before、越界、重叠和 no-op 全部 fail closed", () => {
  const cases: Array<[string, (output: ResearchRevisionGeneratorOutput) => void]> = [
    ["evidence_required", (output) => { output.patches[1]!.evidenceKeys = []; }],
    ["foreign_section", (output) => { output.patches[1]!.sectionKey = "methods"; }],
    ["before_mismatch", (output) => { output.patches[1]!.before = "九个"; }],
    ["invalid_range", (output) => { output.patches[1]!.end = content.length + 1; }],
    ["overlap", (output) => {
      output.patches[0]!.start = factualStart;
      output.patches[0]!.end = factualStart + "十个。该结论".length;
      output.patches[0]!.before = content.slice(output.patches[0]!.start, output.patches[0]!.end);
    }],
    ["no_op", (output) => { output.patches[1]!.replacement = output.patches[1]!.before; }]
  ];
  for (const [code, mutate] of cases) {
    const output = generatorOutput();
    mutate(output);
    assert.throws(() => materializeResearchRevisionPatchSet({
      baseSection, allowedEvidenceKeys: ["ev-sample-count"], output
    }), (error: unknown) => error instanceof ResearchRevisionContractError && error.code === code, code);
  }
  const unknown = generatorOutput();
  unknown.patches[1]!.evidenceKeys = ["foreign-project-evidence"];
  assert.throws(() => materializeResearchRevisionPatchSet({
    baseSection, allowedEvidenceKeys: ["ev-sample-count"], output: unknown
  }), (error: unknown) => error instanceof ResearchRevisionContractError && error.code === "unknown_evidence");
});

test("独立评审器必须逐项覆盖补丁且不能伪造补丁或证据", () => {
  const patchSet = materializeResearchRevisionPatchSet({
    baseSection, allowedEvidenceKeys: ["ev-sample-count"], output: generatorOutput()
  });
  const patchReviews = patchSet.patches.map((patch) => ({
    patchKey: patch.patchKey,
    recommendation: "accept" as const,
    reason: "补丁与基线和 rubric 一致",
    evidenceKeys: patch.intent === "factual" ? ["ev-sample-count"] : []
  }));
  const review = materializeResearchRevisionReview({
    patchSet,
    allowedEvidenceKeys: ["ev-sample-count"],
    output: { overall: "approve", summary: "全部补丁可进入人工决策", findings: [], patchReviews }
  });
  assert.match(review.reviewHash, /^[0-9a-f]{64}$/);

  assert.throws(() => materializeResearchRevisionReview({
    patchSet,
    allowedEvidenceKeys: ["ev-sample-count"],
    output: { overall: "approve", summary: "遗漏一项", findings: [], patchReviews: patchReviews.slice(1) }
  }), (error: unknown) => error instanceof ResearchRevisionContractError && error.code === "incomplete_review");

  const rejectOne = patchReviews.map((item, index) => ({ ...item, recommendation: index === 0 ? "reject" as const : item.recommendation }));
  assert.throws(() => materializeResearchRevisionReview({
    patchSet,
    allowedEvidenceKeys: ["ev-sample-count"],
    output: { overall: "approve", summary: "自相矛盾", findings: [], patchReviews: rejectOne }
  }), (error: unknown) => error instanceof ResearchRevisionContractError && error.code === "review_inconsistent");
});

test("人工必须逐项决策，只有 accepted 补丁按逆序安全合成且不写 revision", () => {
  const patchSet = materializeResearchRevisionPatchSet({
    baseSection, allowedEvidenceKeys: ["ev-sample-count"], output: generatorOutput()
  });
  assert.throws(() => applyResearchRevisionPatchDecisions({
    baseContent: content,
    expectedBaseSectionHash: baseSection.contentHash,
    patches: patchSet.patches,
    decisions: [{ patchKey: patchSet.patches[0]!.patchKey, decision: "accept" }]
  }), (error: unknown) => error instanceof ResearchRevisionContractError && error.code === "incomplete_decision");

  const result = applyResearchRevisionPatchDecisions({
    baseContent: content,
    expectedBaseSectionHash: baseSection.contentHash,
    patches: patchSet.patches,
    decisions: [
      { patchKey: patchSet.patches[0]!.patchKey, decision: "accept" },
      { patchKey: patchSet.patches[1]!.patchKey, decision: "reject" }
    ]
  });
  assert.match(result.content, /十二个/);
  assert.match(result.content, /仍需进一步讨论/);
  assert.doesNotMatch(result.content, /审慎解释/);
  assert.equal(result.contentHash, sha256(result.content));
});

test("删除型补丁保留精确基线与人工决策门，不用占位文本伪装删除", () => {
  const start = content.indexOf("该结论");
  const before = "该结论仍需进一步讨论。";
  const patchSet = materializeResearchRevisionPatchSet({
    baseSection,
    allowedEvidenceKeys: ["ev-count"],
    output: {
      summary: "删除重复限定语",
      patches: [{
        sectionKey: "intro",
        start,
        end: start + before.length,
        before,
        replacement: "",
        intent: "style",
        rationale: "该句与上一段重复。",
        evidenceKeys: []
      }]
    }
  });
  const applied = applyResearchRevisionPatchDecisions({
    baseContent: content,
    expectedBaseSectionHash: baseSection.contentHash,
    patches: patchSet.patches,
    decisions: [{ patchKey: patchSet.patches[0]!.patchKey, decision: "accept" }]
  });
  assert.equal(applied.content, content.slice(0, start));
  assert.equal(applied.acceptedPatchKeys.length, 1);
});
