import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { resolveConversationQuestion, type ConversationTurn } from "../src/lib/conversation-context.ts";
import { requiresFreshSources, requiresResearchSources, selectAuthoritativeFreshEvidence, type FreshEvidenceCandidate } from "../src/lib/freshness.ts";
import { validateHarnessOutput } from "../src/lib/harness-output.ts";

interface BenchmarkCase {
  id: string;
  question: string;
  expectedPolicy?: "fresh_sources" | "research_sources";
  topic?: string;
  candidateAnswer?: string;
  freshEvidenceCount?: number;
  sourceCandidates?: FreshEvidenceCandidate[];
  expect: {
    action?: "pass" | "sanitize" | "replace";
    anyOf?: string[];
    noneOf?: string[];
    validationCode?: string;
    authoritativeCount?: number;
    resolvedReason?: "correction" | "reference";
  };
}

const cases = readFileSync(new URL("../samples/eval/agent-resilience.jsonl", import.meta.url), "utf8")
  .split("\n").filter(Boolean).map((line) => JSON.parse(line) as BenchmarkCase);

for (const item of cases) {
  test(`智能体韧性基准 ${item.id}`, () => {
    if (item.expectedPolicy === "fresh_sources") {
      assert.equal(requiresFreshSources(item.question), true, "时效问题必须绕过模型静态记忆");
    }
    if (item.expectedPolicy === "research_sources") {
      assert.equal(requiresResearchSources(item.question), true, "调研问题必须进入一手研究来源路径");
    }

    let correctionRequested = false;
    let evidenceQuestion = item.question;
    if (item.topic) {
      const priorTurns: ConversationTurn[] = [
        { role: "user", content: item.topic },
        { role: "assistant", content: "上一轮未经核验的回答。" }
      ];
      const resolved = resolveConversationQuestion(item.question, priorTurns);
      assert.equal(resolved.reason, item.expect.resolvedReason ?? "correction");
      assert.match(resolved.effectiveQuestion, new RegExp(item.topic.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      correctionRequested = resolved.reason === "correction";
      evidenceQuestion = resolved.effectiveQuestion;
    }

    if (item.sourceCandidates) {
      const selected = selectAuthoritativeFreshEvidence(evidenceQuestion, item.sourceCandidates);
      assert.equal(selected.length, item.expect.authoritativeCount);
    }

    if (item.candidateAnswer !== undefined) {
      const result = validateHarnessOutput({
        answer: item.candidateAnswer,
        citations: [],
        requireFreshEvidence: item.expectedPolicy === "fresh_sources" || correctionRequested,
        freshEvidenceCount: item.freshEvidenceCount,
        requireResearchEvidence: item.expectedPolicy === "research_sources",
        researchEvidenceCount: item.expectedPolicy === "research_sources" ? 0 : undefined,
        correctionRequested,
        currentYear: 2026
      });
      if (item.expect.action) assert.equal(result.action, item.expect.action);
      for (const text of item.expect.anyOf ?? []) assert.match(result.answer, new RegExp(text));
      for (const text of item.expect.noneOf ?? []) assert.doesNotMatch(result.answer, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      if (item.expect.validationCode) assert.match(result.validationCode, new RegExp(item.expect.validationCode));
    }
  });
}

test("韧性基准覆盖至少五类且每条 id 唯一", () => {
  assert.ok(cases.length >= 12);
  assert.equal(new Set(cases.map((item) => item.id)).size, cases.length);
});
