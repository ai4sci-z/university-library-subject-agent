import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const nodeKey = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const positiveBudget = z.number().int().positive();

export const researchPlanNodeSchema = z.object({
  key: nodeKey,
  title: z.string().trim().min(1).max(255),
  kind: z.enum(["clarify", "retrieve", "analyze", "outline", "draft", "review", "export"]),
  dependsOn: z.array(nodeKey).max(12).default([]),
  instructions: z.string().trim().min(1).max(4_000),
  requiresUserApproval: z.boolean().default(false),
  sourceRequirements: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  budget: z.object({
    maxTokens: positiveBudget.max(1_000_000),
    maxWallTimeMs: positiveBudget.max(86_400_000),
    maxToolCalls: positiveBudget.max(100)
  }).strict()
}).strict();

export const researchPlanSchema = z.object({
  schemaVersion: z.literal(1),
  executionBasisVersion: z.literal(2).optional(),
  objective: z.string().trim().min(1).max(4_000),
  constraints: z.array(z.string().trim().min(1).max(500)).max(30).default([]),
  deliverables: z.array(z.object({
    key: nodeKey,
    title: z.string().trim().min(1).max(255),
    kind: z.enum(["chat_text", "word"]),
    description: z.string().trim().min(1).max(1_000)
  }).strict()).min(1).max(20),
  sourceRequirements: z.array(z.string().trim().min(1).max(500)).max(30).default([]),
  budget: z.object({
    maxTokens: positiveBudget.max(10_000_000),
    maxCostMicros: z.number().int().min(0).max(10_000_000_000),
    maxWallTimeMs: positiveBudget.max(7 * 86_400_000),
    maxToolCalls: positiveBudget.max(1_000),
    maxConcurrency: positiveBudget.max(8)
  }).strict(),
  successCriteria: z.array(z.string().trim().min(1).max(1_000)).min(1).max(30),
  nodes: z.array(researchPlanNodeSchema).min(1).max(64)
}).strict();

export type ResearchPlan = z.infer<typeof researchPlanSchema>;
export type ResearchPlanNode = z.infer<typeof researchPlanNodeSchema>;

export const researchApprovalNodeKeysSchema = z.array(nodeKey).max(64)
  .refine((keys) => new Set(keys).size === keys.length, "确认节点不能重复");

export function applyResearchPlanApprovalPolicy(value: unknown, requiredNodeKeys: string[]) {
  const validated = validateResearchPlan(value);
  const keys = researchApprovalNodeKeysSchema.safeParse(requiredNodeKeys);
  if (!keys.success) throw new ResearchPlanContractError("invalid_schema", "执行前确认节点不合法");
  const required = new Set(keys.data);
  const existing = new Set(validated.plan.nodes.map((node) => node.key));
  if (keys.data.some((key) => !existing.has(key))) {
    throw new ResearchPlanContractError("unknown_node", "执行前确认包含不属于当前计划的节点");
  }
  const dependencies = new Set(validated.plan.nodes.flatMap((node) => node.dependsOn));
  if (validated.plan.nodes.some((node) => node.kind === "review" && !dependencies.has(node.key) && !required.has(node.key))) {
    throw new ResearchPlanContractError("unsupported_change", "最终复核节点必须保留执行前人工确认");
  }
  return validateResearchPlan({ ...validated.plan,
    nodes: validated.plan.nodes.map((node) => ({ ...node, requiresUserApproval: required.has(node.key) }))
  });
}

export const RESEARCH_PLAN_IMPACT_SCHEMA_VERSION = "research-plan-impact.v1" as const;
export const RESEARCH_PLAN_GLOBAL_REPLACEMENT_IMPACT_SCHEMA_VERSION = "research-plan-global-replacement-impact.v1" as const;
export const RESEARCH_PLAN_RUNTIME_CONSTRAINT_PREFIX = "[运行中追加约束] ";

export const researchPlanGlobalReplacementTargetSchema = z.object({
  rootReplanId: z.string().uuid(),
  replanId: z.string().uuid(),
  constraintHash: z.string().regex(/^[a-f0-9]{64}$/),
  index: z.number().int().min(0).max(29)
}).strict();

