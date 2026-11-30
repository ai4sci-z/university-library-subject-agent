import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { agentRunReplans, researchPlanVersions } from "../db/schema.js";
import {
  applyResearchPlanGlobalConstraint, applyResearchPlanNodeConstraint,
  replaceResearchPlanGlobalConstraint, validateResearchPlan,
  type ResearchPlanGlobalReplacementTarget
} from "./research-plan-contract.js";

type Replan = typeof agentRunReplans.$inferSelect;
type PlanVersion = typeof researchPlanVersions.$inferSelect;

export class ResearchConstraintLineageError extends Error {
  constructor() { super("运行约束历史无法校验，请刷新后重试或新建运行"); }
}

export interface ActiveResearchGlobalConstraint extends ResearchPlanGlobalReplacementTarget {
  internalReplanId: number;
  constraint: string;
}

export function researchGlobalReplacementTarget(value: ActiveResearchGlobalConstraint): ResearchPlanGlobalReplacementTarget {
  return { rootReplanId: value.rootReplanId, replanId: value.replanId, constraintHash: value.constraintHash, index: value.index };
}

// Replay only approved edges of this run. An equal string or an older approved
// record is not proof that a constraint is still the current editable version.
export function deriveActiveResearchGlobalConstraints(input: {
  projectId: number; runId: number; planId: number;
  currentVersionId: number; currentContentHash: string; replanCount: number;
  replans: Replan[]; versions: PlanVersion[];
}): ActiveResearchGlobalConstraint[] {
  try {
    function require(condition: unknown): asserts condition {
      if (!condition) throw new ResearchConstraintLineageError();
    }
    require(Number.isInteger(input.replanCount) && input.replanCount >= 0 && input.replanCount <= 10);
    require(input.replans.length === input.replanCount);
    const versions = new Map(input.versions.map((version) => [version.id, version]));
    const byCandidate = new Map<number, Replan>();
    for (const row of input.replans) {
      require(row.projectId === input.projectId && row.runId === input.runId && row.planId === input.planId
        && row.status === "approved" && !byCandidate.has(row.candidatePlanVersionId));
      require(createHash("sha256").update(row.constraintText).digest("hex") === row.constraintHash);
      byCandidate.set(row.candidatePlanVersionId, row);
    }
    const current = versions.get(input.currentVersionId);
    require(current && current.projectId === input.projectId && current.planId === input.planId
      && current.contentHash === input.currentContentHash
      && validateResearchPlan(current.planJson).contentHash === input.currentContentHash);
    const chain: Replan[] = [], visited = new Set<number>();
    let cursor = input.currentVersionId;
    while (byCandidate.has(cursor)) {
      require(!visited.has(cursor) && chain.length < 10);
      visited.add(cursor);
      const row = byCandidate.get(cursor)!;
      chain.push(row);
      cursor = row.basePlanVersionId;
    }
    require(chain.length === input.replans.length);
    const active = new Map<number, ActiveResearchGlobalConstraint>();
    for (const row of chain.reverse()) {
      const base = versions.get(row.basePlanVersionId), candidate = versions.get(row.candidatePlanVersionId);
      require(base && candidate && base.projectId === input.projectId && candidate.projectId === input.projectId
        && base.planId === input.planId && candidate.planId === input.planId
        && candidate.parentVersionId === base.id
        && ["approved", "superseded"].includes(base.status) && ["approved", "superseded"].includes(candidate.status)
        && base.contentHash === row.basePlanContentHash && candidate.contentHash === row.candidatePlanContentHash);
      const parsedBase = validateResearchPlan(base.planJson), parsedCandidate = validateResearchPlan(candidate.planJson);
      require(parsedBase.contentHash === base.contentHash && parsedCandidate.contentHash === candidate.contentHash);
      let applied: ReturnType<typeof applyResearchPlanGlobalConstraint> | ReturnType<typeof replaceResearchPlanGlobalConstraint>;
      if (row.operation === "replace") {
        require(row.scope === "plan" && row.targetNodeKey === null && row.replacesReplanId !== null
          && row.replacesConstraintHash !== null);
        const target = [...active.values()].find((value) => value.internalReplanId === row.replacesReplanId);
        require(target && target.constraintHash === row.replacesConstraintHash);
        applied = replaceResearchPlanGlobalConstraint({ plan: base.planJson, constraint: row.constraintText,
          target: researchGlobalReplacementTarget(target) });
        active.set(target.index, { ...target, replanId: row.publicId, internalReplanId: row.id,
          constraintHash: row.constraintHash, constraint: row.constraintText });
      } else {
        require(row.operation === "append" && row.replacesReplanId === null && row.replacesConstraintHash === null);
        if (row.scope === "plan") {
          require(row.targetNodeKey === null);
          applied = applyResearchPlanGlobalConstraint({ plan: base.planJson, constraint: row.constraintText });
          const index = parsedBase.plan.constraints.length;
          require(!active.has(index));
          active.set(index, { rootReplanId: row.publicId, replanId: row.publicId, internalReplanId: row.id,
            constraintHash: row.constraintHash, constraint: row.constraintText, index });
        } else {
          require(row.scope === "node" && typeof row.targetNodeKey === "string");
          const node = applyResearchPlanNodeConstraint({ plan: base.planJson, targetNodeKey: row.targetNodeKey,
            constraint: row.constraintText });
          require(node.changed && node.preview.candidatePlanHash === candidate.contentHash
            && node.preview.impactHash === row.impactHash && isDeepStrictEqual(node.candidatePlan, candidate.planJson));
          continue;
        }
      }
      require(applied.changed && applied.preview.candidatePlanHash === candidate.contentHash
        && applied.preview.impactHash === row.impactHash && isDeepStrictEqual(applied.candidatePlan, candidate.planJson));
    }
    for (const value of active.values()) require(current.planJson &&
      validateResearchPlan(current.planJson).plan.constraints[value.index] === value.constraint);
    return [...active.values()].sort((left, right) => left.index - right.index);
  } catch { throw new ResearchConstraintLineageError(); }
}
