import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { agentRunReplans, researchPlanVersions, researchReplanGenerationJobs } from "../db/schema.js";
import type { AgentRunTransaction } from "./agent-run-store.js";
import { generatedReplanVisible } from "./research-replan-generation-store.js";
import { ResearchPlanContentUnavailableError } from "./research-plan-errors.js";

type Database = Pick<AgentRunTransaction, "select">;

export async function generatedPlanContentVisible(database: Database, projectId: number, versionId: number): Promise<boolean> {
  const [version] = await database.select({ id: researchPlanVersions.id, planId: researchPlanVersions.planId })
    .from(researchPlanVersions).where(and(eq(researchPlanVersions.projectId, projectId), eq(researchPlanVersions.id, versionId)))
    .limit(1);
  if (!version) return false;
  const generated = await database.select({ replanId: agentRunReplans.id, versionId: agentRunReplans.candidatePlanVersionId })
    .from(researchReplanGenerationJobs).innerJoin(agentRunReplans, eq(agentRunReplans.id, researchReplanGenerationJobs.outputReplanId))
    .where(and(eq(researchReplanGenerationJobs.projectId, projectId), eq(researchReplanGenerationJobs.planId, version.planId),
      eq(agentRunReplans.projectId, projectId), eq(agentRunReplans.planId, version.planId)));
  if (!generated.length) return true;
  const versions = await database.select({ id: researchPlanVersions.id, parentId: researchPlanVersions.parentVersionId,
    modelAlias: researchPlanVersions.modelAlias, promptVersion: researchPlanVersions.promptVersion })
    .from(researchPlanVersions).where(and(eq(researchPlanVersions.projectId, projectId), eq(researchPlanVersions.planId, version.planId)));
  const byId = new Map(versions.map((row) => [row.id, row]));
  const seen = new Set<number>();
  let currentId: number | null = version.id;
  while (currentId !== null) {
    if (seen.has(currentId)) return false;
    seen.add(currentId);
    const current = byId.get(currentId);
    if (!current) return false;
    for (const origin of generated.filter((row) => row.versionId === currentId)) {
      if (!await generatedReplanVisible(database, origin.replanId)) return false;
    }
    // Ordinary revise builds a new deterministic plan instead of inheriting old node instructions.
    if (current.modelAlias === "deterministic-v1" && current.promptVersion === "research-plan-deterministic-v1") break;
    currentId = current.parentId;
  }
  return true;
}

export async function assertGeneratedPlanContentVisible(database: Database, projectId: number, versionId: number): Promise<void> {
  if (!await generatedPlanContentVisible(database, projectId, versionId)) {
    throw new TRPCError({ code: "CONFLICT", message: "计划引用的重做建议来源已失效，请重新整理资料并创建计划",
      cause: new ResearchPlanContentUnavailableError() });
  }
}
