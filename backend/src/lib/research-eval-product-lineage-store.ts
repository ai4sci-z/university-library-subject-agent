import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  agentRunResearchBindings,
  agentRunResearchSources,
  agentRuns,
  claimEvidence,
  evidenceRegions,
  manuscriptProposalSections,
  manuscriptProposals,
  manuscriptRevisions,
  researchClaims,
  researchCorpusSources,
  researchSourceObjects,
  researchSources,
  sourceSnapshots
} from "../db/schema.js";
import { researchEvalSha256 } from "./research-eval-canary.js";
import {
  buildResearchEvalProductLineage,
  researchEvalResearchBindingHash,
  type ResearchEvalProductLineageReceipt
} from "./research-eval-product-lineage.js";

export type ResearchEvalProductLineageIncompleteReason =
  | "run_not_terminal"
  | "binding_or_artifact_missing"
  | "artifact_not_agent_owned"
  | "source_lineage_missing"
  | "source_archived"
  | "claim_lineage_missing"
  | "evidence_lineage_missing"
  | "claim_without_evidence"
  | "evidence_outside_frozen_sources"
  | "fulltext_evidence_unavailable";

export type ResearchEvalProductLineageInspection =
  | { status: "ready"; receipt: ResearchEvalProductLineageReceipt }
  | { status: "incomplete"; reason: ResearchEvalProductLineageIncompleteReason };

type ResearchEvalProductLineageReader = Pick<typeof db, "select">;

/**
 * Reuses the product's authoritative immutable lineage tables. This function is
 * internal: the caller must already hold project authorization and should lock
 * the Agent binding before using the returned receipt as a frozen eval input.
 * No raw claim, evidence excerpt, source URL, prompt or answer is returned.
 */
