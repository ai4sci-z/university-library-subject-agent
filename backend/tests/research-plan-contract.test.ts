import assert from "node:assert/strict";
import test from "node:test";
import {
  affectedResearchPlanNodes,
  applyResearchPlanNodeConstraint,
  buildResearchPlanImpactPreview,
  normalizeResearchPlanNodeConstraint,
  researchPlanExecutionBasisHashes,
  researchPlanNodeSpecHash,
  ResearchPlanContractError,
  validateResearchPlan
} from "../src/lib/research-plan-contract.js";

function fixture() {
  return {
    schemaVersion: 1 as const,
    objective: "基于可核验来源产出 3000 字综述 Word",
    constraints: ["不编造引文"],
    deliverables: [{ key: "review", title: "研究综述", kind: "word" as const, description: "可重开验收的 Word 文档" }],
    sourceRequirements: ["至少 10 篇同行评议论文"],
    budget: { maxTokens: 18_000, maxCostMicros: 2_000_000, maxWallTimeMs: 1_800_000, maxToolCalls: 20, maxConcurrency: 2 },
    successCriteria: ["每条事实性主张可回到来源"],
    nodes: [
      { key: "scope", title: "确认范围", kind: "clarify" as const, dependsOn: [], instructions: "确认时间与主题边界", requiresUserApproval: true, sourceRequirements: [], budget: { maxTokens: 1_000, maxWallTimeMs: 120_000, maxToolCalls: 1 } },
      { key: "retrieve", title: "检索证据", kind: "retrieve" as const, dependsOn: ["scope"], instructions: "只取可核验来源", requiresUserApproval: false, sourceRequirements: ["同行评议论文"], budget: { maxTokens: 4_000, maxWallTimeMs: 480_000, maxToolCalls: 10 } },
      { key: "draft", title: "形成草稿", kind: "draft" as const, dependsOn: ["retrieve"], instructions: "形成带引文草稿", requiresUserApproval: false, sourceRequirements: [], budget: { maxTokens: 8_000, maxWallTimeMs: 600_000, maxToolCalls: 4 } },
      { key: "review", title: "证据审阅", kind: "review" as const, dependsOn: ["draft"], instructions: "核对主张与证据", requiresUserApproval: true, sourceRequirements: [], budget: { maxTokens: 4_000, maxWallTimeMs: 300_000, maxToolCalls: 3 } }
    ]
  };
}

function forkJoinFixture() {
  const plan = fixture();
  plan.budget.maxTokens = 24_000;
  plan.budget.maxWallTimeMs = 2_400_000;
  plan.budget.maxToolCalls = 30;
  plan.nodes = [
    plan.nodes[0]!,
    plan.nodes[1]!,
    {
      key: "analysis", title: "证据分析", kind: "analyze" as const, dependsOn: ["retrieve"],
      instructions: "比较证据分歧", requiresUserApproval: false, sourceRequirements: [],
      budget: { maxTokens: 3_000, maxWallTimeMs: 300_000, maxToolCalls: 3 }
    },
    plan.nodes[2]!,
    { ...plan.nodes[3]!, dependsOn: ["analysis", "draft"] },
    {
      key: "appendix", title: "独立附录", kind: "export" as const, dependsOn: ["scope"],
      instructions: "导出术语表", requiresUserApproval: false, sourceRequirements: [],
      budget: { maxTokens: 1_000, maxWallTimeMs: 120_000, maxToolCalls: 1 }
    }
  ];
  return plan;
}

test("研究计划契约产生确定性拓扑顺序和内容哈希", () => {
  const first = validateResearchPlan(fixture());
  const reordered = { ...fixture(), constraints: ["不编造引文"] };
  const second = validateResearchPlan(reordered);
  assert.deepEqual(first.topologicalOrder, ["scope", "retrieve", "draft", "review"]);
  assert.equal(first.contentHash, second.contentHash);
  assert.match(first.contentHash, /^[a-f0-9]{64}$/);
});

