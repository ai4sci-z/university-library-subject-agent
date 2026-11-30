import assert from "node:assert/strict";
import test from "node:test";
import {
  applyResearchPlanGlobalConstraint,
  applyResearchPlanNodeConstraint,
  buildResearchPlanImpactPreview,
  researchPlanExecutionBasisHashes,
  researchPlanSchema,
  ResearchPlanContractError,
  validateResearchPlan,
  type ResearchPlan,
  type ResearchPlanImpactPreviewInput
} from "../src/lib/research-plan-contract.js";

function fixture(): ResearchPlan {
  const graph: Array<[string, string[]]> = [
    ["scope", []], ["retrieve", ["scope"]], ["analysis", ["retrieve"]],
    ["draft", ["retrieve"]], ["review", ["analysis", "draft"]], ["appendix", []]
  ];
  return {
    schemaVersion: 1,
    objective: "Produce an evidence-based review.",
    constraints: ["Cite verified sources."],
    deliverables: [{ key: "report", title: "Review", kind: "word", description: "A cited review." }],
    sourceRequirements: ["Peer-reviewed sources."],
    budget: { maxTokens: 1000, maxCostMicros: 10000, maxWallTimeMs: 10000, maxToolCalls: 10, maxConcurrency: 2 },
    successCriteria: ["Every claim has evidence."],
    nodes: graph.map(([key, dependsOn]) => ({
      key, title: key, kind: "analyze", dependsOn, instructions: `Execute ${key}.`,
      requiresUserApproval: false, sourceRequirements: [],
      budget: { maxTokens: 100, maxWallTimeMs: 1000, maxToolCalls: 1 }
    }))
  };
}

// Captured from the unmodified ae0c2f6 contract, including a node edit and its no-op replay.
const legacyBasis = {
  appendix: "f9ac619da8e6aaed4e6fa1567c1d70b652db5f2de1b0480b8b10e77f91c2d9f7",
  scope: "9c3fc16b2b0baeccf09e08477f3a7445ffc4b7c06b9ff0c9226246791a1bd4f1",
  retrieve: "5a7c20ddbab7515be0677f01b2e4319d0ae432abc7ab19a8c47620361b580b62",
  analysis: "bc62cd86930f3392f60362fe6b7e6a9181f217391afe7e66b9db3132a2eb6f0a",
  draft: "06aff4e2ad4d5c7f290b896034f46966af84e403af1c86ec058a4447282ab02e",
  review: "d003381e274d7f2ce4be3132a4de6ba0ec035fb317226a2a983866019b40f8e3"
};
const allKeys = ["appendix", "scope", "retrieve", "analysis", "draft", "review"];

function contractError(code: ResearchPlanContractError["code"]) {
  return (error: unknown) => error instanceof ResearchPlanContractError && error.code === code;
}

function globalPreview(basePlan: unknown, candidatePlan: unknown) {
  return buildResearchPlanImpactPreview({ basePlan, candidatePlan, scope: "plan", targetNodeKey: null });
}

function freezeDeep(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const item of Object.values(value)) freezeDeep(item);
  Object.freeze(value);
}

test("legacy JSON, content hash and every execution basis retain their fixed baseline values", () => {
  const plan = fixture();
  const validated = validateResearchPlan(plan);
  assert.equal(JSON.stringify(validated.plan), JSON.stringify(plan));
  assert.equal(Object.hasOwn(validated.plan, "executionBasisVersion"), false);
  assert.equal(validated.contentHash, "385905b8b0a4c3f112ba2862d29e0c82a178f0eb97aa34fc10e78e9f49c44770");
  assert.deepEqual(researchPlanExecutionBasisHashes(validated.plan), legacyBasis);

  const withDefaults = structuredClone(plan);
  Reflect.deleteProperty(withDefaults, "constraints");
  Reflect.deleteProperty(withDefaults, "sourceRequirements");
  assert.equal(Object.hasOwn(validateResearchPlan(withDefaults).plan, "executionBasisVersion"), false);
});

