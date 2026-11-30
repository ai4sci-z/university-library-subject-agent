import { createHash } from "node:crypto";
import {
  researchPlanExecutionBasisHashes, researchPlanNodeSpecHash, validateResearchPlan
} from "../../src/lib/research-plan-contract.ts";
import { bindResearchNodeExecutorConfig, type ResearchNodeModelDependencies } from "../../src/lib/research-node-model.ts";
import type { FrozenReplanInput, ReworkProposal } from "../../src/lib/research-replan-generation-contract.ts";
import type { LLMTransportDialect } from "../../src/lib/llm-provider-transport.ts";
import type { ModelOption } from "../../src/lib/model-registry.ts";

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const legacyHash = (text: string) => digest(JSON.stringify(text.normalize("NFC").replace(/\s+/g, " ").trim()));
export function refresh(input: FrozenReplanInput): FrozenReplanInput {
  const built = validateResearchPlan(input.plan);
  input.plan = built.plan;
  input.binding.planContentHash = built.contentHash;
  input.draft.nodeSpecHash = researchPlanNodeSpecHash(input.plan.nodes.find((node) => node.key === input.draft.nodeKey)!);
  input.draft.executionBasisHash = researchPlanExecutionBasisHashes(input.plan)[input.draft.nodeKey]!;
  input.draft.outputHash = legacyHash(input.draft.outputContent);
  for (const row of input.dependencyOutputs) row.outputHash = legacyHash(row.outputContent);
  const config = Object.fromEntries(Object.entries(input.execution.config).sort(([a], [b]) => a.localeCompare(b)));
  input.execution.confirmation!.configHash = digest(JSON.stringify({ version: "research-execution-confirmation-v1", config }));
  input.feedback.normalized = input.feedback.original.normalize("NFKC").trim().replace(/\s+/gu, " ");
  return input;
}
export function generationFixture(dialect: LLMTransportDialect = "openai_chat_completions") {
  const model: ModelOption = { id: "replan-fixture", label: "Replan fixture", family: "fixture", provider: "fixture", hint: "",
    baseUrl: "http://127.0.0.1:1/v1", model: "private-model", apiKeyEnv: "UNUSED_REPLAN_FIXTURE_KEY",
    transport: dialect, reasoning: false, priority: 0 };
  const deps: ResearchNodeModelDependencies = {
    findModel: () => model, assertModelAllowed: () => undefined, resolveApiKey: () => "private-fixture-value",
    providerUserId: (userId) => `fixture_${userId}`,
    fetch: async () => { throw new Error("No external request is allowed in this fixture"); }
  };
  const config = bindResearchNodeExecutorConfig({ mode: "model", modelId: model.id, maxOutputTokens: 1_024,
    timeoutMs: 1_000, inputMicrosPerMillion: 1_000_001, outputMicrosPerMillion: 2_000_001 }, deps);
  const hash = "a".repeat(64);
  const plan = validateResearchPlan({ schemaVersion: 1, objective: "Compare supplied findings.", constraints: ["Preserve uncertainty."],
    deliverables: [{ key: "text", title: "Findings", kind: "chat_text", description: "Reviewable draft." }],
    sourceRequirements: [], budget: { maxTokens: 300_000, maxCostMicros: 1_000_000, maxWallTimeMs: 60_000, maxToolCalls: 3, maxConcurrency: 1 },
    successCriteria: ["Use supplied evidence."], nodes: [
      { key: "retrieve", title: "Evidence", kind: "retrieve", dependsOn: [], instructions: "Read supplied evidence.", requiresUserApproval: false },
      { key: "draft", title: "Draft", kind: "draft", dependsOn: ["retrieve"], instructions: "Write a complete draft.", requiresUserApproval: false },
      { key: "review", title: "Review", kind: "review", dependsOn: ["draft"], instructions: "Review findings.", requiresUserApproval: true }
    ].map((node) => ({ ...node, sourceRequirements: [], budget: { maxTokens: 100_000, maxWallTimeMs: 20_000, maxToolCalls: 1 } })) }).plan;
  const input = refresh({ contractVersion: "research-replan-generation.v1",
    run: { id: 1, publicId: "11111111-1111-4111-8111-111111111111", userId: 2, version: 3 },
    binding: { projectId: 3, manuscriptId: 4, inputRevisionId: 5, version: 1, planId: 6, planVersionId: 7,
      planContentHash: hash, contextPacketId: 8, contextPacketHash: hash },
    planVersionPublicId: "22222222-2222-4222-8222-222222222222", plan,
    manuscriptHead: { currentRevisionId: 5, version: 1 }, inputRevisionHash: hash,
    draft: { id: 10, publicId: "33333333-3333-4333-8333-333333333333", nodeKey: "draft", version: 2,
      nodeSpecHash: hash, executionBasisHash: hash, executionInputHash: hash, outputHash: hash,
      outputContent: "The old draft has  exact spacing.\n\nIt overstates the findings." },
    dependencyOutputs: [{ id: 9, nodeKey: "retrieve", version: 2, outputHash: hash, outputContent: "Evidence is uncertain." }],
    sections: [{ heading: "Baseline", content: "Original  manuscript.\n\nSecond paragraph.", sortOrder: 0 }],
    sources: [{ sourceSnapshotId: 11, title: "Frozen source", doi: null, provider: "fixture", contentHash: hash }],
    contextEvidence: ["b", "c"].map((letter, index) => ({ kind: "chunk" as const, sourceTitle: "Frozen source",
      level: "chunk" as const, content: "Limited  evidence.\n", contentHash: letter.repeat(64), estimatedTokens: 12,
      evidenceKey: `evidence-${index + 1}-${letter.repeat(64)}` })),
    execution: { mode: "model", config: { ...config }, limits: { maxTokens: 300_000, maxCostMicros: 1_000_000, maxWallTimeMs: 60_000 },
      confirmation: { configHash: hash, confirmedBy: 2, confirmedAt: "2026-09-19T00:00:00.000Z" } },
    feedback: { original: "  Retain uncertainties.\nAvoid overstatement.  ", normalized: "" } });
  const proposal: ReworkProposal = { schemaVersion: 1, actions: ["Distinguish evidence from inference."],
    checkpoints: ["Check every factual claim."], evidenceKeys: [input.contextEvidence[0]!.evidenceKey] };
  return { input, proposal, deps, model };
}
export function responsePayload(dialect: LLMTransportDialect, content: string): Record<string, any> {
  if (dialect === "openai_responses") return { status: "completed", output: [{ type: "message", status: "completed",
    content: [{ type: "output_text", text: content }] }], usage: { input_tokens: 100, output_tokens: 40, output_tokens_details: { reasoning_tokens: 5 } } };
  if (dialect === "anthropic_messages") return { stop_reason: "end_turn", content: [{ type: "text", text: content }],
    usage: { input_tokens: 70, cache_read_input_tokens: 20, cache_creation_input_tokens: 10, output_tokens: 40 } };
  return { choices: [{ finish_reason: "stop", message: { content } }],
    usage: { prompt_tokens: 100, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 5 } } };
}

export function validFrozenReplanInput(): FrozenReplanInput {
  return generationFixture().input;
}

export function validReworkProposal(): ReworkProposal {
  return generationFixture().proposal;
}