test("未知依赖、自依赖、重复键和循环依赖均被阻断", () => {
  for (const mutate of [
    (plan: ReturnType<typeof fixture>) => { plan.nodes[1]!.dependsOn = ["missing"]; },
    (plan: ReturnType<typeof fixture>) => { plan.nodes[1]!.dependsOn = ["retrieve"]; },
    (plan: ReturnType<typeof fixture>) => { plan.nodes[1]!.key = "scope"; },
    (plan: ReturnType<typeof fixture>) => { plan.nodes[0]!.dependsOn = ["review"]; }
  ]) {
    const plan = fixture(); mutate(plan);
    assert.throws(() => validateResearchPlan(plan), ResearchPlanContractError);
  }
});

test("节点预算总和不能突破计划硬预算", () => {
  const plan = fixture();
  plan.budget.maxTokens = 1_000;
  assert.throws(() => validateResearchPlan(plan), (error: unknown) => error instanceof ResearchPlanContractError && error.code === "budget_exceeded");
});

test("研究计划契约拒绝顶层和嵌套对象的未知字段", () => {
  assert.throws(() => validateResearchPlan({ ...fixture(), unknown: true }), ResearchPlanContractError);
  const nested = fixture() as ReturnType<typeof fixture> & { nodes: Array<ReturnType<typeof fixture>["nodes"][number] & { unknown?: boolean }> };
  nested.nodes[0]!.unknown = true;
  assert.throws(() => validateResearchPlan(nested), ResearchPlanContractError);
});

test("用户修改节点只标记该节点及传递下游，不污染无关上游", () => {
  const { plan } = validateResearchPlan(fixture());
  assert.deepEqual(affectedResearchPlanNodes(plan, ["retrieve"]), ["retrieve", "draft", "review"]);
  assert.deepEqual(affectedResearchPlanNodes(plan, ["review"]), ["review"]);
  assert.throws(() => affectedResearchPlanNodes(plan, ["missing"]), ResearchPlanContractError);
});

test("运行中约束由服务端规范化并只追加到目标节点", () => {
  assert.equal(normalizeResearchPlanNodeConstraint("  不得\n补写  未核验年份　"), "不得 补写 未核验年份");
  const applied = applyResearchPlanNodeConstraint({
    plan: fixture(), targetNodeKey: "retrieve", constraint: "  不得\n补写  未核验年份　"
  });
  assert.equal(applied.changed, true);
  assert.equal(applied.normalizedConstraint, "不得 补写 未核验年份");
  assert.equal(
    applied.candidatePlan.nodes.find((node) => node.key === "retrieve")?.instructions,
    "只取可核验来源\n\n[运行中追加约束] 不得 补写 未核验年份"
  );
  assert.equal(applied.candidatePlan.nodes.find((node) => node.key === "scope")?.instructions, "确认时间与主题边界");
});

test("服务端从逐节点执行依据推导 retrieve 变化并传播到 fork/join，独立分支可复用", () => {
  const applied = applyResearchPlanNodeConstraint({
    plan: forkJoinFixture(), targetNodeKey: "retrieve", constraint: "仅使用已完成同行评议的全文证据"
  });
  assert.deepEqual(applied.preview.directChanged, ["retrieve"]);
  assert.deepEqual(applied.preview.affected, ["retrieve", "analysis", "draft", "review"]);
  assert.deepEqual(applied.preview.reusable, ["scope", "appendix"]);
  assert.match(applied.preview.impactHash, /^[a-f0-9]{64}$/);
  for (const node of applied.preview.nodes) {
    assert.equal(node.affected, applied.preview.affected.includes(node.key));
    assert.equal(node.reusable, !node.affected);
    assert.match(node.baseNodeSpecHash, /^[a-f0-9]{64}$/);
    assert.match(node.candidateNodeSpecHash, /^[a-f0-9]{64}$/);
    assert.match(node.baseExecutionBasisHash, /^[a-f0-9]{64}$/);
    assert.match(node.candidateExecutionBasisHash, /^[a-f0-9]{64}$/);
  }
});

test("叶节点约束只影响自身，逐节点 spec 与 execution basis hash 保持稳定", () => {
  const base = validateResearchPlan(forkJoinFixture()).plan;
  const firstBasis = researchPlanExecutionBasisHashes(base);
  const secondBasis = researchPlanExecutionBasisHashes(validateResearchPlan(forkJoinFixture()).plan);
  assert.deepEqual(firstBasis, secondBasis);
  assert.equal(researchPlanNodeSpecHash(base.nodes[0]!), researchPlanNodeSpecHash(validateResearchPlan(forkJoinFixture()).plan.nodes[0]!));

  const applied = applyResearchPlanNodeConstraint({ plan: base, targetNodeKey: "appendix", constraint: "保留术语原文" });
  assert.deepEqual(applied.preview.directChanged, ["appendix"]);
  assert.deepEqual(applied.preview.affected, ["appendix"]);
  assert.deepEqual(applied.preview.reusable, ["scope", "retrieve", "analysis", "draft", "review"]);
});

