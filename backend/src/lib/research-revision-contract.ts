import { z } from "zod";
import { sha256 } from "./manuscript-sections.js";

export const RESEARCH_REVISION_SCHEMA_VERSION = "research-revision-patch-v1";
export const RESEARCH_REVISION_RUBRIC_VERSION = "research-revision-rubric-v1";

const sectionKeySchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/);
const evidenceKeySchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/);

export const researchRevisionPatchIntentSchema = z.enum([
  "factual",
  "logic",
  "structure",
  "style",
  "terminology"
]);

export const researchRevisionGeneratorOutputSchema = z.strictObject({
  summary: z.string().trim().min(1).max(1_000),
  patches: z.array(z.strictObject({
    sectionKey: sectionKeySchema,
    start: z.number().int().min(0),
    end: z.number().int().min(0),
    before: z.string().max(20_000),
    // 空字符串表示有意识地删除该基线区间；仍由 no-op、范围与人工逐项决策门禁约束。
    replacement: z.string().max(20_000),
    intent: researchRevisionPatchIntentSchema,
    rationale: z.string().trim().min(1).max(1_000),
    evidenceKeys: z.array(evidenceKeySchema).max(20)
  })).min(1).max(20)
});

export const researchRevisionReviewerOutputSchema = z.strictObject({
  overall: z.enum(["approve", "revise", "reject"]),
  summary: z.string().trim().min(1).max(1_000),
  findings: z.array(z.strictObject({
    patchKey: z.string().regex(/^[0-9a-f]{64}$/),
    severity: z.enum(["info", "warning", "error"]),
    category: z.enum(["evidence", "logic", "structure", "style", "terminology", "instruction"]),
    message: z.string().trim().min(1).max(1_000),
    evidenceKeys: z.array(evidenceKeySchema).max(20)
  })).max(100),
  patchReviews: z.array(z.strictObject({
    patchKey: z.string().regex(/^[0-9a-f]{64}$/),
    recommendation: z.enum(["accept", "reject"]),
    reason: z.string().trim().min(1).max(1_000),
    evidenceKeys: z.array(evidenceKeySchema).max(20)
  })).min(1).max(20)
});

export type ResearchRevisionGeneratorOutput = z.infer<typeof researchRevisionGeneratorOutputSchema>;
export type ResearchRevisionReviewerOutput = z.infer<typeof researchRevisionReviewerOutputSchema>;

export interface ResearchRevisionBaseSection {
  sectionKey: string;
  heading: string;
  content: string;
  contentHash: string;
}

export interface MaterializedResearchRevisionPatch {
  patchKey: string;
  ordinal: number;
  sectionKey: string;
  start: number;
  end: number;
  before: string;
  beforeHash: string;
  replacement: string;
  replacementHash: string;
  intent: z.infer<typeof researchRevisionPatchIntentSchema>;
  rationale: string;
  evidenceKeys: string[];
}

export interface MaterializedResearchRevisionPatchSet {
  schemaVersion: typeof RESEARCH_REVISION_SCHEMA_VERSION;
  baseSectionHash: string;
  summary: string;
  patchSetHash: string;
  patches: MaterializedResearchRevisionPatch[];
}

export interface MaterializedResearchRevisionReview {
  rubricVersion: typeof RESEARCH_REVISION_RUBRIC_VERSION;
  overall: ResearchRevisionReviewerOutput["overall"];
  summary: string;
  reviewHash: string;
  findings: ResearchRevisionReviewerOutput["findings"];
  patchReviews: ResearchRevisionReviewerOutput["patchReviews"];
}

export class ResearchRevisionContractError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ResearchRevisionContractError";
  }
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

