import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ResearchExecutionSnapshot } from "./agent-run-store.js";
import type { FrozenResearchSection, FrozenResearchSource } from "./agent-loop.js";
import type { ResearchContextEvidenceItem } from "./research-context-packet-store.js";
import type { ResearchNodeModelUsage } from "./research-node-model.js";
import {
  applyResearchPlanNodeConstraint, normalizeResearchPlanNodeConstraint, researchPlanSchema,
  researchPlanNodeSpecHash, researchPlanExecutionBasisHashes, validateResearchPlan,
  type ResearchPlan
} from "./research-plan-contract.js";

export const REPLAN_GENERATION_CONTRACT_VERSION = "research-replan-generation.v1";
export type Hash = string;
export type Usage = ResearchNodeModelUsage;
export type Reservation = Omit<Usage, "reasoningTokens">;
export interface FrozenReplanInput {
  contractVersion: typeof REPLAN_GENERATION_CONTRACT_VERSION;
  run: { id: number; publicId: string; userId: number; version: number };
  binding: {
    projectId: number; manuscriptId: number; inputRevisionId: number; version: number;
    planId: number; planVersionId: number; planContentHash: Hash;
    contextPacketId: number | null; contextPacketHash: Hash | null;
  };
  planVersionPublicId: string;
  plan: ResearchPlan;
  manuscriptHead: { currentRevisionId: number; version: number };
  inputRevisionHash: Hash;
  draft: {
    id: number; publicId: string; nodeKey: string; version: number;
    nodeSpecHash: Hash; executionBasisHash: Hash; executionInputHash: Hash;
    outputHash: Hash; outputContent: string;
  };
  dependencyOutputs: Array<{ id: number; nodeKey: string; version: number; outputHash: Hash; outputContent: string }>;
  sections: FrozenResearchSection[];
  sources: Array<FrozenResearchSource & { sourceSnapshotId: number }>;
  contextEvidence: Array<ResearchContextEvidenceItem & { evidenceKey: string }>;
  execution: ResearchExecutionSnapshot;
  feedback: { original: string; normalized: string };
}
export interface ReworkProposal {
  schemaVersion: 1;
  actions: string[];
  checkpoints: string[];
  evidenceKeys: string[];
}
export type ReworkFailure = "invalid_json" | "schema_invalid" | "invalid_evidence"
  | "feedback_too_long" | "constraint_too_long" | "node_instruction_limit" | "no_change";
export interface CompiledRework {
  proposal: ReworkProposal;
  constraint: string;
  constraintHash: Hash;
  basePlanContentHash: Hash;
  candidatePlanContentHash: Hash;
  impactHash: Hash;
}
export type Compilation = { ok: true; value: CompiledRework } | { ok: false; category: ReworkFailure };

export class ReplanGenerationInputError extends Error {
  constructor(public readonly category: "invalid_input" | "feedback_too_long" | "input_budget") {
    super("Research replan generation input is invalid or exceeds its limit.");
    this.name = "ReplanGenerationInputError";
  }
}