/** The store must verify immutable run/replan/version lineage before supplying this target. */
export type ResearchPlanGlobalReplacementTarget = z.infer<typeof researchPlanGlobalReplacementTargetSchema>;

export interface ResearchPlanNodeImpact {
  key: string;
  baseNodeSpecHash: string;
  candidateNodeSpecHash: string;
  baseExecutionBasisHash: string;
  candidateExecutionBasisHash: string;
  directChanged: boolean;
  affected: boolean;
  reusable: boolean;
}

interface ResearchPlanImpactDetails {
  schemaVersion: typeof RESEARCH_PLAN_IMPACT_SCHEMA_VERSION | typeof RESEARCH_PLAN_GLOBAL_REPLACEMENT_IMPACT_SCHEMA_VERSION;
  operation?: "replace";
  replacement?: ResearchPlanGlobalReplacementTarget;
  basePlanHash: string;
  candidatePlanHash: string;
  directChanged: string[];
  affected: string[];
  reusable: string[];
  nodes: ResearchPlanNodeImpact[];
  impactHash: string;
}

type ResearchPlanImpactTarget =
  | { scope?: "node"; targetNodeKey: string }
  | { scope: "plan"; targetNodeKey: null };

export type ResearchPlanImpactPreview = ResearchPlanImpactDetails & ResearchPlanImpactTarget;

export type ResearchPlanImpactPreviewInput = {
  basePlan: unknown;
  candidatePlan: unknown;
} & ResearchPlanImpactTarget;

export interface ResearchPlanNodeConstraintApplication {
  candidatePlan: ResearchPlan;
  targetNodeKey: string;
  normalizedConstraint: string;
  changed: boolean;
  preview: Extract<ResearchPlanImpactPreview, { targetNodeKey: string }>;
}

export interface ResearchPlanGlobalConstraintApplication {
  candidatePlan: ResearchPlan;
  targetNodeKey: null;
  normalizedConstraint: string;
  changed: boolean;
  preview: Extract<ResearchPlanImpactPreview, { scope: "plan" }>;
}

export type ResearchPlanGlobalReplacementImpactPreview = Extract<ResearchPlanImpactPreview, { scope: "plan" }> & {
  schemaVersion: typeof RESEARCH_PLAN_GLOBAL_REPLACEMENT_IMPACT_SCHEMA_VERSION;
  operation: "replace";
  replacement: ResearchPlanGlobalReplacementTarget;
};

export interface ResearchPlanGlobalReplacementInput {
  plan: unknown;
  constraint: unknown;
  target: ResearchPlanGlobalReplacementTarget;
}

export interface ResearchPlanGlobalReplacementPreviewInput {
  basePlan: unknown;
  candidatePlan: unknown;
  target: ResearchPlanGlobalReplacementTarget;
}

export interface ResearchPlanGlobalReplacementApplication extends ResearchPlanGlobalConstraintApplication {
  preview: ResearchPlanGlobalReplacementImpactPreview;
}

export class ResearchPlanContractError extends Error {
  constructor(public readonly code: "invalid_schema" | "duplicate_key" | "unknown_dependency" | "unknown_node" | "self_dependency" | "cycle" | "budget_exceeded" | "invalid_constraint" | "unsupported_change", message: string) {
    super(message);
    this.name = "ResearchPlanContractError";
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
  return createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex");
}

function assertUnique(keys: string[], label: string): void {
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) throw new ResearchPlanContractError("duplicate_key", `${label}存在重复标识：${key}`);
    seen.add(key);
  }
}