export async function inspectResearchEvalProductLineageWithReader(input: {
  reader: ResearchEvalProductLineageReader;
  projectId: number;
  agentRunId: number;
  lockRows?: boolean;
}): Promise<ResearchEvalProductLineageInspection> {
  const identityQuery = input.reader.select({
    runStatus: agentRuns.status,
    binding: agentRunResearchBindings,
    inputRevisionHash: manuscriptRevisions.contentHash,
    proposalId: manuscriptProposals.id,
    proposalAgentRunId: manuscriptProposals.agentRunId,
    proposalKind: manuscriptProposals.proposalKind,
    outputProposalHash: manuscriptProposals.contentHash
  }).from(agentRuns)
    .innerJoin(agentRunResearchBindings, eq(agentRunResearchBindings.runId, agentRuns.id))
    .innerJoin(manuscriptRevisions, and(
      eq(manuscriptRevisions.projectId, agentRunResearchBindings.projectId),
      eq(manuscriptRevisions.manuscriptId, agentRunResearchBindings.manuscriptId),
      eq(manuscriptRevisions.id, agentRunResearchBindings.inputRevisionId)
    ))
    .innerJoin(manuscriptProposals, and(
      eq(manuscriptProposals.projectId, agentRunResearchBindings.projectId),
      eq(manuscriptProposals.manuscriptId, agentRunResearchBindings.manuscriptId),
      eq(manuscriptProposals.id, agentRunResearchBindings.outputProposalId)
    ))
    .where(and(
      eq(agentRuns.id, input.agentRunId),
      eq(agentRunResearchBindings.projectId, input.projectId)
    ));
  const [identity] = input.lockRows
    ? await identityQuery.for("share").limit(1)
    : await identityQuery.limit(1);
  if (!identity) return { status: "incomplete", reason: "binding_or_artifact_missing" };
  if (identity.runStatus !== "completed" && identity.runStatus !== "partial") {
    return { status: "incomplete", reason: "run_not_terminal" };
  }
  if (identity.proposalKind !== "agent" || identity.proposalAgentRunId !== input.agentRunId) {
    return { status: "incomplete", reason: "artifact_not_agent_owned" };
  }

  const sourceQuery = input.reader.select({
    snapshotId: sourceSnapshots.id,
    canonicalKey: researchSources.canonicalKey,
    contentHash: sourceSnapshots.contentHash,
    snapshotType: sourceSnapshots.snapshotType,
    provider: sourceSnapshots.provider,
    parserVersion: sourceSnapshots.parserVersion,
    archivedAt: researchSources.archivedAt
  }).from(agentRunResearchSources)
    .innerJoin(sourceSnapshots, and(
      eq(sourceSnapshots.projectId, agentRunResearchSources.projectId),
      eq(sourceSnapshots.id, agentRunResearchSources.sourceSnapshotId)
    ))
    .innerJoin(researchSources, and(
      eq(researchSources.projectId, sourceSnapshots.projectId),
      eq(researchSources.id, sourceSnapshots.sourceId)
    ))
    .where(and(
      eq(agentRunResearchSources.runId, input.agentRunId),
      eq(agentRunResearchSources.projectId, input.projectId)
    ));
  const sourceRows = input.lockRows ? await sourceQuery.for("share") : await sourceQuery;
  if (sourceRows.length === 0) return { status: "incomplete", reason: "source_lineage_missing" };
  if (sourceRows.some((row) => row.archivedAt !== null)) return { status: "incomplete", reason: "source_archived" };
  const sourceHashById = new Map(sourceRows.map((row) => [row.snapshotId, researchEvalSha256({
    canonicalKey: row.canonicalKey,
    contentHash: row.contentHash,
    snapshotType: row.snapshotType,
    provider: row.provider,
    parserVersion: row.parserVersion
  })]));

  const claimQuery = input.reader.select({ id: researchClaims.id, claimHash: researchClaims.claimHash })
    .from(researchClaims).where(and(
      eq(researchClaims.projectId, input.projectId),
      eq(researchClaims.manuscriptId, identity.binding.manuscriptId),
      eq(researchClaims.revisionId, identity.binding.inputRevisionId),
      isNull(researchClaims.archivedAt)
    ));
  const claimRows = input.lockRows ? await claimQuery.for("share") : await claimQuery;
  if (claimRows.length === 0) return { status: "incomplete", reason: "claim_lineage_missing" };
  const claimHashById = new Map(claimRows.map((row) => [row.id, row.claimHash]));

  const evidenceQuery = input.reader.select({
    claimId: claimEvidence.claimId,
    sourceSnapshotId: claimEvidence.sourceSnapshotId,
    evidenceKey: claimEvidence.evidenceKey,
    evidenceKind: claimEvidence.evidenceKind,
    supportType: claimEvidence.supportType,
    regionContentHash: evidenceRegions.contentHash,
    regionLocatorHash: evidenceRegions.locatorHash,
    originChunkId: evidenceRegions.originChunkId,
    corpusStatus: researchCorpusSources.status,
    corpusRevokedAt: researchCorpusSources.revokedAt,
    objectRevokedAt: researchSourceObjects.revokedAt,
    objectDeletedAt: researchSourceObjects.deletedAt
  }).from(claimEvidence)
    .innerJoin(researchClaims, and(
      eq(researchClaims.projectId, claimEvidence.projectId),
      eq(researchClaims.id, claimEvidence.claimId)
    ))
    .leftJoin(evidenceRegions, and(
      eq(evidenceRegions.projectId, claimEvidence.projectId),
      eq(evidenceRegions.id, claimEvidence.evidenceRegionId)
    ))
    .leftJoin(researchCorpusSources, and(
      eq(researchCorpusSources.projectId, evidenceRegions.projectId),
      eq(researchCorpusSources.id, evidenceRegions.corpusSourceId)
    ))
    .leftJoin(researchSourceObjects, and(
      eq(researchSourceObjects.projectId, researchCorpusSources.projectId),
      eq(researchSourceObjects.id, researchCorpusSources.objectId)
    ))
    .where(and(
      eq(claimEvidence.projectId, input.projectId),
      inArray(claimEvidence.claimId, claimRows.map((row) => row.id))
    ));
  const evidenceRows = input.lockRows ? await evidenceQuery.for("share") : await evidenceQuery;
  if (evidenceRows.length === 0) return { status: "incomplete", reason: "evidence_lineage_missing" };
  if (new Set(evidenceRows.map((row) => row.claimId)).size !== claimRows.length) {
    return { status: "incomplete", reason: "claim_without_evidence" };
  }
  if (evidenceRows.some((row) => !sourceHashById.has(row.sourceSnapshotId))) {
    return { status: "incomplete", reason: "evidence_outside_frozen_sources" };
  }
  if (evidenceRows.some((row) => row.evidenceKind === "fulltext" && (
    row.originChunkId === null || row.corpusStatus !== "ready" || row.corpusRevokedAt !== null
    || row.objectRevokedAt !== null || row.objectDeletedAt !== null
  ))) {
    return { status: "incomplete", reason: "fulltext_evidence_unavailable" };
  }

  const proposalSectionsQuery = input.reader.select({
    sectionKey: manuscriptProposalSections.sectionKey,
    sortOrder: manuscriptProposalSections.sortOrder,
    contentHash: manuscriptProposalSections.contentHash
  }).from(manuscriptProposalSections).where(and(
    eq(manuscriptProposalSections.projectId, input.projectId),
    eq(manuscriptProposalSections.manuscriptId, identity.binding.manuscriptId),
    eq(manuscriptProposalSections.proposalId, identity.proposalId)
  ));
  const proposalSections = input.lockRows
    ? await proposalSectionsQuery.for("share")
    : await proposalSectionsQuery;
  if (proposalSections.length === 0) return { status: "incomplete", reason: "binding_or_artifact_missing" };

  return {
    status: "ready",
    receipt: buildResearchEvalProductLineage({
      bindingVersion: identity.binding.version,
      bindingHash: researchEvalResearchBindingHash(identity.binding),
      inputRevisionHash: identity.inputRevisionHash,
      outputProposalHash: identity.outputProposalHash,
      sourceSnapshotHashes: [...sourceHashById.values()],
      claimHashes: claimRows.map((row) => row.claimHash),
      evidence: evidenceRows.map((row) => {
        const claimHash = claimHashById.get(row.claimId);
        const sourceSnapshotHash = sourceHashById.get(row.sourceSnapshotId);
        if (!claimHash || !sourceSnapshotHash) throw new Error("RESEARCH_EVAL_LINEAGE_JOIN_INCOMPLETE");
        return {
          evidenceHash: researchEvalSha256({
            evidenceKey: row.evidenceKey,
            evidenceKind: row.evidenceKind,
            supportType: row.supportType,
            claimHash,
            sourceSnapshotHash,
            regionContentHash: row.regionContentHash,
            regionLocatorHash: row.regionLocatorHash
          }),
          claimHash,
          sourceSnapshotHash,
          regionContentHash: row.regionContentHash,
          regionLocatorHash: row.regionLocatorHash
        };
      }),
      artifactHashes: [
        researchEvalSha256({ kind: "agent_proposal", contentHash: identity.outputProposalHash }),
        ...proposalSections.map((section) => researchEvalSha256({
          kind: "agent_proposal_section",
          sectionKey: section.sectionKey,
          sortOrder: section.sortOrder,
          contentHash: section.contentHash
        }))
      ]
    })
  };
}

export async function inspectResearchEvalProductLineage(input: {
  projectId: number;
  agentRunId: number;
}): Promise<ResearchEvalProductLineageInspection> {
  return inspectResearchEvalProductLineageWithReader({ reader: db, ...input });
}
