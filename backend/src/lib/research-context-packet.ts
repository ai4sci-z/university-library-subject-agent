import { createHash } from "node:crypto";
import { z } from "zod";
import { estimateResearchTokens, normalizedResearchTerms, researchTermJaccard } from "./research-token-budget.js";

export const researchContextKinds = [
  "rule",
  "goal_correction",
  "artifact",
  "blocker",
  "claim_evidence",
  "summary_retrieval",
  "recent_conversation",
  "current_input"
] as const;

export type ResearchContextKind = typeof researchContextKinds[number];
const kindRank = new Map<ResearchContextKind, number>(researchContextKinds.map((kind, index) => [kind, index]));
const stableKey = z.string().trim().min(1).max(255).regex(/^[^\s]+$/);

export const researchContextCandidateSchema = z.object({
  key: stableKey,
  sourceKey: stableKey,
  kind: z.enum(researchContextKinds),
  text: z.string().trim().min(1).max(200_000),
  priority: z.number().int().min(-1_000).max(1_000).default(0),
  relevance: z.number().min(0).max(1).default(0),
  mandatory: z.boolean().default(false),
  referenceHash: z.string().regex(/^[a-f0-9]{64}$/).optional()
}).strict();

export type ResearchContextCandidate = z.infer<typeof researchContextCandidateSchema>;
export type ResearchContextDropReason = "duplicate" | "source_cap" | "budget_exceeded" | "redundant";

export interface ResearchContextSelectedItem extends ResearchContextCandidate {
  tokenCost: number;
  selectionOrder: number;
  mmrScore: number;
  reason: "selected";
}

export interface ResearchContextDroppedItem extends ResearchContextCandidate {
  tokenCost: number;
  mmrScore: number;
  reason: ResearchContextDropReason;
}

export interface ResearchContextPacket {
  schemaVersion: 1;
  maxTokens: number;
  usedTokens: number;
  remainingTokens: number;
  maxItemsPerSource: number;
  selected: ResearchContextSelectedItem[];
  dropped: ResearchContextDroppedItem[];
  coverage: {
    candidateCount: number;
    selectedCount: number;
    candidateSourceCount: number;
    selectedSourceCount: number;
    sourceRatio: number;
    candidateKindCount: number;
    selectedKindCount: number;
    kindRatio: number;
    tokenUtilization: number;
  };
  packetHash: string;
}

export interface ResearchContextPacketOptions {
  maxTokens: number;
  maxItemsPerSource: number;
  redundancyWeight?: number;
  minimumMmrScore?: number;
}

export class ResearchContextPacketError extends Error {
  constructor(public readonly code: "invalid_candidate" | "duplicate_key" | "invalid_budget" | "required_budget_exceeded" | "required_source_cap_exceeded", message: string) {
    super(message);
    this.name = "ResearchContextPacketError";
  }
}