export function validateResearchPlan(value: unknown): { plan: ResearchPlan; topologicalOrder: string[]; contentHash: string } {
  const parsed = researchPlanSchema.safeParse(value);
  if (!parsed.success) throw new ResearchPlanContractError("invalid_schema", "研究计划结构不符合版本化契约");
  const plan = parsed.data;
  assertUnique(plan.deliverables.map((item) => item.key), "交付物");
  assertUnique(plan.nodes.map((item) => item.key), "计划节点");

  const nodes = new Map(plan.nodes.map((node) => [node.key, node]));
  const incoming = new Map<string, number>(plan.nodes.map((node) => [node.key, 0]));
  const outgoing = new Map<string, string[]>(plan.nodes.map((node) => [node.key, []]));
  for (const node of plan.nodes) {
    assertUnique(node.dependsOn, `节点 ${node.key} 的依赖`);
    for (const dependency of node.dependsOn) {
      if (dependency === node.key) throw new ResearchPlanContractError("self_dependency", `节点 ${node.key} 不能依赖自身`);
      if (!nodes.has(dependency)) throw new ResearchPlanContractError("unknown_dependency", `节点 ${node.key} 引用了不存在的依赖 ${dependency}`);
      incoming.set(node.key, (incoming.get(node.key) ?? 0) + 1);
      outgoing.get(dependency)!.push(node.key);
    }
  }

  const ready = [...incoming.entries()].filter(([, count]) => count === 0).map(([key]) => key).sort();
  const topologicalOrder: string[] = [];
  while (ready.length) {
    const current = ready.shift()!;
    topologicalOrder.push(current);
    for (const child of [...outgoing.get(current)!].sort()) {
      const count = (incoming.get(child) ?? 0) - 1;
      incoming.set(child, count);
      if (count === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }
  if (topologicalOrder.length !== plan.nodes.length) throw new ResearchPlanContractError("cycle", "研究计划 DAG 存在循环依赖");

  const totals = plan.nodes.reduce((sum, node) => ({
    maxTokens: sum.maxTokens + node.budget.maxTokens,
    maxWallTimeMs: sum.maxWallTimeMs + node.budget.maxWallTimeMs,
    maxToolCalls: sum.maxToolCalls + node.budget.maxToolCalls
  }), { maxTokens: 0, maxWallTimeMs: 0, maxToolCalls: 0 });
  if (totals.maxTokens > plan.budget.maxTokens || totals.maxWallTimeMs > plan.budget.maxWallTimeMs
    || totals.maxToolCalls > plan.budget.maxToolCalls) {
    throw new ResearchPlanContractError("budget_exceeded", "节点预算总和超过计划硬预算");
  }

  return { plan, topologicalOrder, contentHash: stableHash(plan) };
}

/**
 * 节点自身的权威规格哈希。它包括依赖边，但不包括任何运行时输出；调用方不能用
 * 客户端声称的 changedKeys 替代该哈希比较。
 */
export function researchPlanNodeSpecHash(node: ResearchPlanNode): string {
  return stableHash(researchPlanNodeSchema.parse(node));
}

/**
 * 逐节点执行依据哈希：own spec + 每条直接依赖的 execution basis。
 * v2 另外绑定全局权威上下文；未带 marker 的历史计划保持原算法。
 */
export function researchPlanExecutionBasisHashes(value: unknown): Record<string, string> {
  const { plan, topologicalOrder } = validateResearchPlan(value);
  const nodes = new Map(plan.nodes.map((node) => [node.key, node]));
  const result: Record<string, string> = {};
  const { nodes: _nodes, executionBasisVersion, ...globalContext } = plan;
  const globalContextHash = executionBasisVersion === 2 ? stableHash(globalContext) : undefined;
  for (const key of topologicalOrder) {
    const node = nodes.get(key)!;
    const dependencies = [...node.dependsOn].sort().map((dependencyKey) => ({
      key: dependencyKey,
      executionBasisHash: result[dependencyKey]
    }));
    const basis = { nodeSpecHash: researchPlanNodeSpecHash(node), dependencies };
    result[key] = stableHash(globalContextHash === undefined ? basis : {
      executionBasisVersion: 2, globalContextHash, ...basis
    });
  }
  return result;
}

function normalizeConstraintText(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ");
}

export function normalizeResearchPlanNodeConstraint(value: unknown): string {
  if (typeof value !== "string") {
    throw new ResearchPlanContractError("invalid_constraint", "运行中追加约束必须是文本");
  }
  const normalized = normalizeConstraintText(value);
  if (!normalized || normalized.length > 500) {
    throw new ResearchPlanContractError("invalid_constraint", "运行中追加约束必须为 1 到 500 个字符");
  }
  return normalized;
}

function assertSameFirstSlicePlanShape(base: ResearchPlan, candidate: ResearchPlan, targetNodeKey: string): void {
  const baseTopLevel = { ...base, nodes: undefined };
  const candidateTopLevel = { ...candidate, nodes: undefined };
  if (stableHash(baseTopLevel) !== stableHash(candidateTopLevel)) {
    throw new ResearchPlanContractError("unsupported_change", "首片不允许修改目标、交付物、顶层约束、来源要求、预算或成功标准");
  }

  const baseNodes = new Map(base.nodes.map((node) => [node.key, node]));
  const candidateNodes = new Map(candidate.nodes.map((node) => [node.key, node]));
  if (!baseNodes.has(targetNodeKey)) {
    throw new ResearchPlanContractError("unknown_node", `未知计划节点：${targetNodeKey}`);
  }
  if (baseNodes.size !== candidateNodes.size || [...baseNodes.keys()].some((key) => !candidateNodes.has(key))) {
    throw new ResearchPlanContractError("unsupported_change", "首片不允许新增、删除或改名计划节点");
  }

  for (const [key, baseNode] of baseNodes) {
    const candidateNode = candidateNodes.get(key)!;
    if (key !== targetNodeKey) {
      if (researchPlanNodeSpecHash(baseNode) !== researchPlanNodeSpecHash(candidateNode)) {
        throw new ResearchPlanContractError("unsupported_change", `首片不允许修改非目标节点：${key}`);
      }
      continue;
    }
    const { instructions: baseInstructions, ...baseRest } = baseNode;
    const { instructions: candidateInstructions, ...candidateRest } = candidateNode;
    if (stableHash(baseRest) !== stableHash(candidateRest)) {
      throw new ResearchPlanContractError("unsupported_change", "首片只允许向目标节点 instructions 追加约束");
    }
    if (candidateInstructions === baseInstructions) continue;
    const prefix = `${baseInstructions}\n\n${RESEARCH_PLAN_RUNTIME_CONSTRAINT_PREFIX}`;
    if (!candidateInstructions.startsWith(prefix)) {
      throw new ResearchPlanContractError("unsupported_change", "目标节点 instructions 只能追加规范化约束");
    }
    const appended = candidateInstructions.slice(prefix.length);
    if (normalizeResearchPlanNodeConstraint(appended) !== appended) {
      throw new ResearchPlanContractError("unsupported_change", "目标节点追加约束不是规范化文本");
    }
  }
}

function assertGlobalConstraintPlanShape(base: ResearchPlan, candidate: ResearchPlan): boolean {
  if (stableHash(base) === stableHash(candidate)) return false;
  const constraints = base.constraints ?? [];
  const candidateConstraints = candidate.constraints ?? [];
  if (candidate.executionBasisVersion !== 2 || candidateConstraints.length !== constraints.length + 1) {
    throw new ResearchPlanContractError("unsupported_change", "全局修订只允许追加一条约束并启用 v2 执行依据");
  }
  const appended = candidateConstraints[candidateConstraints.length - 1]!;
  if (normalizeResearchPlanNodeConstraint(appended) !== appended
    || constraints.some((constraint) => normalizeConstraintText(constraint) === appended)) {
    throw new ResearchPlanContractError("unsupported_change", "全局修订只能追加一条未重复的规范化约束");
  }
  const expected = { ...base, executionBasisVersion: 2, constraints: [...constraints, appended] };
  if (stableHash(expected) !== stableHash(candidate)) {
    throw new ResearchPlanContractError("unsupported_change", "全局修订不允许修改已有约束、其他顶层字段或节点");
  }
  return true;
}

/**
 * 比较旧/新计划并生成不可变影响预览，只允许追加节点或全局约束。
 * 节点预览保持历史序列化形状；只有全局预览显式携带 scope。
 */
export function buildResearchPlanImpactPreview(
  input: Extract<ResearchPlanImpactPreviewInput, { scope: "plan" }>
): Extract<ResearchPlanImpactPreview, { scope: "plan" }>;
export function buildResearchPlanImpactPreview(
  input: Extract<ResearchPlanImpactPreviewInput, { targetNodeKey: string }>
): Extract<ResearchPlanImpactPreview, { targetNodeKey: string }>;
export function buildResearchPlanImpactPreview(input: ResearchPlanImpactPreviewInput): ResearchPlanImpactPreview;
export function buildResearchPlanImpactPreview(input: ResearchPlanImpactPreviewInput): ResearchPlanImpactPreview {
  const base = validateResearchPlan(input.basePlan);
  const candidate = validateResearchPlan(input.candidatePlan);
  let globalChanged = false;
  if (input.scope === "plan") {
    if (input.targetNodeKey !== null) {
      throw new ResearchPlanContractError("unsupported_change", "全局修订不能指定目标节点");
    }
    // Compare raw, schema-validated values so trimming cannot conceal a forbidden edit.
    globalChanged = assertGlobalConstraintPlanShape(input.basePlan as ResearchPlan, input.candidatePlan as ResearchPlan);
  } else {
    if ((input.scope !== undefined && input.scope !== "node") || typeof input.targetNodeKey !== "string") {
      throw new ResearchPlanContractError("unsupported_change", "节点修订必须指定目标节点");
    }
    assertSameFirstSlicePlanShape(base.plan, candidate.plan, input.targetNodeKey);
  }

  const baseNodes = new Map(base.plan.nodes.map((node) => [node.key, node]));
  const candidateNodes = new Map(candidate.plan.nodes.map((node) => [node.key, node]));
  const baseExecution = researchPlanExecutionBasisHashes(base.plan);
  const candidateExecution = researchPlanExecutionBasisHashes(candidate.plan);
  const keys = [...candidate.topologicalOrder];
  const nodes = keys.map((key): ResearchPlanNodeImpact => {
    const baseNodeSpecHash = researchPlanNodeSpecHash(baseNodes.get(key)!);
    const candidateNodeSpecHash = researchPlanNodeSpecHash(candidateNodes.get(key)!);
    const directChanged = globalChanged || baseNodeSpecHash !== candidateNodeSpecHash;
    const affected = baseExecution[key] !== candidateExecution[key];
    return {
      key,
      baseNodeSpecHash,
      candidateNodeSpecHash,
      baseExecutionBasisHash: baseExecution[key]!,
      candidateExecutionBasisHash: candidateExecution[key]!,
      directChanged,
      affected,
      reusable: !affected
    };
  });
  const withoutHash = {
    schemaVersion: RESEARCH_PLAN_IMPACT_SCHEMA_VERSION,
    targetNodeKey: input.targetNodeKey,
    basePlanHash: base.contentHash,
    candidatePlanHash: candidate.contentHash,
    directChanged: nodes.filter((node) => node.directChanged).map((node) => node.key),
    affected: nodes.filter((node) => node.affected).map((node) => node.key),
    reusable: nodes.filter((node) => node.reusable).map((node) => node.key),
    nodes
  };
  const targeted = input.scope === "plan"
    ? { ...withoutHash, scope: "plan" as const, targetNodeKey: null }
    : { ...withoutHash, targetNodeKey: input.targetNodeKey };
  return { ...targeted, impactHash: stableHash(targeted) };
}

/** 服务端节点约束入口；客户端只提供 node key 与约束文本。 */
export function applyResearchPlanNodeConstraint(input: {
  plan: unknown;
  targetNodeKey: string;
  constraint: unknown;
}): ResearchPlanNodeConstraintApplication {
  const base = validateResearchPlan(input.plan).plan;
  const target = base.nodes.find((node) => node.key === input.targetNodeKey);
  if (!target) throw new ResearchPlanContractError("unknown_node", `未知计划节点：${input.targetNodeKey}`);
  const normalizedConstraint = normalizeResearchPlanNodeConstraint(input.constraint);
  const appendedLine = `${RESEARCH_PLAN_RUNTIME_CONSTRAINT_PREFIX}${normalizedConstraint}`;
  const alreadyApplied = target.instructions.split("\n\n").includes(appendedLine);
  const candidatePlan: ResearchPlan = {
    ...base,
    deliverables: base.deliverables.map((item) => ({ ...item })),
    budget: { ...base.budget },
    nodes: base.nodes.map((node) => node.key !== input.targetNodeKey || alreadyApplied ? {
      ...node, dependsOn: [...node.dependsOn], sourceRequirements: [...node.sourceRequirements], budget: { ...node.budget }
    } : {
      ...node,
      dependsOn: [...node.dependsOn],
      sourceRequirements: [...node.sourceRequirements],
      budget: { ...node.budget },
      instructions: `${node.instructions}\n\n${appendedLine}`
    })
  };
  if (candidatePlan.nodes.find((node) => node.key === input.targetNodeKey)!.instructions.length > 4_000) {
    throw new ResearchPlanContractError("invalid_constraint", "追加约束后节点 instructions 超过 4000 个字符");
  }
  const preview = buildResearchPlanImpactPreview({
    basePlan: base,
    candidatePlan,
    targetNodeKey: input.targetNodeKey
  });
  return {
    candidatePlan,
    targetNodeKey: input.targetNodeKey,
    normalizedConstraint,
    changed: preview.directChanged.length > 0,
    preview
  };
}

export function applyResearchPlanGlobalConstraint(input: {
  plan: unknown;
  constraint: unknown;
}): ResearchPlanGlobalConstraintApplication {
  const base = validateResearchPlan(input.plan).plan;
  const normalizedConstraint = normalizeResearchPlanNodeConstraint(input.constraint);
  const alreadyApplied = base.constraints.some((constraint) => normalizeConstraintText(constraint) === normalizedConstraint);
  const candidatePlan = alreadyApplied ? base : validateResearchPlan({
    ...base,
    constraints: [...base.constraints, normalizedConstraint],
    executionBasisVersion: 2
  }).plan;
  const preview = buildResearchPlanImpactPreview({
    basePlan: base, candidatePlan, scope: "plan", targetNodeKey: null
  });
  return { candidatePlan, targetNodeKey: null, normalizedConstraint, changed: preview.directChanged.length > 0, preview };
}

function validateGlobalReplacementTarget(base: ResearchPlan, value: unknown): ResearchPlanGlobalReplacementTarget {
  const parsed = researchPlanGlobalReplacementTargetSchema.safeParse(value);
  if (!parsed.success) {
    throw new ResearchPlanContractError("invalid_constraint", "全局替换目标必须包含合法的修订标识、约束哈希与原始索引");
  }
  if (base.executionBasisVersion !== 2) {
    throw new ResearchPlanContractError("unsupported_change", "全局替换要求当前计划使用 v2 执行依据");
  }
  const target = parsed.data;
  const current = base.constraints?.[target.index];
  if (typeof current !== "string" || normalizeResearchPlanNodeConstraint(current) !== current
    || createHash("sha256").update(current).digest("hex") !== target.constraintHash) {
    throw new ResearchPlanContractError("invalid_constraint", "全局替换目标与原始索引处的规范化约束及哈希不符");
  }
  return target;
}

function assertGlobalReplacementUnique(base: ResearchPlan, target: ResearchPlanGlobalReplacementTarget, constraint: string): void {
  if (base.constraints.some((current, index) => index !== target.index && normalizeConstraintText(current) === constraint)) {
    throw new ResearchPlanContractError("invalid_constraint", "全局替换不能与其他当前约束重复");
  }
}

/** Validate the exact raw edit; parsing must not hide trimming, defaults or changes outside the target slot. */
export function buildResearchPlanGlobalReplacementPreview(
  input: ResearchPlanGlobalReplacementPreviewInput
): ResearchPlanGlobalReplacementImpactPreview {
  const base = validateResearchPlan(input.basePlan);
  const candidate = validateResearchPlan(input.candidatePlan);
  const rawBase = input.basePlan as ResearchPlan;
  const rawCandidate = input.candidatePlan as ResearchPlan;
  const target = validateGlobalReplacementTarget(rawBase, input.target);
  const replacement = rawCandidate.constraints?.[target.index];
  const normalizedConstraint = normalizeResearchPlanNodeConstraint(replacement);
  if (replacement !== normalizedConstraint) {
    throw new ResearchPlanContractError("unsupported_change", "全局替换候选约束必须是规范化文本");
  }
  assertGlobalReplacementUnique(rawBase, target, normalizedConstraint);
  const expected = {
    ...rawBase,
    constraints: rawBase.constraints.map((constraint, index) => index === target.index ? normalizedConstraint : constraint)
  };
  if (!isDeepStrictEqual(expected, rawCandidate)) {
    throw new ResearchPlanContractError("unsupported_change", "全局替换只允许修改原始索引处的一条约束，其他字段与顺序必须保持不变");
  }

  const changed = rawBase.constraints[target.index] !== normalizedConstraint;
  const baseNodes = new Map(base.plan.nodes.map((node) => [node.key, node]));
  const candidateNodes = new Map(candidate.plan.nodes.map((node) => [node.key, node]));
  const baseExecution = researchPlanExecutionBasisHashes(base.plan);
  const candidateExecution = researchPlanExecutionBasisHashes(candidate.plan);
  const nodes = candidate.topologicalOrder.map((key): ResearchPlanNodeImpact => {
    const affected = baseExecution[key] !== candidateExecution[key];
    return {
      key,
      baseNodeSpecHash: researchPlanNodeSpecHash(baseNodes.get(key)!),
      candidateNodeSpecHash: researchPlanNodeSpecHash(candidateNodes.get(key)!),
      baseExecutionBasisHash: baseExecution[key]!,
      candidateExecutionBasisHash: candidateExecution[key]!,
      directChanged: changed,
      affected,
      reusable: !affected
    };
  });
  const withoutHash = {
    schemaVersion: RESEARCH_PLAN_GLOBAL_REPLACEMENT_IMPACT_SCHEMA_VERSION,
    scope: "plan" as const,
    operation: "replace" as const,
    replacement: target,
    targetNodeKey: null,
    basePlanHash: base.contentHash,
    candidatePlanHash: candidate.contentHash,
    directChanged: nodes.filter((node) => node.directChanged).map((node) => node.key),
    affected: nodes.filter((node) => node.affected).map((node) => node.key),
    reusable: nodes.filter((node) => node.reusable).map((node) => node.key),
    nodes
  };
  return { ...withoutHash, impactHash: stableHash(withoutHash) };
}

/** Target identity and ownership come from the store, never from matching text or an inferred initial index. */
export function replaceResearchPlanGlobalConstraint(input: ResearchPlanGlobalReplacementInput): ResearchPlanGlobalReplacementApplication {
  validateResearchPlan(input.plan);
  const base = input.plan as ResearchPlan;
  const target = validateGlobalReplacementTarget(base, input.target);
  const normalizedConstraint = normalizeResearchPlanNodeConstraint(input.constraint);
  assertGlobalReplacementUnique(base, target, normalizedConstraint);
  const candidatePlan = structuredClone(base);
  candidatePlan.constraints[target.index] = normalizedConstraint;
  const preview = buildResearchPlanGlobalReplacementPreview({ basePlan: base, candidatePlan, target });
  return { candidatePlan, targetNodeKey: null, normalizedConstraint, changed: preview.directChanged.length > 0, preview };
}

/** 用户修改一个或多个节点后，只重跑这些节点及其传递下游；已确认的无关上游保持不变。 */
export function affectedResearchPlanNodes(plan: ResearchPlan, changedKeys: string[]): string[] {
  const known = new Set(plan.nodes.map((node) => node.key));
  for (const key of changedKeys) if (!known.has(key)) throw new ResearchPlanContractError("unknown_dependency", `未知计划节点：${key}`);
  const outgoing = new Map<string, string[]>(plan.nodes.map((node) => [node.key, []]));
  for (const node of plan.nodes) for (const dependency of node.dependsOn) outgoing.get(dependency)?.push(node.key);
  const affected = new Set(changedKeys);
  const queue = [...changedKeys];
  while (queue.length) {
    for (const child of outgoing.get(queue.shift()!) ?? []) {
      if (!affected.has(child)) { affected.add(child); queue.push(child); }
    }
  }
  return plan.nodes.map((node) => node.key).filter((key) => affected.has(key));
}