test("重复追加同一规范化约束是稳定 no-op，不制造新影响集", () => {
  const first = applyResearchPlanNodeConstraint({ plan: fixture(), targetNodeKey: "draft", constraint: "  保留反方证据  " });
  const repeated = applyResearchPlanNodeConstraint({
    plan: first.candidatePlan, targetNodeKey: "draft", constraint: "保留反方证据"
  });
  assert.equal(repeated.changed, false);
  assert.deepEqual(repeated.preview.directChanged, []);
  assert.deepEqual(repeated.preview.affected, []);
  assert.deepEqual(repeated.preview.reusable, ["scope", "retrieve", "draft", "review"]);
  assert.equal(repeated.preview.basePlanHash, repeated.preview.candidatePlanHash);

  const replay = applyResearchPlanNodeConstraint({ plan: fixture(), targetNodeKey: "draft", constraint: "保留反方证据" });
  assert.equal(first.preview.impactHash, replay.preview.impactHash);
  assert.equal(first.preview.candidatePlanHash, replay.preview.candidatePlanHash);
});

test("未知节点、空约束、超长约束与 instructions 容量越界均 fail closed", () => {
  for (const input of [
    { plan: fixture(), targetNodeKey: "missing", constraint: "有效约束" },
    { plan: fixture(), targetNodeKey: "draft", constraint: "   " },
    { plan: fixture(), targetNodeKey: "draft", constraint: "甲".repeat(501) }
  ]) {
    assert.throws(() => applyResearchPlanNodeConstraint(input), ResearchPlanContractError);
  }
  const full = fixture();
  full.nodes[2]!.instructions = "甲".repeat(3_990);
  assert.throws(
    () => applyResearchPlanNodeConstraint({ plan: full, targetNodeKey: "draft", constraint: "无法容纳的约束" }),
    (error: unknown) => error instanceof ResearchPlanContractError && error.code === "invalid_constraint"
  );
});

test("影响预览拒绝客户端借候选计划修改顶层、预算、非目标节点、拓扑或循环", () => {
  const applied = applyResearchPlanNodeConstraint({ plan: fixture(), targetNodeKey: "draft", constraint: "保留反方证据" });
  const unsupportedCandidates = [
    { ...applied.candidatePlan, objective: "被客户端替换的目标" },
    { ...applied.candidatePlan, budget: { ...applied.candidatePlan.budget, maxTokens: 20_000 } },
    {
      ...applied.candidatePlan,
      nodes: applied.candidatePlan.nodes.map((node) => node.key === "scope" ? { ...node, instructions: "被客户端修改" } : node)
    },
    {
      ...applied.candidatePlan,
      nodes: applied.candidatePlan.nodes.map((node) => node.key === "draft" ? { ...node, budget: { ...node.budget, maxTokens: 9_000 } } : node)
    },
    {
      ...applied.candidatePlan,
      nodes: applied.candidatePlan.nodes.map((node) => node.key === "draft" ? { ...node, dependsOn: ["scope"] } : node)
    }
  ];
  for (const candidatePlan of unsupportedCandidates) {
    assert.throws(
      () => buildResearchPlanImpactPreview({ basePlan: fixture(), candidatePlan, targetNodeKey: "draft" }),
      (error: unknown) => error instanceof ResearchPlanContractError && error.code === "unsupported_change"
    );
  }

  const cyclic = applied.candidatePlan;
  cyclic.nodes = cyclic.nodes.map((node) => node.key === "scope" ? { ...node, dependsOn: ["review"] } : node);
  assert.throws(
    () => buildResearchPlanImpactPreview({ basePlan: fixture(), candidatePlan: cyclic, targetNodeKey: "draft" }),
    (error: unknown) => error instanceof ResearchPlanContractError && error.code === "cycle"
  );
});
