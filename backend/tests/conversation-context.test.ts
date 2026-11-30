import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConversationQuestion, type ConversationTurn } from "../src/lib/conversation-context.ts";

const quantumHistory: ConversationTurn[] = [
  { role: "user", content: "量子计算流体力学是什么？" },
  { role: "assistant", content: "量子计算流体力学是用量子算法求解流体力学方程的新兴交叉方向。" }
];

test("详细讲一下会被解析为对上一主题的深入追问", () => {
  const result = resolveConversationQuestion("详细讲一下", quantumHistory);
  assert.equal(result.contextDependent, true);
  assert.equal(result.reason, "elaboration");
  assert.match(result.effectiveQuestion, /量子计算流体力学是什么/);
  assert.match(result.effectiveQuestion, /进一步详细/);
  assert.match(result.contextNote, /助手：量子计算流体力学/);
});

test("确认短句承接最近的实质主题而不是被当成新问题", () => {
  const history: ConversationTurn[] = [
    ...quantumHistory,
    { role: "user", content: "详细讲一下" },
    { role: "assistant", content: "你是想继续了解量子计算流体力学吗？" }
  ];
  const result = resolveConversationQuestion("是的", history);
  assert.equal(result.reason, "affirmation");
  assert.match(result.effectiveQuestion, /量子计算流体力学是什么/);
  assert.match(result.effectiveQuestion, /不要再次询问主题/);
});

test("带指代的短追问继承主题，独立问题保持原样", () => {
  const reference = resolveConversationQuestion("它目前有哪些局限？", quantumHistory);
  assert.equal(reference.reason, "reference");
  assert.match(reference.effectiveQuestion, /量子计算流体力学/);
  assert.match(reference.effectiveQuestion, /有哪些局限/);

  const standalone = resolveConversationQuestion("有限元方法有哪些优点？", quantumHistory);
  assert.deepEqual(standalone, {
    effectiveQuestion: "有限元方法有哪些优点？",
    contextDependent: false,
    reason: "standalone",
    contextNote: ""
  });
});

test("句中代词和该模型类追问继承原主题，避免泛词检索漂移", () => {
  const history: ConversationTurn[] = [
    { role: "user", content: "讲一下具身智能领域的world action model" },
    { role: "assistant", content: "World Action Model 联合建模未来状态与动作。" }
  ];
  for (const followUp of ["详细调研一下他的技术演进", "请分析该模型的架构", "其主要局限是什么？"]) {
    const result = resolveConversationQuestion(followUp, history);
    assert.equal(result.reason, "reference", followUp);
    assert.match(result.effectiveQuestion, /具身智能领域的world action model/i);
    assert.match(result.effectiveQuestion, new RegExp(followUp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  const standalone = resolveConversationQuestion("其他世界模型有哪些？", history);
  assert.equal(standalone.reason, "standalone");
});

test("质疑上一回答时回到原始主题复查，不把错误年份当成新主题", () => {
  const history: ConversationTurn[] = [
    { role: "user", content: "qwen现在最先进的模型是什么" },
    { role: "assistant", content: "Qwen3.7-Max 于 2226 年发布。" },
    { role: "user", content: "2226年你是不是说错了" },
    { role: "assistant", content: "确定是2226年。" }
  ];
  const result = resolveConversationQuestion("你确定吗，可是今年是2026年啊", history);
  assert.equal(result.reason, "correction");
  assert.match(result.effectiveQuestion, /^qwen现在最先进的模型是什么/);
  assert.match(result.effectiveQuestion, /必须丢弃上一轮结论并重新核验/);
  assert.doesNotMatch(result.contextNote, /确定是2226年/);
});