const id = z.number().int().min(1).max(2_147_483_647);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const key = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const text = (max: number) => z.string().max(max).refine((value) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value));
const output = text(24_000).refine((value) => Boolean(value.trim()) && Buffer.byteLength(value, "utf8") <= 60_000);
const normalize = (value: string) => value.normalize("NFKC").trim().replace(/\s+/gu, " ");
const configSchema = z.strictObject({
  mode: z.literal("model"), modelId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/),
  modelBindingHash: hash, maxOutputTokens: z.number().int().min(1).max(32_768),
  timeoutMs: z.number().int().min(1_000).max(90_000),
  inputMicrosPerMillion: z.number().int().min(0).max(1_000_000_000),
  outputMicrosPerMillion: z.number().int().min(0).max(1_000_000_000)
});
const frozenSchema = z.strictObject({
  contractVersion: z.literal(REPLAN_GENERATION_CONTRACT_VERSION),
  run: z.strictObject({ id, publicId: z.string().uuid(), userId: id, version: z.number().int().min(0).max(2_147_483_646) }),
  binding: z.strictObject({
    projectId: id, manuscriptId: id, inputRevisionId: id, version: id,
    planId: id, planVersionId: id, planContentHash: hash, contextPacketId: id.nullable(), contextPacketHash: hash.nullable()
  }),
  planVersionPublicId: z.string().uuid(), plan: researchPlanSchema,
  manuscriptHead: z.strictObject({ currentRevisionId: id, version: id }), inputRevisionHash: hash,
  draft: z.strictObject({ id, publicId: z.string().uuid(), nodeKey: key, version: id, nodeSpecHash: hash,
    executionBasisHash: hash, executionInputHash: hash, outputHash: hash, outputContent: output }),
  dependencyOutputs: z.array(z.strictObject({ id, nodeKey: key, version: id, outputHash: hash, outputContent: output })).max(12),
  sections: z.array(z.strictObject({ heading: text(1_000), content: text(1_000_000), sortOrder: z.number().int() })).max(2_000),
  sources: z.array(z.strictObject({ sourceSnapshotId: id, title: text(4_000), doi: text(1_000).nullable(),
    provider: text(1_000), contentHash: hash })).max(2_000),
  contextEvidence: z.array(z.strictObject({ kind: z.enum(["chunk", "summary"]), sourceTitle: text(4_000),
    level: z.enum(["chunk", "section", "document"]), content: text(1_000_000), contentHash: hash,
    estimatedTokens: count, evidenceKey: z.string().regex(/^evidence-[1-9][0-9]*-[0-9a-f]{64}$/) })).max(2_000),
  execution: z.strictObject({ mode: z.literal("model"), config: configSchema,
    limits: z.strictObject({ maxTokens: count.refine((value) => value > 0), maxCostMicros: count,
      maxWallTimeMs: count.refine((value) => value > 0) }),
    confirmation: z.strictObject({ configHash: hash, confirmedBy: id, confirmedAt: z.string().datetime() }) }),
  feedback: z.strictObject({ original: text(200).min(1), normalized: text(200).min(1) })
});

function digest(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex"); }
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, ordered(item)]));
  return value;
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
}
// Match existing hashStructured(string) without importing the database-backed agent loop.
function legacyOutputHash(value: string) { return digest(JSON.stringify(value.normalize("NFC").replace(/\s+/g, " ").trim())); }