test("legacy node edit and no-op keep their fixed hashes and preview field shape", () => {
  const applied = applyResearchPlanNodeConstraint({ plan: fixture(), targetNodeKey: "draft", constraint: "Retain counterevidence." });
  assert.equal(applied.preview.candidatePlanHash, "7929f02e3454b7959c8e2d6595bf8b2acd8da30e211fa7896ed5f139fac8ad7c");
  assert.equal(applied.preview.impactHash, "f23d1d46e695c71740283b84a228664278b41890be1967e66d5d5b0dcece01f9");
  assert.deepEqual(Object.keys(applied.preview), [
    "schemaVersion", "targetNodeKey", "basePlanHash", "candidatePlanHash", "directChanged", "affected", "reusable", "nodes", "impactHash"
  ]);
  assert.deepEqual(researchPlanExecutionBasisHashes(applied.candidatePlan), {
    ...legacyBasis,
    draft: "dad114d68d42d0be565be2a4d198aa093364400dcd96eccf82f8e155d060c209",
    review: "189823f372e358390d31d07783d9ec7c0bf406bfd71b1026cad121a13d8c395a"
  });
  const repeated = applyResearchPlanNodeConstraint({ plan: applied.candidatePlan, targetNodeKey: "draft", constraint: "Retain counterevidence." });
  assert.equal(repeated.changed, false);
  assert.equal(repeated.preview.impactHash, "7967da2238fc051c772e6097ee588793c50997ec20dd0825aefc0428596c9f46");
  assert.equal(Object.hasOwn(repeated.preview, "scope"), false);
});

test("the execution basis marker accepts only optional literal 2", () => {
  assert.equal(researchPlanSchema.parse({ ...fixture(), executionBasisVersion: 2 }).executionBasisVersion, 2);
  for (const executionBasisVersion of [0, 1, 3, "2", null, true]) {
    assert.throws(() => validateResearchPlan({ ...fixture(), executionBasisVersion }), contractError("invalid_schema"));
  }
});

test("global append normalizes one constraint, upgrades the marker and directly affects the entire graph", () => {
  const base = fixture();
  const applied = applyResearchPlanGlobalConstraint({ plan: base, constraint: " \uff2b\uff45\uff45\uff50\u3000all\n\t evidence. " });
  assert.equal(applied.changed, true);
  assert.equal(applied.normalizedConstraint, "Keep all evidence.");
  assert.equal(applied.targetNodeKey, null);
  assert.equal(applied.preview.targetNodeKey, null);
  assert.equal(applied.preview.scope, "plan");
  assert.deepEqual(applied.candidatePlan, { ...base, constraints: [...base.constraints, "Keep all evidence."], executionBasisVersion: 2 });
  assert.deepEqual(applied.preview.directChanged, allKeys);
  assert.deepEqual(applied.preview.affected, allKeys);
  assert.deepEqual(applied.preview.reusable, []);
  assert.equal(applied.preview.basePlanHash, validateResearchPlan(base).contentHash);
  assert.equal(applied.preview.candidatePlanHash, validateResearchPlan(applied.candidatePlan).contentHash);
  for (const node of applied.preview.nodes) {
    assert.equal(node.baseNodeSpecHash, node.candidateNodeSpecHash);
    assert.notEqual(node.baseExecutionBasisHash, node.candidateExecutionBasisHash);
    assert.equal(node.directChanged, true);
    assert.equal(node.affected, true);
    assert.equal(node.reusable, false);
  }
});

test("a second global append on v2 again affects roots, branches and joins", () => {
  const first = applyResearchPlanGlobalConstraint({ plan: fixture(), constraint: "Keep all evidence." });
  const second = applyResearchPlanGlobalConstraint({ plan: first.candidatePlan, constraint: "Report uncertainty." });
  assert.equal(second.candidatePlan.executionBasisVersion, 2);
  assert.deepEqual(second.candidatePlan.constraints, ["Cite verified sources.", "Keep all evidence.", "Report uncertainty."]);
  assert.deepEqual(second.preview.directChanged, allKeys);
  assert.deepEqual(second.preview.affected, allKeys);
  assert.deepEqual(second.preview.reusable, []);
});