interface PreparedCandidate {
  candidate: ResearchContextCandidate;
  tokenCost: number;
  terms: string[];
  normalizedHash: string;
  required: boolean;
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return Object.fromEntries(entries.map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function canonicalCandidateOrder(left: PreparedCandidate, right: PreparedCandidate): number {
  return (kindRank.get(left.candidate.kind) ?? Number.MAX_SAFE_INTEGER)
    - (kindRank.get(right.candidate.kind) ?? Number.MAX_SAFE_INTEGER)
    || right.candidate.priority - left.candidate.priority
    || right.candidate.relevance - left.candidate.relevance
    || left.candidate.sourceKey.localeCompare(right.candidate.sourceKey)
    || left.candidate.key.localeCompare(right.candidate.key);
}

function maximumSimilarity(candidate: PreparedCandidate, selected: readonly PreparedCandidate[]): number {
  return selected.reduce((highest, item) => Math.max(highest, researchTermJaccard(candidate.terms, item.terms)), 0);
}

function mmr(candidate: PreparedCandidate, selected: readonly PreparedCandidate[], weight: number): number {
  return round((1 - weight) * candidate.candidate.relevance - weight * maximumSimilarity(candidate, selected));
}

function selectionCandidateOrder(
  left: PreparedCandidate,
  right: PreparedCandidate,
  selected: readonly PreparedCandidate[],
  weight: number
): number {
  return (kindRank.get(left.candidate.kind) ?? Number.MAX_SAFE_INTEGER)
    - (kindRank.get(right.candidate.kind) ?? Number.MAX_SAFE_INTEGER)
    || right.candidate.priority - left.candidate.priority
    || mmr(right, selected, weight) - mmr(left, selected, weight)
    || right.candidate.relevance - left.candidate.relevance
    || left.candidate.sourceKey.localeCompare(right.candidate.sourceKey)
    || left.candidate.key.localeCompare(right.candidate.key);
}

function isRequired(candidate: ResearchContextCandidate): boolean {
  return candidate.mandatory || candidate.kind === "rule" || candidate.kind === "current_input";
}

function packetItemBase(item: PreparedCandidate): ResearchContextCandidate & { tokenCost: number } {
  return { ...item.candidate, tokenCost: item.tokenCost };
}

/** Builds a bounded, replayable context manifest. It selects references and text; it does not fetch data. */
export function buildResearchContextPacket(
  candidatesValue: unknown,
  options: ResearchContextPacketOptions
): ResearchContextPacket {
  if (!Number.isInteger(options.maxTokens) || options.maxTokens <= 0
    || !Number.isInteger(options.maxItemsPerSource) || options.maxItemsPerSource <= 0
    || (options.redundancyWeight !== undefined && (options.redundancyWeight < 0 || options.redundancyWeight > 1))
    || (options.minimumMmrScore !== undefined && (options.minimumMmrScore < -1 || options.minimumMmrScore > 1))) {
    throw new ResearchContextPacketError("invalid_budget", "上下文 token、来源上限或 MMR 参数无效");
  }
  const parsed = z.array(researchContextCandidateSchema).max(100_000).safeParse(candidatesValue);
  if (!parsed.success) throw new ResearchContextPacketError("invalid_candidate", "上下文候选不符合严格契约");
  const keys = new Set<string>();
  const prepared = parsed.data.map((candidate) => {
    if (keys.has(candidate.key)) throw new ResearchContextPacketError("duplicate_key", `上下文候选 key 重复：${candidate.key}`);
    keys.add(candidate.key);
    const normalized = candidate.text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
    return {
      candidate,
      tokenCost: estimateResearchTokens(candidate.text),
      terms: normalizedResearchTerms(candidate.text),
      normalizedHash: createHash("sha256").update(normalized).digest("hex"),
      required: isRequired(candidate)
    };
  }).sort(canonicalCandidateOrder);

  const weight = options.redundancyWeight ?? 0.35;
  const minimumMmrScore = options.minimumMmrScore ?? -1;
  const unique: PreparedCandidate[] = [];
  const dropped: ResearchContextDroppedItem[] = [];
  const normalizedHashes = new Set<string>();
  // A required item must not disappear merely because an optional item with an earlier kind has
  // identical text. Within the same requiredness tier, canonical order chooses the survivor.
  const dedupeOrder = [...prepared].sort((left, right) => Number(right.required) - Number(left.required)
    || canonicalCandidateOrder(left, right));
  for (const item of dedupeOrder) {
    if (normalizedHashes.has(item.normalizedHash)) {
      dropped.push({ ...packetItemBase(item), mmrScore: 0, reason: "duplicate" });
    } else {
      normalizedHashes.add(item.normalizedHash);
      unique.push(item);
    }
  }
  unique.sort(canonicalCandidateOrder);

  const selectedPrepared: PreparedCandidate[] = [];
  const selectedRecords = new Map<string, ResearchContextSelectedItem>();
  const sourceCounts = new Map<string, number>();
  let usedTokens = 0;
  let selectionOrder = 0;
  const select = (item: PreparedCandidate, score: number) => {
    selectedPrepared.push(item);
    usedTokens += item.tokenCost;
    sourceCounts.set(item.candidate.sourceKey, (sourceCounts.get(item.candidate.sourceKey) ?? 0) + 1);
    selectedRecords.set(item.candidate.key, {
      ...packetItemBase(item),
      selectionOrder: selectionOrder++,
      mmrScore: score,
      reason: "selected"
    });
  };

  for (const item of unique.filter((candidate) => candidate.required)) {
    if ((sourceCounts.get(item.candidate.sourceKey) ?? 0) >= options.maxItemsPerSource) {
      throw new ResearchContextPacketError("required_source_cap_exceeded", `必选上下文超过来源上限：${item.candidate.sourceKey}`);
    }
    if (usedTokens + item.tokenCost > options.maxTokens) {
      throw new ResearchContextPacketError("required_budget_exceeded", `必选上下文超过 token 硬预算：${item.candidate.key}`);
    }
    select(item, mmr(item, selectedPrepared, weight));
  }

  const pending = unique.filter((candidate) => !candidate.required);
  while (pending.length > 0) {
    pending.sort((left, right) => selectionCandidateOrder(left, right, selectedPrepared, weight));
    const item = pending.shift()!;
    const score = mmr(item, selectedPrepared, weight);
    if ((sourceCounts.get(item.candidate.sourceKey) ?? 0) >= options.maxItemsPerSource) {
      dropped.push({ ...packetItemBase(item), mmrScore: score, reason: "source_cap" });
    } else if (score < minimumMmrScore) {
      dropped.push({ ...packetItemBase(item), mmrScore: score, reason: "redundant" });
    } else if (usedTokens + item.tokenCost > options.maxTokens) {
      dropped.push({ ...packetItemBase(item), mmrScore: score, reason: "budget_exceeded" });
    } else {
      select(item, score);
    }
  }

  const selected = [...selectedRecords.values()].sort((left, right) => {
    const leftPrepared = unique.find((item) => item.candidate.key === left.key)!;
    const rightPrepared = unique.find((item) => item.candidate.key === right.key)!;
    return canonicalCandidateOrder(leftPrepared, rightPrepared);
  });
  dropped.sort((left, right) => {
    const leftPrepared = prepared.find((item) => item.candidate.key === left.key)!;
    const rightPrepared = prepared.find((item) => item.candidate.key === right.key)!;
    return canonicalCandidateOrder(leftPrepared, rightPrepared);
  });
  const candidateSources = new Set(parsed.data.map((item) => item.sourceKey));
  const selectedSources = new Set(selected.map((item) => item.sourceKey));
  const candidateKinds = new Set(parsed.data.map((item) => item.kind));
  const selectedKinds = new Set(selected.map((item) => item.kind));
  const coverage = {
    candidateCount: parsed.data.length,
    selectedCount: selected.length,
    candidateSourceCount: candidateSources.size,
    selectedSourceCount: selectedSources.size,
    sourceRatio: candidateSources.size === 0 ? 1 : round(selectedSources.size / candidateSources.size),
    candidateKindCount: candidateKinds.size,
    selectedKindCount: selectedKinds.size,
    kindRatio: candidateKinds.size === 0 ? 1 : round(selectedKinds.size / candidateKinds.size),
    tokenUtilization: round(usedTokens / options.maxTokens)
  };
  const packetWithoutHash = {
    schemaVersion: 1 as const,
    maxTokens: options.maxTokens,
    usedTokens,
    remainingTokens: options.maxTokens - usedTokens,
    maxItemsPerSource: options.maxItemsPerSource,
    selected,
    dropped,
    coverage
  };
  const packetHash = createHash("sha256").update(stableJson(packetWithoutHash)).digest("hex");
  return { ...packetWithoutHash, packetHash };
}