export function freezeReplanInput(raw: unknown): Readonly<FrozenReplanInput> {
  const feedback = raw && typeof raw === "object" ? (raw as { feedback?: { original?: unknown } }).feedback?.original : undefined;
  if (typeof feedback === "string" && (feedback.length > 200 || normalize(feedback).length > 200)) {
    throw new ReplanGenerationInputError("feedback_too_long");
  }
  const parsed = frozenSchema.safeParse(raw);
  if (!parsed.success || !isDeepStrictEqual(raw, parsed.data)) throw new ReplanGenerationInputError("invalid_input");
  const value = parsed.data;
  const invalid = () => { throw new ReplanGenerationInputError("invalid_input"); };
  if (!normalize(value.feedback.original) || normalize(value.feedback.original) !== value.feedback.normalized
    || (value.binding.contextPacketId === null) !== (value.binding.contextPacketHash === null)
    || (value.binding.contextPacketId === null && value.contextEvidence.length > 0)) invalid();
  let built: ReturnType<typeof validateResearchPlan>;
  try { built = validateResearchPlan(value.plan); } catch { return invalid(); }
  const target = built.plan.nodes.find((node) => node.key === value.draft.nodeKey);
  if (!target || target.kind !== "draft" || built.contentHash !== value.binding.planContentHash
    || researchPlanNodeSpecHash(target) !== value.draft.nodeSpecHash
    || researchPlanExecutionBasisHashes(built.plan)[target.key] !== value.draft.executionBasisHash
    || legacyOutputHash(value.draft.outputContent) !== value.draft.outputHash) return invalid();
  const upstream = value.dependencyOutputs;
  if (upstream.length !== target.dependsOn.length || new Set(upstream.map((row) => row.nodeKey)).size !== upstream.length
    || new Set([value.draft.id, ...upstream.map((row) => row.id)]).size !== upstream.length + 1
    || upstream.some((row) => !target.dependsOn.includes(row.nodeKey) || legacyOutputHash(row.outputContent) !== row.outputHash)
    || new Set(value.sources.map((row) => row.sourceSnapshotId)).size !== value.sources.length
    || value.contextEvidence.some((row, index) => row.evidenceKey !== `evidence-${index + 1}-${row.contentHash}`
      || (row.kind === "chunk") !== (row.level === "chunk"))) invalid();
  const config = Object.fromEntries(Object.entries(value.execution.config).sort(([a], [b]) => a.localeCompare(b)));
  const confirmationHash = digest(JSON.stringify({ version: "research-execution-confirmation-v1", config }));
  if (value.execution.confirmation.configHash !== confirmationHash
    || value.execution.confirmation.confirmedBy !== value.run.userId) invalid();
  // The manifest is private persisted input, bounded separately from the actual request reservation.
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > 2_000_000) throw new ReplanGenerationInputError("input_budget");
  return deepFreeze(value);
}

export function hashReplanInput(input: FrozenReplanInput): Hash {
  return digest(JSON.stringify(ordered(freezeReplanInput(input))));
}

const normalizedText = (max: number) => text(max).min(1).refine((value) => value === normalize(value));
export const reworkProposalSchema = z.strictObject({
  schemaVersion: z.literal(1), actions: z.array(normalizedText(60)).min(1).max(2),
  checkpoints: z.array(normalizedText(40)).min(1).max(2),
  evidenceKeys: z.array(z.string().regex(/^evidence-[1-9][0-9]*-[0-9a-f]{64}$/)).max(2)
}).refine((value) => new Set(value.evidenceKeys).size === value.evidenceKeys.length);

export function compileReworkProposal(raw: unknown, frozen: FrozenReplanInput): Compilation {
  let input: Readonly<FrozenReplanInput>;
  try { input = freezeReplanInput(frozen); } catch (error) {
    return { ok: false, category: error instanceof ReplanGenerationInputError && error.category === "feedback_too_long"
      ? "feedback_too_long" : "schema_invalid" };
  }
  const parsed = reworkProposalSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, category: "schema_invalid" };
  const proposal = parsed.data;
  const known = new Set(input.contextEvidence.map((row) => row.evidenceKey));
  if (proposal.evidenceKeys.some((key) => !known.has(key))) return { ok: false, category: "invalid_evidence" };
  const constraint = `用户反馈：${input.feedback.normalized}；重做要求：${proposal.actions.join("；")}；检查点：${proposal.checkpoints.join("；")}`
    + (proposal.evidenceKeys.length ? `；证据：${proposal.evidenceKeys.join("；")}` : "");
  if (constraint.length > 500) return { ok: false, category: "constraint_too_long" };
  try {
    const applied = applyResearchPlanNodeConstraint({ plan: input.plan, targetNodeKey: input.draft.nodeKey,
      constraint: normalizeResearchPlanNodeConstraint(constraint) });
    if (!applied.changed) return { ok: false, category: "no_change" };
    return { ok: true, value: deepFreeze({ proposal, constraint: applied.normalizedConstraint,
      constraintHash: digest(applied.normalizedConstraint), basePlanContentHash: applied.preview.basePlanHash,
      candidatePlanContentHash: applied.preview.candidatePlanHash, impactHash: applied.preview.impactHash }) };
  } catch {
    return { ok: false, category: "node_instruction_limit" };
  }
}