for (const executionBasisVersion of [undefined, 2] as const) {
  test(`normalized duplicates preserve the entire ${executionBasisVersion ?? "legacy"} plan and marker`, () => {
    const input = fixture();
    if (executionBasisVersion !== undefined) input.executionBasisVersion = executionBasisVersion;
    input.constraints = ["\uff2b\uff45\uff45\uff50\u3000all\t evidence.", "Keep   all evidence."];
    const base = validateResearchPlan(input).plan;
    const before = JSON.stringify(base);
    freezeDeep(base);
    const applied = applyResearchPlanGlobalConstraint({ plan: base, constraint: "\nKeep   all evidence.\t" });
    assert.equal(applied.changed, false);
    assert.equal(applied.normalizedConstraint, "Keep all evidence.");
    assert.equal(JSON.stringify(applied.candidatePlan), before);
    assert.equal(JSON.stringify(base), before);
    assert.equal(Object.hasOwn(applied.candidatePlan, "executionBasisVersion"), executionBasisVersion === 2);
    assert.equal(applied.preview.basePlanHash, applied.preview.candidatePlanHash);
    assert.deepEqual(applied.preview.directChanged, []);
    assert.deepEqual(applied.preview.affected, []);
    assert.deepEqual(applied.preview.reusable, allKeys);
    assert.deepEqual(researchPlanExecutionBasisHashes(base), researchPlanExecutionBasisHashes(applied.candidatePlan));
    applied.candidatePlan.constraints.push("Candidate only.");
    assert.equal(JSON.stringify(base), before);
  });
}

test("global application and previews do not mutate or share nested data with their input", () => {
  const base = fixture();
  const before = JSON.stringify(base);
  freezeDeep(base);
  const applied = applyResearchPlanGlobalConstraint({ plan: base, constraint: "Keep all evidence." });
  const candidateBefore = JSON.stringify(applied.candidatePlan);
  const preview = globalPreview(base, applied.candidatePlan);
  assert.equal(JSON.stringify(base), before);
  assert.equal(JSON.stringify(applied.candidatePlan), candidateBefore);
  assert.deepEqual(preview, applied.preview);
  applied.candidatePlan.constraints[0] = "Candidate only.";
  applied.candidatePlan.deliverables[0]!.title = "Candidate title";
  applied.candidatePlan.sourceRequirements.push("Candidate sources.");
  applied.candidatePlan.successCriteria.push("Candidate criterion.");
  applied.candidatePlan.budget.maxTokens++;
  applied.candidatePlan.nodes[1]!.dependsOn.push("appendix");
  applied.candidatePlan.nodes[0]!.budget.maxTokens++;
  applied.candidatePlan.nodes[0]!.sourceRequirements.push("Candidate sources.");
  assert.equal(JSON.stringify(base), before);
  assert.deepEqual(preview, applied.preview);
});

test("constraint length is checked after NFKC and whitespace normalization", () => {
  for (const constraint of ["x", "x".repeat(500), ` \n${"x".repeat(500)}\t `]) {
    assert.equal(applyResearchPlanGlobalConstraint({ plan: fixture(), constraint }).changed, true);
  }
  for (const constraint of [undefined, null, 7, {}, [], "", " \n\t\u3000", "x".repeat(501), "\ufb03".repeat(167)]) {
    assert.throws(() => applyResearchPlanGlobalConstraint({ plan: fixture(), constraint }), contractError("invalid_constraint"));
  }
  const base = fixture();
  base.constraints = ["\ufb03".repeat(200)];
  assert.equal(applyResearchPlanGlobalConstraint({ plan: base, constraint: "Keep all evidence." }).changed, true);
});

test("30-constraint limit allows the last slot and duplicate no-ops but rejects a new 31st entry", () => {
  const base = fixture();
  base.constraints = Array.from({ length: 29 }, (_, index) => `Constraint ${index}.`);
  const applied = applyResearchPlanGlobalConstraint({ plan: base, constraint: "Last slot." });
  assert.equal(applied.candidatePlan.constraints.length, 30);
  assert.throws(() => applyResearchPlanGlobalConstraint({ plan: applied.candidatePlan, constraint: "Overflow." }), contractError("invalid_schema"));
  for (const full of [applied.candidatePlan, { ...base, constraints: [...base.constraints, "Last slot."] }]) {
    const repeated = applyResearchPlanGlobalConstraint({ plan: full, constraint: "  Last\nslot. " });
    assert.equal(repeated.changed, false);
    assert.deepEqual(repeated.candidatePlan, full);
  }
  assert.equal(base.constraints.length, 29);
});

