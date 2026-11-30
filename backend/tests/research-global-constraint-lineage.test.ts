import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  deriveActiveResearchGlobalConstraints,
  researchGlobalReplacementTarget,
  ResearchConstraintLineageError
} from "../src/lib/research-global-constraint-lineage.js";
import {
  applyResearchPlanGlobalConstraint,
  applyResearchPlanNodeConstraint,
  replaceResearchPlanGlobalConstraint,
  validateResearchPlan,
  type ResearchPlan,
  type ResearchPlanGlobalReplacementTarget
} from "../src/lib/research-plan-contract.js";

type History = Parameters<typeof deriveActiveResearchGlobalConstraints>[0];
type Replan = History["replans"][number];
type Version = History["versions"][number];

const date = new Date("2026-09-19T00:00:00Z");
const uuid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function version(id: number, parentVersionId: number | null, planJson: unknown): Version {
  const validated = validateResearchPlan(planJson);
  return {
    id, publicId: uuid(id), projectId: 1, planId: 3, versionNo: id, parentVersionId,
    status: "approved", schemaVersion: 1, contentHash: validated.contentHash, planJson: validated.plan,
    topologicalOrder: validated.topologicalOrder, modelAlias: "user", modelMode: "user",
    promptVersion: "test", schemaContractVersion: "test", requestKey: uuid(id), requestHash: hash(String(id)),
    changeSummary: null, createdBy: 4, decisionKey: null, decisionHash: null, decidedBy: 4, decidedAt: date,
    createdAt: date, updatedAt: date
  };
}

function fixture(): History {
  const base = version(10, null, {
    schemaVersion: 1, executionBasisVersion: 2, objective: "Review verified evidence.",
    constraints: ["Initial constraint."],
    deliverables: [{ key: "report", title: "Report", kind: "word", description: "Cited report." }],
    sourceRequirements: [], successCriteria: ["Claims are cited."],
    budget: { maxTokens: 1000, maxCostMicros: 0, maxWallTimeMs: 10000, maxToolCalls: 10, maxConcurrency: 1 },
    nodes: ["scope", "draft"].map((key, index) => ({
      key, title: key, kind: "analyze", dependsOn: index === 0 ? [] : ["scope"],
      instructions: `Execute ${key}.`, requiresUserApproval: false, sourceRequirements: [],
      budget: { maxTokens: 100, maxWallTimeMs: 1000, maxToolCalls: 1 }
    }))
  });
  return { projectId: 1, runId: 2, planId: 3, currentVersionId: base.id, currentContentHash: base.contentHash,
    replanCount: 0, replans: [], versions: [base] };
}

function replacement(row: Replan, root = row, index = 1): { target: ResearchPlanGlobalReplacementTarget; replacesReplanId: number } {
  return { target: { rootReplanId: root.publicId, replanId: row.publicId, constraintHash: row.constraintHash, index }, replacesReplanId: row.id };
}

function approve(history: History, constraint: string, options: {
  nodeKey?: string;
  replacement?: ReturnType<typeof replacement>;
  baseVersionId?: number;
} = {}): Replan {
  const base = history.versions.find((item) => item.id === (options.baseVersionId ?? history.currentVersionId))!;
  const applied = options.replacement
    ? replaceResearchPlanGlobalConstraint({ plan: base.planJson, constraint, target: options.replacement.target })
    : options.nodeKey
      ? applyResearchPlanNodeConstraint({ plan: base.planJson, constraint, targetNodeKey: options.nodeKey })
      : applyResearchPlanGlobalConstraint({ plan: base.planJson, constraint });
  const candidate = version(Math.max(...history.versions.map((item) => item.id)) + 1, base.id, applied.candidatePlan);
  const id = 100 + history.replans.length;
  const row: Replan = {
    id, publicId: uuid(id), projectId: 1, runId: 2, planId: 3,
    basePlanVersionId: base.id, basePlanContentHash: base.contentHash,
    candidatePlanVersionId: candidate.id, candidatePlanContentHash: candidate.contentHash,
    scope: options.nodeKey ? "node" : "plan", targetNodeKey: options.nodeKey ?? null,
    operation: options.replacement ? "replace" : "append",
    replacesReplanId: options.replacement?.replacesReplanId ?? null,
    replacesConstraintHash: options.replacement?.target.constraintHash ?? null,
    constraintText: applied.normalizedConstraint, constraintHash: hash(applied.normalizedConstraint),
    constraintBytes: Buffer.byteLength(applied.normalizedConstraint), impactHash: applied.preview.impactHash,
    baseRunVersion: history.replanCount + 1, baseBindingVersion: history.replanCount + 1,
    status: "approved", version: 2, requestKey: uuid(id), requestHash: hash(String(id)), createdBy: 4,
    decisionKey: uuid(id), decisionHash: hash(String(id)), decidedBy: 4, decisionReason: null,
    decidedAt: date, createdAt: date, updatedAt: date
  };
  base.status = "superseded";
  history.versions.push(candidate);
  history.replans.push(row);
  history.currentVersionId = candidate.id;
  history.currentContentHash = candidate.contentHash;
  history.replanCount++;
  return row;
}

