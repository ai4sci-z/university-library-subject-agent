import assert from "node:assert/strict";
import test from "node:test";
import { buildDeepSeekJsonMessages, DeepSeekJsonOutputError, deepSeekJsonResponseFormat, parseDeepSeekJsonOutput } from "../src/lib/deepseek-json-output.js";
import { researchPlanSchema } from "../src/lib/research-plan-contract.js";

const examplePlan = {
  schemaVersion: 1,
  objective: "形成综述",
  constraints: [],
  deliverables: [{ key: "result", title: "综述", kind: "chat_text", description: "对话框文本" }],
  sourceRequirements: [],
  budget: { maxTokens: 2_000, maxCostMicros: 100_000, maxWallTimeMs: 120_000, maxToolCalls: 2, maxConcurrency: 1 },
  successCriteria: ["结论可核验"],
  nodes: [{ key: "result", title: "形成综述", kind: "draft", dependsOn: [], instructions: "依据证据写作", requiresUserApproval: true, sourceRequirements: [], budget: { maxTokens: 2_000, maxWallTimeMs: 120_000, maxToolCalls: 2 } }]
};

test("DeepSeek JSON 消息明确包含 json、结构约束和合法示例", () => {
  const messages = buildDeepSeekJsonMessages({ task: "为研究任务生成计划", schemaDescription: "必须符合 research-plan.v1", example: examplePlan });
  assert.equal(messages.length, 2);
  assert.match(messages.map((item) => item.content).join("\n"), /json/i);
  assert.match(messages[1]!.content, /research-plan\.v1/);
  assert.match(messages[1]!.content, /"schemaVersion":1/);
  assert.deepEqual(deepSeekJsonResponseFormat(), { type: "json_object" });
});

test("合法研究计划 JSON 通过本地 Schema，模型外文本不参与解析", () => {
  const parsed = parseDeepSeekJsonOutput({ content: JSON.stringify(examplePlan), finishReason: "stop", schema: researchPlanSchema });
  assert.equal(parsed.objective, "形成综述");
});

test("空输出、截断、非法 JSON 和 Schema 漂移均分类失败且不回显正文", () => {
  const cases = [
    { content: "", finishReason: "stop", code: "empty_content" },
    { content: JSON.stringify(examplePlan), finishReason: "length", code: "truncated" },
    { content: "{not-json}", finishReason: "stop", code: "invalid_json" },
    { content: JSON.stringify({ schemaVersion: 1 }), finishReason: "stop", code: "schema_invalid" }
  ] as const;
  for (const item of cases) {
    assert.throws(() => parseDeepSeekJsonOutput({ content: item.content, finishReason: item.finishReason, schema: researchPlanSchema }), (error: unknown) => {
      assert.ok(error instanceof DeepSeekJsonOutputError);
      assert.equal(error.code, item.code);
      if (item.content) assert.equal(error.message.includes(item.content), false);
      return true;
    });
  }
});