test("global appends preserve exact hard budgets and still reject over-budget input", () => {
  const base = fixture();
  base.budget = { maxTokens: 600, maxCostMicros: 0, maxWallTimeMs: 6000, maxToolCalls: 6, maxConcurrency: 1 };
  const applied = applyResearchPlanGlobalConstraint({ plan: base, constraint: "Keep all evidence." });
  assert.deepEqual(applied.candidatePlan.budget, base.budget);
  for (const field of ["maxTokens", "maxWallTimeMs", "maxToolCalls"] as const) {
    const invalid = structuredClone(base);
    invalid.budget[field]--;
    assert.throws(() => applyResearchPlanGlobalConstraint({ plan: invalid, constraint: "Keep all evidence." }), contractError("budget_exceeded"));
    assert.throws(() => applyResearchPlanGlobalConstraint({ plan: invalid, constraint: base.constraints[0] }), contractError("budget_exceeded"));
  }
});

const contextChanges: Array<[string, (plan: ResearchPlan) => void]> = [
  ["objective", (plan) => { plan.objective = "A different review."; }],
  ["constraints", (plan) => { plan.constraints.push("Report uncertainty."); }],
  ["deliverables", (plan) => { plan.deliverables[0]!.description = "A revised deliverable."; }],
  ["source requirements", (plan) => { plan.sourceRequirements.push("Open full text."); }],
  ["success criteria", (plan) => { plan.successCriteria.push("Include limitations."); }],
  ...(["maxTokens", "maxCostMicros", "maxWallTimeMs", "maxToolCalls", "maxConcurrency"] as const)
    .map((field): [string, (plan: ResearchPlan) => void] => [`budget ${field}`, (plan) => { plan.budget[field]++; }])
];

for (const [label, mutate] of contextChanges) {
  test(`v2 binds global ${label} into every execution basis while legacy retains its old algorithm`, () => {
    const base = fixture();
    const changed = fixture();
    mutate(changed);
    assert.deepEqual(researchPlanExecutionBasisHashes(changed), legacyBasis);
    assert.notEqual(validateResearchPlan(changed).contentHash, validateResearchPlan(base).contentHash);
    const baseBasis = researchPlanExecutionBasisHashes({ ...base, executionBasisVersion: 2 });
    const candidateBasis = researchPlanExecutionBasisHashes({ ...changed, executionBasisVersion: 2 });
    for (const key of allKeys) assert.notEqual(candidateBasis[key], baseBasis[key], key);
  });
}

test("v2 basis is stable across object property and node array order", () => {
  const base = { ...fixture(), executionBasisVersion: 2 as const };
  const basis = researchPlanExecutionBasisHashes(base);
  const reordered = Object.fromEntries(Object.entries(base).reverse());
  reordered.nodes = [...base.nodes].reverse();
  assert.deepEqual(researchPlanExecutionBasisHashes(reordered), basis);
  const roundTrip = JSON.parse(JSON.stringify(base));
  assert.deepEqual(researchPlanExecutionBasisHashes(roundTrip), basis);
  for (const key of allKeys) assert.notEqual(basis[key], legacyBasis[key as keyof typeof legacyBasis]);
});

