import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  groupResearchSummaryChunks,
  hashResearchSummaryInput,
  materializeResearchSummary,
  ResearchSummaryContractError,
  researchSummaryModelOutputSchema
} from "../src/lib/research-summary-contract.js";

const chunks = [
  {
    chunkKey: "chunk-b",
    sectionKey: "section-2",
    sectionTitle: "方法",
    ordinal: 0,
    text: "样本共 120 人，其中实验组 60 人。研究未报告长期随访。"
  },
  {
    chunkKey: "chunk-a2",
    sectionKey: "section-1",
    sectionTitle: "背景",
    ordinal: 1,
    text: "但是，不同研究对机制解释存在分歧。"
  },
  {
    chunkKey: "chunk-a1",
    sectionKey: "section-1",
    sectionTitle: "背景",
    ordinal: 0,
    text: "2024 年的研究观察到显著改善，而不是显著恶化。"
  }
];

const modelOutput = {
  summary: "2024 年研究观察到改善，但长期证据仍有限。",
  keyPoints: ["样本共 120 人", "实验组 60 人"],
  limitations: ["未报告长期随访"],
  disagreements: ["不同研究对机制解释存在分歧"],
  anchors: [
    { chunkKey: "chunk-a1", quote: "显著改善，而不是显著恶化", claimHint: "保留否定关系" },
    { chunkKey: "chunk-b", quote: "样本共 120 人" }
  ]
};

test("严格模型契约仅接受 summary/keyPoints/limitations/disagreements/anchors", () => {
  assert.equal(researchSummaryModelOutputSchema.safeParse(modelOutput).success, true);
  assert.equal(researchSummaryModelOutputSchema.safeParse({ ...modelOutput, confidence: 0.9 }).success, false);
  assert.equal(researchSummaryModelOutputSchema.safeParse({
    ...modelOutput,
    anchors: [{ ...modelOutput.anchors[0], startOffset: 1 }]
  }).success, false, "offset 必须由服务端生成，不能信任模型字段");
});

test("chunk 顺序不影响 section 分组、input hash、锚点定位和 output hash", () => {
  const first = materializeResearchSummary(chunks, modelOutput);
  const second = materializeResearchSummary([...chunks].reverse(), modelOutput);
  assert.deepEqual(first.sections.map((section) => ({
    key: section.sectionKey,
    chunks: section.chunks.map((chunk) => chunk.chunkKey)
  })), [
    { key: "section-1", chunks: ["chunk-a1", "chunk-a2"] },
    { key: "section-2", chunks: ["chunk-b"] }
  ]);
  assert.equal(first.inputHash, second.inputHash);
  assert.equal(first.outputHash, second.outputHash);
  assert.equal(first.outputHash, materializeResearchSummary(chunks, {
    ...modelOutput,
    anchors: [...modelOutput.anchors].reverse()
  }).outputHash, "锚点集合的模型返回顺序不应改变物化结果 hash");
  assert.match(first.inputHash, /^[a-f0-9]{64}$/);
  assert.match(first.outputHash, /^[a-f0-9]{64}$/);

  const anchor = first.output.anchors.find((item) => item.chunkKey === "chunk-a1")!;
  assert.equal(anchor.startOffset, chunks[2]!.text.indexOf(anchor.quote));
  assert.equal(anchor.endOffset, anchor.startOffset + anchor.quote.length);
  assert.equal(anchor.offsetUnit, "utf16_code_unit");
  assert.equal(anchor.quoteHash, createHash("sha256").update(anchor.quote).digest("hex"));
});

test("input/output hash 对实际输入和模型输出变化敏感", () => {
  const baseline = materializeResearchSummary(chunks, modelOutput);
  const changedChunks = chunks.map((chunk) => chunk.chunkKey === "chunk-a2"
    ? { ...chunk, text: `${chunk.text} 新增限定条件。` }
    : chunk);
  assert.notEqual(hashResearchSummaryInput(changedChunks), baseline.inputHash);
  assert.notEqual(materializeResearchSummary(chunks, {
    ...modelOutput,
    summary: `${modelOutput.summary} 结论需谨慎解释。`
  }).outputHash, baseline.outputHash);
});

test("未知、缺失、歧义和重复锚点均 fail-closed", () => {
  const expectCode = (output: unknown, code: ResearchSummaryContractError["code"]) => assert.throws(
    () => materializeResearchSummary(chunks, output),
    (error: unknown) => error instanceof ResearchSummaryContractError && error.code === code
  );
  expectCode({ ...modelOutput, anchors: [{ chunkKey: "missing", quote: "原文" }] }, "unknown_chunk");
  expectCode({ ...modelOutput, anchors: [{ chunkKey: "chunk-a1", quote: "并不存在" }] }, "quote_not_found");
  expectCode({ ...modelOutput, anchors: [{ chunkKey: "chunk-b", quote: "人" }] }, "quote_ambiguous");
  expectCode({ ...modelOutput, anchors: [modelOutput.anchors[0], modelOutput.anchors[0]] }, "duplicate_anchor");
});

test("重复 chunkKey 和冲突 section 标题不会被排序掩盖", () => {
  assert.throws(
    () => groupResearchSummaryChunks([...chunks, { ...chunks[0]!, sectionKey: "other" }]),
    (error: unknown) => error instanceof ResearchSummaryContractError && error.code === "duplicate_chunk"
  );
  assert.throws(
    () => groupResearchSummaryChunks([...chunks, { ...chunks[0]!, chunkKey: "chunk-c", sectionTitle: "冲突标题" }]),
    (error: unknown) => error instanceof ResearchSummaryContractError && error.code === "section_conflict"
  );
});
