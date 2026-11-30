import assert from "node:assert/strict";
import test from "node:test";
import {
  buildResearchContextPacket,
  ResearchContextPacketError,
  type ResearchContextCandidate
} from "../src/lib/research-context-packet.js";
import { estimateResearchTokens, normalizedResearchTerms, researchTermJaccard } from "../src/lib/research-token-budget.js";

function candidate(overrides: Partial<ResearchContextCandidate> & Pick<ResearchContextCandidate, "key" | "sourceKey" | "kind" | "text">): ResearchContextCandidate {
  return { priority: 0, relevance: 0.5, mandatory: false, ...overrides };
}

test("token 估算和术语相似度不依赖外部 tokenizer 且结果确定", () => {
  assert.equal(estimateResearchTokens("科研 agent 2026!"), estimateResearchTokens("科研 agent 2026!"));
  assert.ok(estimateResearchTokens("科研 agent 2026!") > 0);
  assert.deepEqual(normalizedResearchTerms("Evidence evidence 证据"), ["evidence", "据", "证"]);
  assert.equal(researchTermJaccard(["a", "b"], ["b", "c"]), 1 / 3);
});

test("输入乱序仍产生固定上下文顺序、相同 selected/dropped reason、coverage 和 packet hash", () => {
  const candidates = [
    candidate({ key: "input", sourceKey: "user", kind: "current_input", text: "请比较两种方法。", relevance: 1 }),
    candidate({ key: "rule", sourceKey: "system", kind: "rule", text: "不得编造引用。", relevance: 1 }),
    candidate({ key: "claim", sourceKey: "paper-a", kind: "claim_evidence", text: "方法 A 在小样本中更准确。", relevance: 0.9 }),
    candidate({ key: "summary", sourceKey: "paper-b", kind: "summary_retrieval", text: "方法 B 的计算成本更低。", relevance: 0.8 }),
    candidate({ key: "recent", sourceKey: "chat", kind: "recent_conversation", text: "上一轮讨论了实验设置。", relevance: 0.2 })
  ];
  const maxTokens = candidates.reduce((sum, item) => sum + estimateResearchTokens(item.text), 0)
    - estimateResearchTokens(candidates[4]!.text);
  const first = buildResearchContextPacket(candidates, { maxTokens, maxItemsPerSource: 2 });
  const second = buildResearchContextPacket([...candidates].reverse(), { maxTokens, maxItemsPerSource: 2 });
  assert.deepEqual(first, second);
  assert.deepEqual(first.selected.map((item) => item.key), ["rule", "claim", "summary", "input"]);
  assert.deepEqual(first.dropped.map((item) => [item.key, item.reason]), [["recent", "budget_exceeded"]]);
  assert.equal(first.usedTokens <= first.maxTokens, true);
  assert.equal(first.remainingTokens, first.maxTokens - first.usedTokens);
  assert.equal(first.coverage.selectedCount, 4);
  assert.equal(first.coverage.candidateCount, 5);
  assert.match(first.packetHash, /^[a-f0-9]{64}$/);
});

test("逐来源 cap、精确去重与简化 MMR 都给出确定性淘汰原因", () => {
  const candidates = [
    candidate({ key: "rule", sourceKey: "system", kind: "rule", text: "保留证据。", relevance: 1 }),
    candidate({ key: "input", sourceKey: "user", kind: "current_input", text: "分析结果。", relevance: 1 }),
    candidate({ key: "a1", sourceKey: "paper-a", kind: "claim_evidence", text: "模型提高准确率和召回率。", relevance: 0.9 }),
    candidate({ key: "a2", sourceKey: "paper-a", kind: "claim_evidence", text: "同一来源的第二条证据。", relevance: 0.8 }),
    candidate({ key: "duplicate", sourceKey: "paper-b", kind: "summary_retrieval", text: "模型提高准确率和召回率。", relevance: 0.7 }),
    candidate({ key: "redundant", sourceKey: "paper-c", kind: "summary_retrieval", text: "模型提高准确率、召回率和准确度。", relevance: 0.1 })
  ];
  const packet = buildResearchContextPacket(candidates, {
    maxTokens: 1_000,
    maxItemsPerSource: 1,
    redundancyWeight: 0.8,
    minimumMmrScore: -0.2
  });
  assert.deepEqual(packet.selected.map((item) => item.key), ["rule", "a1", "input"]);
  assert.deepEqual(new Map(packet.dropped.map((item) => [item.key, item.reason])), new Map([
    ["a2", "source_cap"],
    ["duplicate", "duplicate"],
    ["redundant", "redundant"]
  ]));
  assert.equal(packet.coverage.selectedSourceCount, 3);
  assert.equal(packet.coverage.candidateSourceCount, 5);
});

test("必选 rule/current_input 超预算或超来源 cap 时明确失败而不静默丢弃", () => {
  const required = [
    candidate({ key: "rule", sourceKey: "same", kind: "rule", text: "固定规则。" }),
    candidate({ key: "input", sourceKey: "same", kind: "current_input", text: "当前问题。" })
  ];
  assert.throws(
    () => buildResearchContextPacket(required, { maxTokens: 1, maxItemsPerSource: 2 }),
    (error: unknown) => error instanceof ResearchContextPacketError && error.code === "required_budget_exceeded"
  );
  assert.throws(
    () => buildResearchContextPacket(required, { maxTokens: 100, maxItemsPerSource: 1 }),
    (error: unknown) => error instanceof ResearchContextPacketError && error.code === "required_source_cap_exceeded"
  );
});

test("必选候选与可选候选文本重复时保留必选身份", () => {
  const packet = buildResearchContextPacket([
    candidate({ key: "artifact", sourceKey: "draft", kind: "artifact", text: "完全相同的文本", relevance: 1 }),
    candidate({ key: "input", sourceKey: "user", kind: "current_input", text: "完全相同的文本", relevance: 0 })
  ], { maxTokens: 100, maxItemsPerSource: 1 });
  assert.deepEqual(packet.selected.map((item) => item.key), ["input"]);
  assert.deepEqual(packet.dropped.map((item) => [item.key, item.reason]), [["artifact", "duplicate"]]);
});

test("候选和预算契约拒绝未知字段、重复 key 与无效参数", () => {
  const base = candidate({ key: "input", sourceKey: "user", kind: "current_input", text: "问题" });
  assert.throws(
    () => buildResearchContextPacket([{ ...base, unknown: true }], { maxTokens: 100, maxItemsPerSource: 1 }),
    (error: unknown) => error instanceof ResearchContextPacketError && error.code === "invalid_candidate"
  );
  assert.throws(
    () => buildResearchContextPacket([base, base], { maxTokens: 100, maxItemsPerSource: 1 }),
    (error: unknown) => error instanceof ResearchContextPacketError && error.code === "duplicate_key"
  );
  assert.throws(
    () => buildResearchContextPacket([], { maxTokens: 0, maxItemsPerSource: 1 }),
    (error: unknown) => error instanceof ResearchContextPacketError && error.code === "invalid_budget"
  );
});