const forbiddenChanges: Array<[string, (plan: ResearchPlan) => void]> = [
  ...contextChanges.filter(([label]) => label !== "constraints"),
  ["objective trimming", (plan) => { plan.objective += " "; }],
  ["constraint replacement", (plan) => { plan.constraints[0] = "Rewritten existing constraint."; }],
  ["constraint removal", (plan) => { plan.constraints.shift(); }],
  ["constraint reordering", (plan) => { plan.constraints.reverse(); }],
  ["multiple appends", (plan) => { plan.constraints.push("Another constraint."); }],
  ["duplicate append", (plan) => { plan.constraints[1] = "Cite verified sources."; }],
  ["whitespace-normalized duplicate", (plan) => { plan.constraints[1] = "Cite\tverified sources."; }],
  ["unnormalized append", (plan) => { plan.constraints[1] = "Keep\tall evidence."; }],
  ["trimmed append", (plan) => { plan.constraints[1] = " Keep all evidence. "; }],
  ["NFKC append", (plan) => { plan.constraints[1] = "\uff2b\uff45\uff45\uff50 all evidence."; }],
  ["marker removal", (plan) => { delete plan.executionBasisVersion; }],
  ["node order", (plan) => { plan.nodes.reverse(); }],
  ["node deletion", (plan) => { plan.nodes.pop(); }],
  ["node addition", (plan) => { plan.nodes.push({ ...plan.nodes[5]!, key: "extra" }); }],
  ["node rename", (plan) => { plan.nodes[5]!.key = "renamed"; }],
  ["node title", (plan) => { plan.nodes[0]!.title = "Changed title"; }],
  ["node kind", (plan) => { plan.nodes[0]!.kind = "clarify"; }],
  ["node instructions", (plan) => { plan.nodes[0]!.instructions += " Changed."; }],
  ["node instructions trimming", (plan) => { plan.nodes[0]!.instructions += " "; }],
  ["node approval", (plan) => { plan.nodes[0]!.requiresUserApproval = true; }],
  ["node sources", (plan) => { plan.nodes[0]!.sourceRequirements.push("Other sources."); }],
  ["node budget", (plan) => { plan.nodes[0]!.budget.maxTokens++; }],
  ["topology", (plan) => { plan.nodes[3]!.dependsOn = ["scope"]; }]
];

for (const [label, mutate] of forbiddenChanges) {
  test(`global preview rejects injected ${label}`, () => {
    const base = fixture();
    const candidate = applyResearchPlanGlobalConstraint({ plan: base, constraint: "Keep all evidence." }).candidatePlan;
    mutate(candidate);
    assert.throws(() => globalPreview(base, candidate), contractError("unsupported_change"));
  });
}

test("global preview rejects marker-only changes, downgrade, unmarked appends and normalized duplicates", () => {
  const base = fixture();
  assert.throws(() => globalPreview(base, { ...base, executionBasisVersion: 2 }), contractError("unsupported_change"));
  assert.throws(() => globalPreview({ ...base, executionBasisVersion: 2 }, base), contractError("unsupported_change"));
  assert.throws(() => globalPreview(base, { ...base, constraints: [...base.constraints, "Keep all evidence."] }), contractError("unsupported_change"));
  base.constraints = ["Keep\tall evidence."];
  assert.throws(() => globalPreview(base, { ...base, constraints: [...base.constraints, "Keep all evidence."], executionBasisVersion: 2 }), contractError("unsupported_change"));
});

test("global preview enforces schema, topology and budget validation before constructing any impact", () => {
  const base = fixture();
  const candidate = applyResearchPlanGlobalConstraint({ plan: base, constraint: "Keep all evidence." }).candidatePlan;
  assert.throws(() => globalPreview(base, { ...candidate, unknown: true }), contractError("invalid_schema"));
  assert.throws(() => globalPreview(base, { ...candidate, executionBasisVersion: 3 }), contractError("invalid_schema"));
  assert.throws(() => globalPreview(base, { ...candidate, budget: { ...candidate.budget, maxConcurrency: 9 } }), contractError("invalid_schema"));
  assert.throws(() => globalPreview(base, { ...candidate, constraints: Array(31).fill("Constraint.") }), contractError("invalid_schema"));
  const cyclic = structuredClone(candidate);
  cyclic.nodes[0]!.dependsOn = ["review"];
  assert.throws(() => globalPreview(base, cyclic), contractError("cycle"));
  const overBudget = structuredClone(candidate);
  overBudget.budget.maxTokens = 599;
  assert.throws(() => globalPreview(base, overBudget), contractError("budget_exceeded"));
});

test("scope and target must form a valid pair even for an unchanged plan", () => {
  for (const target of [
    { scope: "plan", targetNodeKey: "draft" }, { scope: "node", targetNodeKey: null },
    { targetNodeKey: null }, { scope: "other", targetNodeKey: "draft" }, { scope: "plan" }
  ]) {
    const input = { basePlan: fixture(), candidatePlan: fixture(), ...target } as ResearchPlanImpactPreviewInput;
    assert.throws(() => buildResearchPlanImpactPreview(input), contractError("unsupported_change"));
  }
  const node = buildResearchPlanImpactPreview({ basePlan: fixture(), candidatePlan: fixture(), scope: "node", targetNodeKey: "draft" });
  assert.equal(Object.hasOwn(node, "scope"), false);
});

