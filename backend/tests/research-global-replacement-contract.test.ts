import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  applyResearchPlanGlobalConstraint,
  applyResearchPlanNodeConstraint,
  buildResearchPlanGlobalReplacementPreview,
  buildResearchPlanImpactPreview,
  RESEARCH_PLAN_GLOBAL_REPLACEMENT_IMPACT_SCHEMA_VERSION,
  replaceResearchPlanGlobalConstraint,
  researchPlanExecutionBasisHashes,
  ResearchPlanContractError,
  validateResearchPlan,
  type ResearchPlan,
  type ResearchPlanGlobalReplacementApplication,
  type ResearchPlanGlobalReplacementImpactPreview,
  type ResearchPlanGlobalReplacementTarget,
  type ResearchPlanImpactPreview,
  type ResearchPlanImpactPreviewInput
} from "../src/lib/research-plan-contract.js";

// The same fixture as research-global-constraint.test.ts, for the e8d0082 fixed hashes.
function legacyFixture(): ResearchPlan {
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

function fixture(): ResearchPlan {
  return { ...legacyFixture(), executionBasisVersion: 2, constraints: ["Cite verified sources.", "A", "Keep all evidence."] };
}

const allKeys = ["appendix", "scope", "retrieve", "analysis", "draft", "review"];
const rootId = "00000000-0000-4000-8000-000000000001";
const secondId = "00000000-0000-4000-8000-000000000002";
const thirdId = "00000000-0000-4000-8000-000000000003";

function textHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function targetFor(plan: ResearchPlan, index = 1, replanId = rootId): ResearchPlanGlobalReplacementTarget {
  return { rootReplanId: rootId, replanId, constraintHash: textHash(plan.constraints[index]!), index };
}

function contractError(code: ResearchPlanContractError["code"]) {
  return (error: unknown) => error instanceof ResearchPlanContractError && error.code === code;
}

function replace(plan = fixture(), constraint: unknown = "B", target = targetFor(plan)): ResearchPlanGlobalReplacementApplication {
  return replaceResearchPlanGlobalConstraint({ plan, constraint, target });
}

function preview(basePlan: ResearchPlan, candidatePlan: unknown, target = targetFor(basePlan)): ResearchPlanGlobalReplacementImpactPreview {
  return buildResearchPlanGlobalReplacementPreview({ basePlan, candidatePlan, target });
}

function freezeDeep(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeDeep(child);
  Object.freeze(value);
}

test("replacement changes exactly the original slot and reruns every root, branch and join with unchanged node specs", () => {
  const base = fixture();
  const applied = replace(base, " \uff22\n\t ");
  assert.equal(applied.changed, true);
  assert.equal(applied.normalizedConstraint, "B");
  assert.equal(applied.targetNodeKey, null);
  assert.deepEqual(applied.candidatePlan, { ...base, constraints: ["Cite verified sources.", "B", "Keep all evidence."] });
  assert.equal(applied.preview.schemaVersion, RESEARCH_PLAN_GLOBAL_REPLACEMENT_IMPACT_SCHEMA_VERSION);
  assert.equal(applied.preview.schemaVersion, "research-plan-global-replacement-impact.v1");
  assert.equal(applied.preview.operation, "replace");
  assert.equal(applied.preview.scope, "plan");
  assert.equal(applied.preview.targetNodeKey, null);
  assert.deepEqual(applied.preview.replacement, targetFor(base));
  assert.deepEqual(Object.keys(applied.preview.replacement).sort(), ["constraintHash", "index", "replanId", "rootReplanId"]);
  assert.deepEqual(applied.preview.directChanged, allKeys);
  assert.deepEqual(applied.preview.affected, allKeys);
  assert.deepEqual(applied.preview.reusable, []);
  assert.equal(applied.preview.basePlanHash, validateResearchPlan(base).contentHash);
  assert.equal(applied.preview.candidatePlanHash, validateResearchPlan(applied.candidatePlan).contentHash);
  assert.notEqual(applied.preview.basePlanHash, applied.preview.candidatePlanHash);
  const before = researchPlanExecutionBasisHashes(base);
  const after = researchPlanExecutionBasisHashes(applied.candidatePlan);
  for (const node of applied.preview.nodes) {
    assert.equal(node.baseNodeSpecHash, node.candidateNodeSpecHash);
    assert.equal(node.baseExecutionBasisHash, before[node.key]);
    assert.equal(node.candidateExecutionBasisHash, after[node.key]);
    assert.notEqual(node.baseExecutionBasisHash, node.candidateExecutionBasisHash);
    assert.equal(node.directChanged, true);
    assert.equal(node.affected, true);
    assert.equal(node.reusable, false);
  }
  assert.deepEqual(preview(base, applied.candidatePlan), applied.preview);
});

test("normalized equivalent replacements are exact no-ops with every node reusable and a distinct replacement hash", () => {
  const base = fixture();
  const applied = replace(base, " \uff21\n\t ");
  assert.equal(applied.changed, false);
  assert.equal(applied.normalizedConstraint, "A");
  assert.equal(JSON.stringify(applied.candidatePlan), JSON.stringify(base));
  assert.deepEqual(applied.preview.directChanged, []);
  assert.deepEqual(applied.preview.affected, []);
  assert.deepEqual(applied.preview.reusable, allKeys);
  assert.equal(applied.preview.basePlanHash, applied.preview.candidatePlanHash);
  for (const node of applied.preview.nodes) {
    assert.equal(node.baseNodeSpecHash, node.candidateNodeSpecHash);
    assert.equal(node.baseExecutionBasisHash, node.candidateExecutionBasisHash);
    assert.equal(node.directChanged, false);
    assert.equal(node.reusable, true);
  }
  const appendNoop = applyResearchPlanGlobalConstraint({ plan: base, constraint: "A" }).preview;
  assert.deepEqual(applied.preview.nodes, appendNoop.nodes);
  assert.notEqual(applied.preview.impactHash, appendNoop.impactHash);
});

for (const constraint of ["B", "A"]) {
  test(`replacement ${constraint === "A" ? "no-op" : "edit"} preserves raw strings, omitted defaults and detached input data`, () => {
    const base = fixture();
    base.objective = ` ${base.objective} `;
    base.deliverables[0]!.title += " ";
    base.constraints[0] = "  Cite\tverified sources.  ";
    base.nodes[0]!.instructions += " ";
    Reflect.deleteProperty(base, "sourceRequirements");
    Reflect.deleteProperty(base.nodes[0]!, "requiresUserApproval");
    const original = JSON.stringify(base);
    const target = targetFor(base);
    const originalTarget = structuredClone(target);
    freezeDeep(base);
    freezeDeep(target);
    const applied = replace(base, constraint, target);
    assert.deepEqual(applied.candidatePlan, { ...base, constraints: [base.constraints[0], constraint, base.constraints[2]] });
    assert.equal(JSON.stringify(base), original);
    assert.deepEqual(preview(base, applied.candidatePlan, target), applied.preview);
    applied.candidatePlan.constraints[0] = "Candidate only.";
    applied.candidatePlan.deliverables[0]!.title = "Candidate title";
    applied.candidatePlan.successCriteria.push("Candidate criterion.");
    applied.candidatePlan.budget.maxTokens++;
    applied.candidatePlan.nodes[0]!.instructions = "Candidate instructions.";
    applied.candidatePlan.nodes[0]!.budget.maxTokens++;
    applied.candidatePlan.nodes[0]!.sourceRequirements.push("Candidate sources.");
    applied.candidatePlan.nodes[1]!.dependsOn.push("appendix");
    applied.preview.replacement.replanId = secondId;
    assert.equal(JSON.stringify(base), original);
    assert.deepEqual(target, originalTarget);
  });
}

test("target accepts exactly four fields and validates both UUIDs, lowercase SHA-256 and a bounded integer index even on no-op", () => {
  const base = fixture();
  const target = targetFor(base);
  const invalidTargets: unknown[] = [undefined, null, [], "target", {}, { ...target, extra: true }, { ...target, extra: undefined }];
  for (const field of ["rootReplanId", "replanId", "constraintHash", "index"] as const) {
    const missing = { ...target };
    Reflect.deleteProperty(missing, field);
    invalidTargets.push(missing, { ...target, [field]: undefined }, { ...target, [field]: null });
  }
  for (const field of ["rootReplanId", "replanId"] as const) {
    for (const value of [1, "", "not-a-uuid", ` ${rootId}`, `${rootId} `, "00000000-0000-4000-0000-000000000001"]) {
      invalidTargets.push({ ...target, [field]: value });
    }
  }
  for (const constraintHash of [1, "", "a".repeat(63), "a".repeat(65), "g".repeat(64), target.constraintHash.toUpperCase(), ` ${target.constraintHash}`]) {
    invalidTargets.push({ ...target, constraintHash });
  }
  for (const index of [-1, 0.5, 30, NaN, Infinity, "1", true]) invalidTargets.push({ ...target, index });
  for (const invalid of invalidTargets) {
    const bad = invalid as ResearchPlanGlobalReplacementTarget;
    assert.throws(() => replaceResearchPlanGlobalConstraint({ plan: base, constraint: "A", target: bad }), contractError("invalid_constraint"));
    assert.throws(() => buildResearchPlanGlobalReplacementPreview({ basePlan: base, candidatePlan: base, target: bad }), contractError("invalid_constraint"));
  }
});

test("target must match the original index and raw text SHA-256, not a search result or a JSON hash", () => {
  const base = fixture();
  for (const target of [
    { ...targetFor(base), index: 0 }, { ...targetFor(base), index: 2 }, { ...targetFor(base), index: 3 },
    { ...targetFor(base), index: 29 }, { ...targetFor(base), constraintHash: "0".repeat(64) },
    { ...targetFor(base), constraintHash: textHash(JSON.stringify("A")) }
  ]) {
    assert.throws(() => replace(base, "B", target), contractError("invalid_constraint"));
    assert.throws(() => preview(base, base, target), contractError("invalid_constraint"));
  }
  const empty = { ...base, constraints: [] };
  assert.throws(() => replace(empty, "B", { ...targetFor(base), index: 0 }), contractError("invalid_constraint"));
});

test("the original targeted constraint must already be normalized even when its raw SHA-256 matches", () => {
  for (const current of [" A", "A ", "\uff21", "A\tB", "A  B", "\ufb03".repeat(167)]) {
    const base = fixture();
    base.constraints[1] = current;
    const target = targetFor(base);
    assert.throws(() => replace(base, "B", target), contractError("invalid_constraint"));
    assert.throws(() => preview(base, { ...base, constraints: [base.constraints[0], "B", base.constraints[2]] }, target), contractError("invalid_constraint"));
  }
});

test("v2 is required for replacements and no-ops; the contract never upgrades a legacy base", () => {
  const base = fixture();
  delete base.executionBasisVersion;
  const target = targetFor(base);
  for (const constraint of ["A", "B"]) {
    assert.throws(() => replace(base, constraint, target), contractError("unsupported_change"));
    assert.throws(() => preview(base, { ...base, executionBasisVersion: 2 }, target), contractError("unsupported_change"));
  }
  assert.throws(() => preview(base, base, target), contractError("unsupported_change"));
});

test("new text is 1 through 500 characters after NFKC and whitespace normalization", () => {
  for (const constraint of ["x", "x".repeat(500), ` \n${"x".repeat(500)}\t `, "\ufb03".repeat(166)]) {
    assert.equal(replace(fixture(), constraint).changed, true);
  }
  for (const constraint of [undefined, null, 7, {}, [], "", " \n\t\u3000", "x".repeat(501), "\ufb03".repeat(167)]) {
    const plan = fixture();
    assert.throws(() => replaceResearchPlanGlobalConstraint({ plan, constraint, target: targetFor(plan) }), contractError("invalid_constraint"));
  }
});

test("replacement forbids normalized duplicates of any other current slot, including on no-op", () => {
  for (const existing of ["B", "\uff22", "  B  "]) {
    const base = fixture();
    base.constraints[2] = existing;
    assert.throws(() => replace(base, " \uff22 "), contractError("invalid_constraint"));
    assert.throws(() => preview(base, { ...base, constraints: [base.constraints[0], "B", existing] }), contractError("invalid_constraint"));
  }
  const base = fixture();
  base.constraints[0] = "A  B";
  assert.throws(() => replace(base, "A\nB"), contractError("invalid_constraint"));
  base.constraints[0] = "\uff21";
  assert.throws(() => replace(base, " A "), contractError("invalid_constraint"));
  assert.throws(() => preview(base, base), contractError("invalid_constraint"));
  // Existing duplicates can be resolved by replacing the store-supplied slot with unique text.
  assert.equal(replace(base, "B").changed, true);
});

test("30 current constraints permit replacement at first, middle and last slots without append or reordering", () => {
  const base = fixture();
  base.constraints = Array.from({ length: 30 }, (_, index) => `Constraint ${index}.`);
  for (const index of [0, 15, 29]) {
    const target = targetFor(base, index);
    const applied = replace(base, "Replacement.", target);
    const expected = [...base.constraints];
    expected[index] = "Replacement.";
    assert.equal(applied.candidatePlan.constraints.length, 30);
    assert.deepEqual(applied.candidatePlan.constraints, expected);
    assert.equal(applied.preview.replacement.index, index);
    assert.equal(replace(base, base.constraints[index], target).changed, false);
  }
  assert.throws(() => applyResearchPlanGlobalConstraint({ plan: base, constraint: "Overflow." }), contractError("invalid_schema"));
});

const forbiddenChanges: Array<[string, (plan: ResearchPlan) => void]> = [
  ["objective", (plan) => { plan.objective = "A different objective."; }],
  ["trimmed objective", (plan) => { plan.objective += " "; }],
  ["deliverable key", (plan) => { plan.deliverables[0]!.key = "other"; }],
  ["deliverable title trim", (plan) => { plan.deliverables[0]!.title += " "; }],
  ["deliverable kind", (plan) => { plan.deliverables[0]!.kind = "chat_text"; }],
  ["deliverable description", (plan) => { plan.deliverables[0]!.description += " Changed."; }],
  ["source requirements", (plan) => { plan.sourceRequirements.push("Open full text."); }],
  ["trimmed source requirement", (plan) => { plan.sourceRequirements[0] += " "; }],
  ["success criteria", (plan) => { plan.successCriteria.push("New criterion."); }],
  ["trimmed success criterion", (plan) => { plan.successCriteria[0] += " "; }],
  ...(["maxTokens", "maxCostMicros", "maxWallTimeMs", "maxToolCalls", "maxConcurrency"] as const)
    .map((field): [string, (plan: ResearchPlan) => void] => [`budget ${field}`, (plan) => { plan.budget[field]++; }]),
  ["other constraint", (plan) => { plan.constraints[0] = "Changed."; }],
  ["trimmed other constraint", (plan) => { plan.constraints[0] += " "; }],
  ["constraint removal", (plan) => { plan.constraints.pop(); }],
  ["constraint append", (plan) => { plan.constraints.push("Another constraint."); }],
  ["constraint order", (plan) => { plan.constraints.reverse(); }],
  ["two replacements", (plan) => { plan.constraints[0] = "New first."; plan.constraints[2] = "New last."; }],
  ["unnormalized replacement", (plan) => { plan.constraints[1] = "B\tC"; }],
  ["trimmed replacement", (plan) => { plan.constraints[1] = " B "; }],
  ["NFKC replacement", (plan) => { plan.constraints[1] = "\uff22"; }],
  ["marker removal", (plan) => { delete plan.executionBasisVersion; }],
  ["node order", (plan) => { plan.nodes.reverse(); }],
  ["node deletion", (plan) => { plan.nodes.pop(); }],
  ["node addition", (plan) => { plan.nodes.push({ ...plan.nodes[5]!, key: "extra" }); }],
  ["node rename", (plan) => { plan.nodes[5]!.key = "renamed"; }],
  ["node title", (plan) => { plan.nodes[0]!.title += " changed"; }],
  ["trimmed node title", (plan) => { plan.nodes[0]!.title += " "; }],
  ["node kind", (plan) => { plan.nodes[0]!.kind = "clarify"; }],
  ["node instructions", (plan) => { plan.nodes[0]!.instructions += " Changed."; }],
  ["trimmed node instructions", (plan) => { plan.nodes[0]!.instructions += " "; }],
  ["node approval", (plan) => { plan.nodes[0]!.requiresUserApproval = true; }],
  ["defaulted node approval", (plan) => { Reflect.deleteProperty(plan.nodes[0]!, "requiresUserApproval"); }],
  ["undefined node approval", (plan) => { Reflect.set(plan.nodes[0]!, "requiresUserApproval", undefined); }],
  ["defaulted node sources", (plan) => { Reflect.deleteProperty(plan.nodes[0]!, "sourceRequirements"); }],
  ["defaulted dependencies", (plan) => { Reflect.deleteProperty(plan.nodes[0]!, "dependsOn"); }],
  ["node sources", (plan) => { plan.nodes[0]!.sourceRequirements.push("Other sources."); }],
  ["node budget", (plan) => { plan.nodes[0]!.budget.maxTokens++; }],
  ["dependency order", (plan) => { plan.nodes[4]!.dependsOn.reverse(); }],
  ["topology", (plan) => { plan.nodes[3]!.dependsOn = ["scope"]; }]
];

for (const [label, mutate] of forbiddenChanges) {
  test(`replacement preview rejects raw ${label} changes`, () => {
    const base = fixture();
    const candidate = replace(base).candidatePlan;
    mutate(candidate);
    assert.throws(() => preview(base, candidate), contractError("unsupported_change"));
  });
}

test("candidate parsing cannot conceal raw changes even when replacement itself is a no-op", () => {
  const base = fixture();
  base.sourceRequirements = [];
  for (const mutate of [
    (plan: ResearchPlan) => { plan.objective += " "; },
    (plan: ResearchPlan) => { Reflect.deleteProperty(plan, "sourceRequirements"); },
    (plan: ResearchPlan) => { Reflect.set(plan, "sourceRequirements", undefined); },
    (plan: ResearchPlan) => { plan.constraints[1] = " A "; }
  ]) {
    const candidate = structuredClone(base);
    mutate(candidate);
    assert.equal(validateResearchPlan(candidate).contentHash, validateResearchPlan(base).contentHash);
    assert.throws(() => preview(base, candidate), contractError("unsupported_change"));
  }
});

test("full plan validation still rejects schema, DAG and budget failures before previewing", () => {
  const base = fixture();
  const candidate = replace(base).candidatePlan;
  for (const invalid of [
    { ...candidate, unknown: true }, { ...candidate, executionBasisVersion: 3 },
    { ...candidate, nodes: [{ ...candidate.nodes[0], unknown: true }, ...candidate.nodes.slice(1)] },
    { ...candidate, constraints: Array.from({ length: 31 }, (_, index) => `Constraint ${index}.`) }
  ]) assert.throws(() => preview(base, invalid), contractError("invalid_schema"));
  const cyclic = structuredClone(candidate);
  cyclic.nodes[0]!.dependsOn = ["review"];
  assert.throws(() => preview(base, cyclic), contractError("cycle"));
  const unknown = structuredClone(candidate);
  unknown.nodes[0]!.dependsOn = ["missing"];
  assert.throws(() => preview(base, unknown), contractError("unknown_dependency"));
});

test("replacements preserve exact hard budgets and reject over-budget bases and candidates including no-ops", () => {
  const base = fixture();
  base.budget = { maxTokens: 600, maxCostMicros: 0, maxWallTimeMs: 6000, maxToolCalls: 6, maxConcurrency: 1 };
  const applied = replace(base);
  assert.deepEqual(applied.candidatePlan.budget, base.budget);
  assert.deepEqual(applied.candidatePlan.nodes.map((node) => node.budget), base.nodes.map((node) => node.budget));
  for (const field of ["maxTokens", "maxWallTimeMs", "maxToolCalls"] as const) {
    const invalid = structuredClone(base);
    invalid.budget[field]--;
    for (const constraint of ["A", "B"]) assert.throws(() => replace(invalid, constraint), contractError("budget_exceeded"));
    assert.throws(() => preview(base, invalid), contractError("budget_exceeded"));
  }
});

test("replacement hash binds root and replan identity, while deterministic replays ignore object property order", () => {
  const base = fixture();
  const target = targetFor(base);
  const first = replace(base, "B", target);
  const reordered = Object.fromEntries(Object.entries(base).reverse()) as ResearchPlan;
  const reorderedTarget = Object.fromEntries(Object.entries(target).reverse()) as ResearchPlanGlobalReplacementTarget;
  assert.deepEqual(replace(reordered, " \uff22 ", reorderedTarget).preview, first.preview);
  for (const changedTarget of [{ ...target, rootReplanId: secondId }, { ...target, replanId: secondId }]) {
    const changed = replace(base, "B", changedTarget);
    assert.equal(changed.preview.basePlanHash, first.preview.basePlanHash);
    assert.equal(changed.preview.candidatePlanHash, first.preview.candidatePlanHash);
    assert.deepEqual(changed.preview.nodes, first.preview.nodes);
    assert.notEqual(changed.preview.impactHash, first.preview.impactHash);
  }
  const otherText = replace(base, "C");
  assert.notEqual(otherText.preview.candidatePlanHash, first.preview.candidatePlanHash);
  assert.notEqual(otherText.preview.impactHash, first.preview.impactHash);
  const otherBase = { ...base, objective: "Another objective." };
  const other = replace(otherBase);
  assert.notEqual(other.preview.basePlanHash, first.preview.basePlanHash);
  assert.notEqual(other.preview.impactHash, first.preview.impactHash);
  assert.notDeepEqual(other.preview.nodes, first.preview.nodes);
});

test("ABC and ABA bind supplied targets; equal text after ABA does not prove immutable store lineage", () => {
  const a = fixture();
  const ab = replace(a, "B", targetFor(a));
  const bcTarget = targetFor(ab.candidatePlan, 1, secondId);
  const bc = replace(ab.candidatePlan, "C", bcTarget);
  assert.deepEqual(bc.candidatePlan.constraints, [a.constraints[0], "C", a.constraints[2]]);
  assert.notEqual(ab.preview.impactHash, bc.preview.impactHash);
  assert.deepEqual(bc.preview.replacement, bcTarget);
  const ba = replace(ab.candidatePlan, "A", bcTarget);
  assert.deepEqual(ba.candidatePlan, a);
  const afterAbaTarget = targetFor(ba.candidatePlan, 1, thirdId);
  const afterAba = replace(ba.candidatePlan, "B", afterAbaTarget);
  assert.equal(ab.preview.basePlanHash, afterAba.preview.basePlanHash);
  assert.equal(ab.preview.candidatePlanHash, afterAba.preview.candidatePlanHash);
  assert.deepEqual(ab.preview.nodes, afterAba.preview.nodes);
  assert.notEqual(ab.preview.impactHash, afterAba.preview.impactHash);
  // Reused text and a stale target are indistinguishable here; the store must reject stale lineage.
  assert.deepEqual(replace(ba.candidatePlan, "B", targetFor(a)).preview, ab.preview);
});

test("initial slot ownership is unknown to the pure contract; it neither infers nor authorizes provenance", () => {
  const base = fixture();
  const supplied = targetFor(base, 0);
  const applied = replace(base, "A revised initial constraint.", supplied);
  assert.equal(applied.candidatePlan.constraints[0], "A revised initial constraint.");
  assert.deepEqual(applied.candidatePlan.constraints.slice(1), base.constraints.slice(1));
  assert.deepEqual(applied.preview.replacement, supplied);
  const other = replace(base, "A revised initial constraint.", { ...supplied, rootReplanId: secondId });
  assert.notEqual(applied.preview.impactHash, other.preview.impactHash);
  // Identical old texts can exist at distinct slots. Only the supplied original index is changed.
  base.constraints[2] = "A";
  const atOne = replace(base, "B", targetFor(base, 1));
  const atTwo = replace(base, "B", targetFor(base, 2));
  assert.equal(atOne.candidatePlan.constraints[2], "A");
  assert.equal(atTwo.candidatePlan.constraints[1], "A");
  assert.notEqual(atOne.preview.impactHash, atTwo.preview.impactHash);
});

test("legacy append overloads remain usable and do not accept replacements", () => {
  const base = fixture();
  const candidate = replace(base).candidatePlan;
  assert.throws(() => buildResearchPlanImpactPreview({ basePlan: base, candidatePlan: candidate, scope: "plan", targetNodeKey: null }), contractError("unsupported_change"));
  assert.throws(() => buildResearchPlanImpactPreview({ basePlan: base, candidatePlan: candidate, targetNodeKey: "draft" }), contractError("unsupported_change"));
  const global = buildResearchPlanImpactPreview({ basePlan: base, candidatePlan: base, scope: "plan", targetNodeKey: null });
  const node = buildResearchPlanImpactPreview({ basePlan: base, candidatePlan: base, targetNodeKey: "draft" });
  const input: ResearchPlanImpactPreviewInput = { basePlan: base, candidatePlan: base, scope: "node", targetNodeKey: "draft" };
  const generic: ResearchPlanImpactPreview = buildResearchPlanImpactPreview(input);
  const replacement: ResearchPlanImpactPreview = replace(base).preview;
  const globalKey: null = global.targetNodeKey;
  const nodeKey: string = node.targetNodeKey;
  assert.equal(globalKey, null);
  assert.equal(nodeKey, "draft");
  assert.deepEqual(generic, node);
  assert.equal(replacement.operation, "replace");
});

test("legacy node and global append retain fixed content, impact, serialization and v2 execution basis hashes", () => {
  const base = legacyFixture();
  assert.equal(validateResearchPlan(base).contentHash, "385905b8b0a4c3f112ba2862d29e0c82a178f0eb97aa34fc10e78e9f49c44770");
  const node = applyResearchPlanNodeConstraint({ plan: base, targetNodeKey: "draft", constraint: "Retain counterevidence." });
  assert.equal(node.preview.candidatePlanHash, "7929f02e3454b7959c8e2d6595bf8b2acd8da30e211fa7896ed5f139fac8ad7c");
  assert.equal(node.preview.impactHash, "f23d1d46e695c71740283b84a228664278b41890be1967e66d5d5b0dcece01f9");
  const nodeNoop = applyResearchPlanNodeConstraint({ plan: node.candidatePlan, targetNodeKey: "draft", constraint: "Retain counterevidence." });
  assert.equal(nodeNoop.preview.impactHash, "7967da2238fc051c772e6097ee588793c50997ec20dd0825aefc0428596c9f46");
  // Global and v2-node values captured before editing e8d0082, using the existing fixture above.
  const global = applyResearchPlanGlobalConstraint({ plan: base, constraint: "Keep all evidence." });
  assert.equal(global.preview.candidatePlanHash, "ce76d6ba2216808f5925b63861ee1b75efa5bce43a709433201cbffa5c9c56cf");
  assert.equal(global.preview.impactHash, "77be2350ae4fe9619b934b96821f707061b3c99af1bfd571a4287f0cb93238e8");
  assert.equal(JSON.stringify(global.candidatePlan), JSON.stringify(validateResearchPlan({ ...base, executionBasisVersion: 2, constraints: [...base.constraints, "Keep all evidence."] }).plan));
  const globalBasis = {
    appendix: "1970f4b0b722ef564d4f5a7097c4cba8b0331351e9f3b18e57f2e29b1a8b77b2",
    scope: "3593671640d3a992f8845f4a489553c3a60a55be52035b69a05d0badc9a8f126",
    retrieve: "6660254c9351be7b07efacb26730bccc09c2bd3e454888a349abfff2fedb6dfc",
    analysis: "9b640c826ef5235bb19422be54837447925c71000e36e8c1b91be0abc195492d",
    draft: "d1681665c062fd022c52f962ab7e07e0fc0c8835b512834f40e7ee223f883363",
    review: "4743ad9889e7d625f826a31cf030c1afe57ffea13ef2655bbf7f762a1601a1d0"
  };
  assert.deepEqual(researchPlanExecutionBasisHashes(global.candidatePlan), globalBasis);
  const globalNoop = applyResearchPlanGlobalConstraint({ plan: global.candidatePlan, constraint: "Keep all evidence." });
  assert.equal(globalNoop.preview.impactHash, "cde6c9edf2e92631d0cc13c338e72307060733533454b7e2ea1cf906a9730143");
  const v2Node = applyResearchPlanNodeConstraint({ plan: global.candidatePlan, targetNodeKey: "draft", constraint: "Retain counterevidence." });
  assert.equal(v2Node.preview.impactHash, "7f787ba5a56cbfcdfb8a2c20bd1f0fb9e9cb5af903775b50a79ee5f7f69418b9");
  assert.deepEqual(researchPlanExecutionBasisHashes(v2Node.candidatePlan), {
    ...globalBasis,
    draft: "d15905ccbe0e98ee7e73214b80b0aba5f24c17892985a94b76dc03789b13a3e0",
    review: "4540763a0a8e3017c6b48ab3e399f03a0a6ad2ce3e5d3b02cc1e5b17f61493e5"
  });
  const commonKeys = ["schemaVersion", "targetNodeKey", "basePlanHash", "candidatePlanHash", "directChanged", "affected", "reusable", "nodes"];
  for (const applied of [node, nodeNoop, v2Node]) assert.deepEqual(Object.keys(applied.preview), [...commonKeys, "impactHash"]);
  for (const applied of [global, globalNoop]) assert.deepEqual(Object.keys(applied.preview), [...commonKeys, "scope", "impactHash"]);
  for (const applied of [node, nodeNoop, global, globalNoop, v2Node]) {
    assert.equal(Object.hasOwn(applied.preview, "operation"), false);
    assert.equal(Object.hasOwn(applied.preview, "replacement"), false);
  }
});
