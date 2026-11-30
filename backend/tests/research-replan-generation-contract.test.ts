import assert from "node:assert/strict";
import { test } from "node:test";
import { applyResearchPlanNodeConstraint } from "../src/lib/research-plan-contract.ts";
import {
  freezeReplanInput, hashReplanInput, compileReworkProposal, ReplanGenerationInputError
} from "../src/lib/research-replan-generation-contract.ts";
import { generationFixture, refresh, digest } from "./fixtures/replan-generation.ts";

test("freeze validates a complete input and deep-copies every private field", () => {
  const { input } = generationFixture();
  const frozen = freezeReplanInput(input);
  assert.deepEqual(frozen, input);
  assert.ok(Object.isFrozen(frozen.draft));
  assert.ok(Object.isFrozen(frozen.plan.nodes[0]!.budget));
  assert.ok(Object.isFrozen(frozen.feedback));
  input.draft.outputContent = "Changed";
  assert.notEqual(frozen.draft.outputContent, input.draft.outputContent);
  assert.throws(() => { frozen.contextEvidence[0]!.content = "Changed"; }, TypeError);
});

test("raw hashes preserve whitespace, Unicode composition, original feedback and property order independence", () => {
  const { input } = generationFixture();
  const hash = hashReplanInput(input);
  assert.equal(hash, hashReplanInput(Object.fromEntries(Object.entries(input).reverse()) as typeof input));
  const edits: Array<(value: typeof input) => void> = [
    (v) => { v.draft.outputContent = v.draft.outputContent.replace("  ", " "); },
    (v) => { v.sections[0]!.content += "\n"; },
    (v) => { v.contextEvidence[0]!.content += " "; },
    (v) => { v.feedback.original = v.feedback.original.trim(); },
    (v) => { v.sources[0]!.title += " "; },
    (v) => { v.run.version += 1; },
    (v) => { v.manuscriptHead.version += 1; },
    (v) => { v.dependencyOutputs[0]!.outputContent += "\n"; }
  ];
  for (const edit of edits) { const changed = structuredClone(input); edit(changed); refresh(changed); assert.notEqual(hashReplanInput(changed), hash); }
  const a = structuredClone(input); a.draft.outputContent = "caf\u00e9"; refresh(a);
  const b = structuredClone(input); b.draft.outputContent = "cafe\u0301"; refresh(b);
  assert.equal(a.draft.outputHash, b.draft.outputHash);
  assert.notEqual(hashReplanInput(a), hashReplanInput(b));
});

test("strict input rejects cross-field corruption, missing aliases and normalization drift", async (t) => {
  const changes: Record<string, (v: any) => void> = {
    extra: (v) => { v.extra = true; }, draftAlias: (v) => { v.draft.content = v.draft.outputContent; delete v.draft.outputContent; },
    evidenceAlias: (v) => { v.contextEvidence[0].excerpt = v.contextEvidence[0].content; delete v.contextEvidence[0].content; },
    planHash: (v) => { v.binding.planContentHash = "d".repeat(64); }, outputHash: (v) => { v.draft.outputHash = "d".repeat(64); },
    specHash: (v) => { v.draft.nodeSpecHash = "d".repeat(64); }, basisHash: (v) => { v.draft.executionBasisHash = "d".repeat(64); },
    dependencies: (v) => { v.dependencyOutputs = []; }, duplicateSource: (v) => { v.sources.push(v.sources[0]); },
    badKey: (v) => { v.contextEvidence[0].evidenceKey = `evidence-2-${"b".repeat(64)}`; },
    packet: (v) => { v.binding.contextPacketHash = null; }, confirmation: (v) => { v.execution.confirmation.confirmedBy = 99; },
    changedPrice: (v) => { v.execution.config.inputMicrosPerMillion += 1; },
    feedback: (v) => { v.feedback.normalized = "Invented replacement"; }, planTrim: (v) => { v.plan.objective += " "; },
    illFormedUnicode: (v) => { v.sections[0].content = "\ud800"; }, unknownConfig: (v) => { v.execution.config.baseUrl = "private"; }
  };
  for (const [name, change] of Object.entries(changes)) await t.test(name, () => {
    const { input } = generationFixture(); change(input);
    assert.throws(() => freezeReplanInput(input), ReplanGenerationInputError);
  });
});

test("feedback admission retains original text, bounds normalization expansion and accepts exactly 200", () => {
  const { input, proposal } = generationFixture();
  input.feedback.original = " Ａ\n B "; refresh(input);
  const frozen = freezeReplanInput(input);
  assert.equal(frozen.feedback.original, " Ａ\n B ");
  const compiled = compileReworkProposal(proposal, input);
  assert.equal(compiled.ok, true);
  if (compiled.ok) assert.ok(compiled.value.constraint.startsWith("用户反馈:A B;"));
  input.feedback.original = "x".repeat(200); refresh(input); assert.doesNotThrow(() => freezeReplanInput(input));
  for (const original of ["x".repeat(201), "\ufb03".repeat(67)]) {
    input.feedback.original = original; refresh(input);
    assert.throws(() => freezeReplanInput(input), (e: unknown) => e instanceof ReplanGenerationInputError && e.category === "feedback_too_long");
    assert.deepEqual(compileReworkProposal(proposal, input), { ok: false, category: "feedback_too_long" });
  }
});