test("global impact hashes bind scope, old/new global context and normalized append deterministically", () => {
  const base = fixture();
  const first = applyResearchPlanGlobalConstraint({ plan: base, constraint: "Keep all evidence." });
  const replay = applyResearchPlanGlobalConstraint({ plan: JSON.parse(JSON.stringify(base)), constraint: "  Keep\nall evidence. " });
  assert.deepEqual(first.preview, replay.preview);
  const different = applyResearchPlanGlobalConstraint({ plan: base, constraint: "Report uncertainty." });
  assert.notEqual(first.preview.impactHash, different.preview.impactHash);
  const v2Base = { ...base, executionBasisVersion: 2 as const };
  const fromV2 = applyResearchPlanGlobalConstraint({ plan: v2Base, constraint: "Keep all evidence." });
  assert.equal(first.preview.candidatePlanHash, fromV2.preview.candidatePlanHash);
  assert.notEqual(first.preview.basePlanHash, fromV2.preview.basePlanHash);
  assert.notEqual(first.preview.impactHash, fromV2.preview.impactHash);
  const globalNoop = globalPreview(base, base);
  const nodeNoop = buildResearchPlanImpactPreview({ basePlan: base, candidatePlan: base, targetNodeKey: "draft" });
  assert.deepEqual(globalNoop.nodes, nodeNoop.nodes);
  assert.notEqual(globalNoop.impactHash, nodeNoop.impactHash);
});

test("node constraints after a global upgrade still reuse upstream and independent branches", () => {
  const base = applyResearchPlanGlobalConstraint({ plan: fixture(), constraint: "Keep all evidence." }).candidatePlan;
  const applied = applyResearchPlanNodeConstraint({ plan: base, targetNodeKey: "draft", constraint: "Retain counterevidence." });
  assert.deepEqual(applied.preview.directChanged, ["draft"]);
  assert.deepEqual(applied.preview.affected, ["draft", "review"]);
  assert.deepEqual(applied.preview.reusable, ["appendix", "scope", "retrieve", "analysis"]);
  assert.equal(applied.candidatePlan.executionBasisVersion, 2);
  assert.equal(Object.hasOwn(applied.preview, "scope"), false);
  for (const node of applied.preview.nodes) {
    assert.equal(node.affected, node.baseExecutionBasisHash !== node.candidateExecutionBasisHash);
    if (node.key === "review") assert.equal(node.baseNodeSpecHash, node.candidateNodeSpecHash);
  }
  const rootChange = applyResearchPlanNodeConstraint({ plan: base, targetNodeKey: "retrieve", constraint: "Open full text only." });
  assert.deepEqual(rootChange.preview.affected, ["retrieve", "analysis", "draft", "review"]);
  assert.deepEqual(rootChange.preview.reusable, ["appendix", "scope"]);
  const leafChange = applyResearchPlanNodeConstraint({ plan: base, targetNodeKey: "appendix", constraint: "Retain original terms." });
  assert.deepEqual(leafChange.preview.affected, ["appendix"]);
  const duplicate = applyResearchPlanNodeConstraint({ plan: applied.candidatePlan, targetNodeKey: "draft", constraint: "Retain counterevidence." });
  assert.equal(duplicate.changed, false);
  assert.deepEqual(duplicate.preview.affected, []);
  assert.deepEqual(duplicate.preview.reusable, allKeys);
});

test("node preview cannot change global context or the marker on a v2 plan", () => {
  const base = applyResearchPlanGlobalConstraint({ plan: fixture(), constraint: "Keep all evidence." }).candidatePlan;
  const applied = applyResearchPlanNodeConstraint({ plan: base, targetNodeKey: "draft", constraint: "Retain counterevidence." });
  for (const mutate of [
    (plan: ResearchPlan) => { delete plan.executionBasisVersion; },
    (plan: ResearchPlan) => { plan.constraints.push("Global injection."); },
    (plan: ResearchPlan) => { plan.budget.maxTokens++; }
  ]) {
    const candidate = structuredClone(applied.candidatePlan);
    mutate(candidate);
    assert.throws(() => buildResearchPlanImpactPreview({ basePlan: base, candidatePlan: candidate, targetNodeKey: "draft" }), contractError("unsupported_change"));
  }
});