function chain(): { history: History; a: Replan; b: Replan; c: Replan } {
  const history = fixture();
  const a = approve(history, "A");
  const b = approve(history, "B", { replacement: replacement(a) });
  const c = approve(history, "C", { replacement: replacement(b, a) });
  return { history, a, b, c };
}

function rejects(history: History): void {
  assert.throws(() => deriveActiveResearchGlobalConstraints(history), ResearchConstraintLineageError);
}

test("initial constraints stay outside editable lineage even when the initial plan is already v2", () => {
  const history = fixture();
  assert.deepEqual(deriveActiveResearchGlobalConstraints(history), []);
  const initial = history.versions[0]!;
  const fake = { id: 999, publicId: uuid(999), constraintHash: hash("Initial constraint.") } as Replan;
  // The pure plan contract accepts a well-formed target, while lineage must reject its invented owner.
  approve(history, "Changed initial constraint.", { replacement: replacement(fake, fake, 0) });
  assert.equal(history.replans[0]!.basePlanVersionId, initial.id);
  rejects(history);
});

test("ABC replay returns only the current revision with its original root and exact four-field public target", () => {
  const { history, a, c } = chain();
  const before = structuredClone(history);
  const active = deriveActiveResearchGlobalConstraints(history);
  assert.deepEqual(active, [{ rootReplanId: a.publicId, replanId: c.publicId, constraintHash: c.constraintHash,
    index: 1, internalReplanId: c.id, constraint: "C" }]);
  assert.deepEqual(researchGlobalReplacementTarget(active[0]!), {
    rootReplanId: a.publicId, replanId: c.publicId, constraintHash: hash("C"), index: 1
  });
  assert.deepEqual(Object.keys(researchGlobalReplacementTarget(active[0]!)).sort(), ["constraintHash", "index", "replanId", "rootReplanId"]);
  assert.deepEqual(history, before);
  history.replans.reverse();
  history.versions.reverse();
  assert.deepEqual(deriveActiveResearchGlobalConstraints(history), active);
});

test("ABA keeps the latest revision identity and rejects an old A owner despite equal text and content hashes", () => {
  const history = fixture();
  const a = approve(history, "A");
  const b = approve(history, "B", { replacement: replacement(a) });
  const againA = approve(history, "A", { replacement: replacement(b, a) });
  assert.equal(againA.candidatePlanContentHash, a.candidatePlanContentHash);
  const active = deriveActiveResearchGlobalConstraints(history);
  assert.equal(active[0]!.replanId, againA.publicId);
  assert.equal(active[0]!.rootReplanId, a.publicId);
  assert.equal(active[0]!.constraintHash, a.constraintHash);
  const stale = structuredClone(history);
  approve(stale, "C", { replacement: replacement(a) });
  rejects(stale);
  approve(history, "C", { replacement: replacement(againA, a) });
  assert.equal(deriveActiveResearchGlobalConstraints(history)[0]!.constraint, "C");
});

