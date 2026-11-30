import assert from "node:assert/strict";
import { test } from "node:test";
import {
  advanceAgentState,
  composeAgentAnswer,
  composeFrozenResearchAnswer,
  evaluateAgentHardStop,
  hashStructured,
  nextAgentAction,
  parseAgentRecoveryMaxConcurrency,
  selectRecoverableAgentRunIds
} from "../src/lib/agent-loop.ts";
import { READ_ONLY_AGENT_TOOLS, toolSchemas, toolSideEffect } from "../src/lib/agent-tools.ts";
import { initialAgentState, type StoredToolSummary } from "../src/lib/agent-run-store.ts";

const run = {
  goal: "推荐人工智能领域期刊",
  subject: "工学",
  currentStep: 0,
  maxSteps: 6,
  toolCallCount: 0,
  maxToolCalls: 4
};
const limits = { wallTimeMs: 90_000, repeatLimit: 2, noProgressLimit: 2 };

test("动作哈希忽略对象键顺序与多余空白", () => {
  assert.equal(
    hashStructured({ tool: "journals", args: { subject: "工学", query: "  人工智能   期刊 " } }),
    hashStructured({ args: { query: "人工智能 期刊", subject: "工学" }, tool: "journals" })
  );
});
test("状态机逐个选择只读工具，耗尽后进入 finish", () => {
  const state = initialAgentState(["journals", "resources"]);
  assert.deepEqual(nextAgentAction(run, state), {
    type: "tool", name: "journals", args: { query: run.goal, subject: "工学" }
  });
  assert.equal(nextAgentAction(run, { ...state, nextToolIndex: 2 }).type, "finish");
});

test("六类硬熔断按确定性规则触发", () => {
  const state = initialAgentState(["journals"], 1_000);
  const action = nextAgentAction(run, state);
  const actionHash = hashStructured(action);
  assert.equal(evaluateAgentHardStop({ run, state, action, actionHash, nowMs: 91_001, limits }), "wall_time");
  assert.equal(evaluateAgentHardStop({ run: { ...run, currentStep: 6 }, state, action, actionHash, nowMs: 1_001, limits }), "max_steps");
  assert.equal(evaluateAgentHardStop({ run: { ...run, toolCallCount: 4 }, state, action, actionHash, nowMs: 1_001, limits }), "max_tool_calls");
  assert.equal(evaluateAgentHardStop({ run, state: { ...state, actionHashes: [actionHash] }, action, actionHash, nowMs: 1_001, limits }), "repeated_action");
  assert.equal(evaluateAgentHardStop({ run, state: { ...state, noProgressCount: 2 }, action, actionHash, nowMs: 1_001, limits }), "no_progress");
  assert.equal(evaluateAgentHardStop({ run, state, action, actionHash, nowMs: 1_001, limits }), null);
});

test("进展只接受未见过的非空结果，连续空结果累加无进展", () => {
  const state = initialAgentState(["journals", "resources"]);
  const useful: StoredToolSummary = {
    tool: "journals", label: "期刊导航库", lines: ["期刊 A"], citations: [], informationHash: "a".repeat(64)
  };
  const first = advanceAgentState(state, "1".repeat(64), useful);
  assert.equal(first.noProgressCount, 0);
  assert.equal(first.nextToolIndex, 1);
  const duplicate = advanceAgentState(first, "2".repeat(64), useful);
  assert.equal(duplicate.noProgressCount, 1);
  const empty = advanceAgentState(duplicate, "3".repeat(64), { ...useful, lines: [], informationHash: "b".repeat(64) });
  assert.equal(empty.noProgressCount, 2);
});

test("终稿只拼接已验证工具摘要且无结果时明确不编造", () => {
  assert.match(composeAgentAnswer("未知主题", []), /没有.*找到|未编造/);
  const answer = composeAgentAnswer("期刊", [{
    tool: "journals", label: "期刊导航库", lines: ["《测试学报》"], citations: [], informationHash: "a".repeat(64)
  }]);
  assert.match(answer, /### 期刊导航库/);
  assert.match(answer, /《测试学报》/);
});

test("科研终稿保留冻结章节并只引用绑定来源快照", () => {
  const answer = composeFrozenResearchAnswer(
    "为引言补写一句有来源、可复核的研究目的",
    [{ heading: "引言", content: "原始引言不会被覆盖。", sortOrder: 0 }],
    [{ title: "A reproducible source", doi: "10.1000/test", provider: "Crossref", contentHash: "a".repeat(64) }]
  );
  assert.match(answer, /^原始引言不会被覆盖。/);
  assert.match(answer, /为引言补写一句有来源、可复核的研究目的/);
  assert.match(answer, /A reproducible source/);
  assert.match(answer, /10\.1000\/test/);
  assert.match(answer, /快照 a{12}/);
});

test("工具注册表为每个公开工具声明规范副作用且只读白名单完整", () => {
  const schemaNames = toolSchemas().map((schema) => schema.function.name).sort();
  assert.deepEqual([...READ_ONLY_AGENT_TOOLS].sort(), schemaNames);
  for (const name of schemaNames) assert.equal(toolSideEffect(name), "read");
  assert.equal(toolSideEffect("unknown-tool"), null);
});

test("恢复并发配置仅接受正安全整数", () => {
  assert.equal(parseAgentRecoveryMaxConcurrency("8"), 8);
  for (const invalid of [undefined, "", "0", "-1", "1.5", "Infinity", "not-a-number"]) {
    assert.equal(parseAgentRecoveryMaxConcurrency(invalid), 4);
  }
});

test("恢复扫描只填充剩余槽位并跳过活动项与重复项", () => {
  assert.deepEqual(selectRecoverableAgentRunIds([1, 2, 2, 3, 4], new Set([1, 9]), 4), [2, 3]);
  assert.deepEqual(selectRecoverableAgentRunIds([1, 2], new Set([7, 8]), 2), []);
});