function stableHash(value: unknown): string {
  return sha256(JSON.stringify(stableValue(value)));
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function assertEvidenceKeys(keys: readonly string[], allowedEvidenceKeys: ReadonlySet<string>): string[] {
  const normalized = uniqueSorted(keys);
  for (const key of normalized) {
    if (!allowedEvidenceKeys.has(key)) {
      throw new ResearchRevisionContractError("unknown_evidence", "补丁引用了不属于当前授权证据集的 evidence key");
    }
  }
  return normalized;
}

export function materializeResearchRevisionPatchSet(input: {
  baseSection: ResearchRevisionBaseSection;
  allowedEvidenceKeys: readonly string[];
  output: ResearchRevisionGeneratorOutput;
}): MaterializedResearchRevisionPatchSet {
  const parsed = researchRevisionGeneratorOutputSchema.safeParse(input.output);
  if (!parsed.success) {
    throw new ResearchRevisionContractError("schema_invalid", "生成器输出不符合严格补丁契约");
  }
  const baseSectionHash = sha256(input.baseSection.content);
  if (baseSectionHash !== input.baseSection.contentHash) {
    throw new ResearchRevisionContractError("base_hash_mismatch", "目标章节基线哈希不一致");
  }
  const allowedEvidenceKeys = new Set(input.allowedEvidenceKeys);
  let replacementCharacters = 0;
  const patches = parsed.data.patches.map((patch) => {
    if (patch.sectionKey !== input.baseSection.sectionKey) {
      throw new ResearchRevisionContractError("foreign_section", "补丁不得修改目标章节以外的正文");
    }
    if (patch.end <= patch.start || patch.end > input.baseSection.content.length) {
      throw new ResearchRevisionContractError("invalid_range", "补丁区间不在目标章节基线范围内");
    }
    const before = input.baseSection.content.slice(patch.start, patch.end);
    if (before !== patch.before) {
      throw new ResearchRevisionContractError("before_mismatch", "补丁 before 与精确基线区间不一致");
    }
    if (patch.replacement === before) {
      throw new ResearchRevisionContractError("no_op", "补丁不得用相同文本替换基线正文");
    }
    const evidenceKeys = assertEvidenceKeys(patch.evidenceKeys, allowedEvidenceKeys);
    if (patch.intent === "factual" && evidenceKeys.length === 0) {
      throw new ResearchRevisionContractError("evidence_required", "事实性补丁必须绑定至少一个授权证据");
    }
    replacementCharacters += patch.replacement.length;
    const identity = {
      sectionKey: patch.sectionKey,
      start: patch.start,
      end: patch.end,
      beforeHash: sha256(before),
      replacementHash: sha256(patch.replacement),
      intent: patch.intent,
      rationale: patch.rationale,
      evidenceKeys
    };
    return {
      patchKey: stableHash(identity),
      ordinal: 0,
      sectionKey: patch.sectionKey,
      start: patch.start,
      end: patch.end,
      before,
      beforeHash: identity.beforeHash,
      replacement: patch.replacement,
      replacementHash: identity.replacementHash,
      intent: patch.intent,
      rationale: patch.rationale,
      evidenceKeys
    };
  }).sort((left, right) => left.start - right.start || left.end - right.end || left.patchKey.localeCompare(right.patchKey));
  if (replacementCharacters > 80_000) {
    throw new ResearchRevisionContractError("replacement_budget", "补丁替换文本超过单次修订预算");
  }
  for (let index = 0; index < patches.length; index += 1) {
    const patch = patches[index]!;
    patch.ordinal = index;
    const previous = patches[index - 1];
    if (previous && patch.start < previous.end) {
      throw new ResearchRevisionContractError("overlap", "补丁区间不得重叠");
    }
    if (previous && patch.patchKey === previous.patchKey) {
      throw new ResearchRevisionContractError("duplicate_patch", "补丁标识不得重复");
    }
  }
  const patchSetHash = stableHash({
    schemaVersion: RESEARCH_REVISION_SCHEMA_VERSION,
    baseSectionHash,
    summary: parsed.data.summary,
    patches: patches.map(({ ordinal, ...patch }) => ({ ordinal, ...patch }))
  });
  return {
    schemaVersion: RESEARCH_REVISION_SCHEMA_VERSION,
    baseSectionHash,
    summary: parsed.data.summary,
    patchSetHash,
    patches
  };
}

export function materializeResearchRevisionReview(input: {
  patchSet: MaterializedResearchRevisionPatchSet;
  allowedEvidenceKeys: readonly string[];
  output: ResearchRevisionReviewerOutput;
}): MaterializedResearchRevisionReview {
  const parsed = researchRevisionReviewerOutputSchema.safeParse(input.output);
  if (!parsed.success) {
    throw new ResearchRevisionContractError("review_schema_invalid", "评审器输出不符合严格 rubric 契约");
  }
  const patchKeys = new Set(input.patchSet.patches.map((patch) => patch.patchKey));
  const allowedEvidenceKeys = new Set(input.allowedEvidenceKeys);
  const seenReviews = new Set<string>();
  const patchReviews = parsed.data.patchReviews.map((review) => {
    if (!patchKeys.has(review.patchKey)) {
      throw new ResearchRevisionContractError("unknown_patch", "评审器引用了未知补丁");
    }
    if (seenReviews.has(review.patchKey)) {
      throw new ResearchRevisionContractError("duplicate_review", "每个补丁只能有一条评审结论");
    }
    seenReviews.add(review.patchKey);
    return { ...review, evidenceKeys: assertEvidenceKeys(review.evidenceKeys, allowedEvidenceKeys) };
  }).sort((left, right) => left.patchKey.localeCompare(right.patchKey));
  if (seenReviews.size !== patchKeys.size) {
    throw new ResearchRevisionContractError("incomplete_review", "评审器必须逐项覆盖全部补丁");
  }
  const findings = parsed.data.findings.map((finding) => {
    if (!patchKeys.has(finding.patchKey)) {
      throw new ResearchRevisionContractError("unknown_patch", "评审 finding 引用了未知补丁");
    }
    return { ...finding, evidenceKeys: assertEvidenceKeys(finding.evidenceKeys, allowedEvidenceKeys) };
  }).sort((left, right) => left.patchKey.localeCompare(right.patchKey)
    || left.severity.localeCompare(right.severity)
    || left.category.localeCompare(right.category)
    || left.message.localeCompare(right.message));
  if (parsed.data.overall === "approve" && patchReviews.some((review) => review.recommendation === "reject")) {
    throw new ResearchRevisionContractError("review_inconsistent", "整体通过不能同时拒绝任一补丁");
  }
  const reviewHash = stableHash({
    rubricVersion: RESEARCH_REVISION_RUBRIC_VERSION,
    patchSetHash: input.patchSet.patchSetHash,
    overall: parsed.data.overall,
    summary: parsed.data.summary,
    findings,
    patchReviews
  });
  return {
    rubricVersion: RESEARCH_REVISION_RUBRIC_VERSION,
    overall: parsed.data.overall,
    summary: parsed.data.summary,
    reviewHash,
    findings,
    patchReviews
  };
}

export function applyResearchRevisionPatchDecisions(input: {
  baseContent: string;
  expectedBaseSectionHash: string;
  patches: readonly MaterializedResearchRevisionPatch[];
  decisions: readonly { patchKey: string; decision: "accept" | "reject" }[];
}): { content: string; contentHash: string; acceptedPatchKeys: string[]; rejectedPatchKeys: string[] } {
  if (sha256(input.baseContent) !== input.expectedBaseSectionHash) {
    throw new ResearchRevisionContractError("base_hash_mismatch", "人工决策所基于的章节已变化");
  }
  const decisionMap = new Map<string, "accept" | "reject">();
  for (const decision of input.decisions) {
    if (decisionMap.has(decision.patchKey)) {
      throw new ResearchRevisionContractError("duplicate_decision", "每个补丁只能有一个人工决定");
    }
    decisionMap.set(decision.patchKey, decision.decision);
  }
  if (decisionMap.size !== input.patches.length || input.patches.some((patch) => !decisionMap.has(patch.patchKey))) {
    throw new ResearchRevisionContractError("incomplete_decision", "必须逐项接受或拒绝全部补丁");
  }
  let content = input.baseContent;
  const acceptedPatchKeys: string[] = [];
  const rejectedPatchKeys: string[] = [];
  for (const patch of [...input.patches].sort((left, right) => right.start - left.start)) {
    if (content.slice(patch.start, patch.end) !== patch.before) {
      throw new ResearchRevisionContractError("before_mismatch", "补丁应用前基线区间已变化");
    }
    if (decisionMap.get(patch.patchKey) === "accept") {
      content = `${content.slice(0, patch.start)}${patch.replacement}${content.slice(patch.end)}`;
      acceptedPatchKeys.push(patch.patchKey);
    } else {
      rejectedPatchKeys.push(patch.patchKey);
    }
  }
  acceptedPatchKeys.sort();
  rejectedPatchKeys.sort();
  return { content, contentHash: sha256(content), acceptedPatchKeys, rejectedPatchKeys };
}