test("node appends and later global appends preserve replacement roots and original indices", () => {
  const history = fixture();
  const a = approve(history, "A");
  approve(history, "Keep counterevidence.", { nodeKey: "draft" });
  const d = approve(history, "D");
  const b = approve(history, "B", { replacement: replacement(a) });
  approve(history, "Open sources only.", { nodeKey: "scope" });
  const e = approve(history, "E", { replacement: replacement(d, d, 2) });
  assert.deepEqual(deriveActiveResearchGlobalConstraints(history), [
    { rootReplanId: a.publicId, replanId: b.publicId, constraintHash: hash("B"), index: 1, internalReplanId: b.id, constraint: "B" },
    { rootReplanId: d.publicId, replanId: e.publicId, constraintHash: hash("E"), index: 2, internalReplanId: e.id, constraint: "E" }
  ]);
  const corruptedNode = structuredClone(history);
  corruptedNode.replans[1]!.impactHash = hash("wrong node impact");
  rejects(corruptedNode);
});

test("missing approved edges, missing version snapshots and an altered parent link all fail closed", () => {
  for (const mutate of [
    (history: History) => { history.replans.shift(); },
    (history: History) => { history.replans.splice(1, 1); history.replanCount--; },
    (history: History) => { history.versions.shift(); },
    (history: History) => { history.versions.splice(1, 1); },
    (history: History) => { history.versions.at(-1)!.parentVersionId = history.versions[0]!.id; }
  ]) {
    const { history } = chain();
    mutate(history);
    rejects(history);
  }
});

test("cyclic approved edges cannot be replayed", () => {
  const { history, a } = chain();
  a.basePlanVersionId = history.currentVersionId;
  rejects(history);
});

test("an extra approved side branch is rejected even when the binding count includes it", () => {
  const { history, a } = chain();
  const currentVersionId = history.currentVersionId;
  const currentContentHash = history.currentContentHash;
  approve(history, "Side branch.", { baseVersionId: a.candidatePlanVersionId });
  rejects(history);
  history.currentVersionId = currentVersionId;
  history.currentContentHash = currentContentHash;
  rejects(history);
});

test("duplicate approved edges and binding count mismatches are rejected", () => {
  const { history } = chain();
  for (const replanCount of [-1, 0, 2, 4, 11, 0.5, NaN]) rejects({ ...history, replanCount });
  const duplicate = structuredClone(history);
  duplicate.replans.push({ ...duplicate.replans[0]!, id: 999, publicId: uuid(999) });
  duplicate.replanCount++;
  rejects(duplicate);
});

test("cross-run, cross-project and cross-plan rows or snapshots cannot contribute active targets", () => {
  for (const field of ["runId", "projectId", "planId"] as const) {
    const { history } = chain();
    history.replans[1]![field]++;
    rejects(history);
  }
  for (const field of ["projectId", "planId"] as const) {
    for (const index of [0, 1, 3]) {
      const { history } = chain();
      history.versions[index]![field]++;
      rejects(history);
    }
  }
});

test("binding, text, content, impact and replacement target hashes are checked against immutable snapshots", () => {
  const mutations: Array<(history: History) => void> = [
    (history) => { history.currentContentHash = hash("wrong binding hash"); },
    (history) => { history.currentVersionId = 999; },
    (history) => { history.replans[1]!.constraintHash = hash("wrong text hash"); },
    (history) => { history.replans[1]!.constraintText = "Changed constraint."; },
    (history) => { history.replans[1]!.basePlanContentHash = hash("wrong base hash"); },
    (history) => { history.replans[1]!.candidatePlanContentHash = hash("wrong candidate hash"); },
    (history) => { history.replans[1]!.impactHash = hash("wrong impact hash"); },
    (history) => { history.replans[1]!.replacesConstraintHash = hash("wrong target hash"); },
    (history) => { history.replans[2]!.replacesReplanId = history.replans[0]!.id; },
    (history) => { history.versions[1]!.contentHash = hash("wrong stored hash"); },
    (history) => {
      const stored = history.versions[1]!;
      stored.planJson = { ...validateResearchPlan(stored.planJson).plan, objective: "Tampered objective." };
    }
  ];
  for (const mutate of mutations) {
    const { history } = chain();
    mutate(history);
    rejects(history);
  }
  const { history } = chain();
  const current = history.versions.at(-1)!;
  current.planJson = { ...validateResearchPlan(current.planJson).plan, objective: "Rehashed injected objective." };
  current.contentHash = validateResearchPlan(current.planJson).contentHash;
  history.replans.at(-1)!.candidatePlanContentHash = current.contentHash;
  history.currentContentHash = current.contentHash;
  rejects(history);
});