test("compiler includes every feedback/action/checkpoint/key and delegates exact impact calculation", () => {
  const { input, proposal } = generationFixture();
  const result = compileReworkProposal(proposal, input);
  assert.ok(result.ok);
  assert.ok(result.value.constraint.includes(input.feedback.normalized));
  for (const text of [...proposal.actions, ...proposal.checkpoints, ...proposal.evidenceKeys]) assert.ok(result.value.constraint.includes(text));
  const applied = applyResearchPlanNodeConstraint({ plan: input.plan, targetNodeKey: "draft", constraint: result.value.constraint });
  assert.equal(result.value.constraintHash, digest(result.value.constraint));
  assert.equal(result.value.basePlanContentHash, input.binding.planContentHash);
  assert.equal(result.value.candidatePlanContentHash, applied.preview.candidatePlanHash);
  assert.equal(result.value.impactHash, applied.preview.impactHash);
  assert.deepEqual(applied.preview.affected, ["draft", "review"]);
  assert.ok(Object.isFrozen(result.value.proposal.actions));
});

test("exactly 500 compiled characters succeeds and 501 explicitly fails without dropping feedback", () => {
  const { input, proposal } = generationFixture();
  proposal.actions = ["a".repeat(60), "b".repeat(60)];
  proposal.checkpoints = ["c".repeat(40), "d".repeat(40)];
  proposal.evidenceKeys = input.contextEvidence.map((row) => row.evidenceKey);
  input.feedback.original = "x"; refresh(input);
  const base = compileReworkProposal(proposal, input); assert.ok(base.ok);
  input.feedback.original = "x".repeat(501 - base.value.constraint.length); refresh(input);
  const exact = compileReworkProposal(proposal, input); assert.ok(exact.ok); assert.equal(exact.value.constraint.length, 500);
  input.feedback.original += "x"; refresh(input);
  assert.deepEqual(compileReworkProposal(proposal, input), { ok: false, category: "constraint_too_long" });
});

test("duplicate instruction and 4000-character capacity failures have explicit distinct results", () => {
  const { input, proposal } = generationFixture();
  const compiled = compileReworkProposal(proposal, input); assert.ok(compiled.ok);
  input.plan = applyResearchPlanNodeConstraint({ plan: input.plan, targetNodeKey: "draft", constraint: compiled.value.constraint }).candidatePlan;
  refresh(input);
  assert.deepEqual(compileReworkProposal(proposal, input), { ok: false, category: "no_change" });
  input.plan.nodes.find((node) => node.key === "draft")!.instructions = "a".repeat(4_000); refresh(input);
  assert.deepEqual(compileReworkProposal(proposal, input), { ok: false, category: "node_instruction_limit" });
});

test("proposal cannot replace feedback or add source/plan/budget fields; evidence keys must already exist", () => {
  const { input, proposal } = generationFixture();
  for (const field of ["feedback", "plan", "budget", "nodeId", "constraint", "reasoning"]) {
    assert.deepEqual(compileReworkProposal({ ...proposal, [field]: "private" }, input), { ok: false, category: "schema_invalid" });
  }
  for (const invalid of [null, "{}", { ...proposal, actions: [] }, { ...proposal, actions: ["x".repeat(61)] },
    { ...proposal, checkpoints: ["x".repeat(41)] }, { ...proposal, actions: [" changed "] },
    { ...proposal, evidenceKeys: [proposal.evidenceKeys[0], proposal.evidenceKeys[0]] }]) {
    assert.deepEqual(compileReworkProposal(invalid, input), { ok: false, category: "schema_invalid" });
  }
  assert.deepEqual(compileReworkProposal({ ...proposal, evidenceKeys: [`evidence-1-${"d".repeat(64)}`] }, input),
    { ok: false, category: "invalid_evidence" });
});

test("no context packet supports explicit evidence-free rework; oversized full input is not clipped", () => {
  const { input, proposal } = generationFixture();
  input.binding.contextPacketId = null; input.binding.contextPacketHash = null; input.contextEvidence = [];
  assert.equal(compileReworkProposal({ ...proposal, evidenceKeys: [] }, input).ok, true);
  input.sections = [0, 1].map((sortOrder) => ({ heading: "Full source", sortOrder, content: "x".repeat(1_000_000) }));
  assert.throws(() => freezeReplanInput(input), (e: unknown) => e instanceof ReplanGenerationInputError && e.category === "input_budget");
});