for (const mode of ["global", "node", "replace"] as const) {
  test(`${mode} lineage rejects raw candidate whitespace, default omissions and extra fields`, () => {
    const original = fixture();
    const a = approve(original, "A");
    if (mode === "node") approve(original, "Keep counterevidence.", { nodeKey: "draft" });
    if (mode === "replace") approve(original, "B", { replacement: replacement(a) });
    assert.doesNotThrow(() => deriveActiveResearchGlobalConstraints(original));
    const sameHashChanges: Array<[string, (plan: ResearchPlan) => void]> = [
      ["objective trailing space", (plan) => { plan.objective += " "; }],
      ["node instructions trailing space", (plan) => { plan.nodes[0]!.instructions += " "; }],
      ["omitted top-level default", (plan) => { Reflect.deleteProperty(plan, "sourceRequirements"); }],
      ["omitted nested default", (plan) => { Reflect.deleteProperty(plan.nodes[0]!, "requiresUserApproval"); }],
      ["undefined default", (plan) => { Reflect.set(plan.nodes[0]!, "requiresUserApproval", undefined); }]
    ];
    for (const [label, mutate] of sameHashChanges) {
      const history = structuredClone(original);
      const candidate = history.versions.at(-1)!;
      mutate(candidate.planJson as ResearchPlan);
      assert.equal(validateResearchPlan(candidate.planJson).contentHash, candidate.contentHash, label);
      assert.equal(history.currentContentHash, original.currentContentHash, label);
      assert.equal(history.replans.at(-1)!.impactHash, original.replans.at(-1)!.impactHash, label);
      assert.throws(() => deriveActiveResearchGlobalConstraints(history), ResearchConstraintLineageError, label);
    }
    for (const nested of [false, true]) {
      const history = structuredClone(original);
      const candidate = history.versions.at(-1)!.planJson as ResearchPlan;
      Reflect.set(nested ? candidate.nodes[0]! : candidate, "extra", true);
      rejects(history);
    }
  });
}

test("raw candidate validation covers historical edges even when the current snapshot is unchanged", () => {
  const { history } = chain();
  const current = structuredClone(history.versions.at(-1)!);
  const previous = history.versions[1]!;
  (previous.planJson as ResearchPlan).objective += " ";
  assert.equal(validateResearchPlan(previous.planJson).contentHash, previous.contentHash);
  assert.deepEqual(history.versions.at(-1), current);
  rejects(history);
});

test("unapproved edges, invalid version status and malformed operation targets are rejected", () => {
  const mutations: Array<(history: History) => void> = [
    (history) => { history.replans[0]!.status = "proposed"; },
    (history) => { history.replans[1]!.status = "rejected"; },
    (history) => { history.versions[0]!.status = "draft"; },
    (history) => { history.versions.at(-1)!.status = "revoked"; },
    (history) => { history.replans[0]!.targetNodeKey = "scope"; },
    (history) => { history.replans[0]!.replacesReplanId = 999; },
    (history) => { history.replans[1]!.scope = "node"; },
    (history) => { history.replans[1]!.targetNodeKey = "draft"; },
    (history) => { history.replans[1]!.replacesReplanId = null; },
    (history) => { history.replans[1]!.replacesConstraintHash = null; }
  ];
  for (const mutate of mutations) {
    const { history } = chain();
    mutate(history);
    rejects(history);
  }
});

test("approved no-op appends and replacements cannot fabricate additional lineage edges", () => {
  for (const mode of ["global", "node", "replace"] as const) {
    const history = fixture();
    const a = approve(history, "A");
    if (mode === "node") approve(history, "Node constraint.", { nodeKey: "draft" });
    assert.doesNotThrow(() => deriveActiveResearchGlobalConstraints(history));
    if (mode === "replace") approve(history, "A", { replacement: replacement(a) });
    else if (mode === "node") approve(history, "Node constraint.", { nodeKey: "draft" });
    else approve(history, "A");
    rejects(history);
  }
});
