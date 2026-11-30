export const RESEARCH_OBJECT_ROUTE_PREFIXES = [
  "agentRuns.",
  "researchClaims.",
  "researchCodeArtifacts.",
  "researchCorpora.",
  "researchContextPackets.",
  "researchDrafts.",
  "researchManuscripts.",
  "researchImages.",
  "researchPlans.",
  "researchRevisions.",
  "researchEvals.",
  "researchSummaries.",
  "researchWordArtifacts.",
  "researchProjects.",
  "researchProposals.",
  "researchSources."
] as const;

export type ResearchObjectCapability =
  | "authenticated"
  | "project:read"
  | "project:write"
  | "project:manage"
  | "project:owner"
  | "run:read"
  | "run:write";

export type ResearchObjectKind =
  | "agent_run"
  | "agent_run_node"
  | "agent_run_step"
  | "agent_replan"
  | "replan_generation"
  | "claim"
  | "claim_evidence"
  | "code_artifact"
  | "code_revision"
  | "corpus"
  | "corpus_source"
  | "context_packet"
  | "ingestion"
  | "index_job"
  | "image_attachment"
  | "image_page"
  | "manuscript"
  | "manuscript_revision"
  | "manuscript_section"
  | "plan"
  | "plan_version"
  | "project"
  | "project_member"
  | "proposal"
  | "revision_job"
  | "revision_patch"
  | "eval_run"
  | "eval_dataset"
  | "source"
  | "source_chunk"
  | "source_snapshot"
  | "summary_job"
  | "observation_run"
  | "word_job";

export interface ResearchObjectIdInput {
  /** tRPC does not expose REST path/query/body separately; all object IDs enter through parsed input. */
  location: "input";
  field: string;
  object: ResearchObjectKind;
  format: "positive_integer" | "uuid";
  required: boolean;
  cardinality: "one" | "many";
  scopedBy?: string;
}

export interface ResearchObjectAccessEntry {
  path: string;
  operation: "query" | "mutation";
  capability: ResearchObjectCapability;
  objectIds: readonly ResearchObjectIdInput[];
  /** No current procedure is a bulk authorization endpoint. HTTP tRPC batching must authorize each call independently. */
  batch: "N/A";
  /** Existing isolated-MySQL suites which directly invoke this exact route; this is exercise evidence, not full ACL proof. */
  mysqlEvidence: readonly string[];
}

const id = (
  field: string,
  object: ResearchObjectKind,
  format: ResearchObjectIdInput["format"] = "positive_integer",
  options: Pick<ResearchObjectIdInput, "required" | "cardinality" | "scopedBy"> = {
    required: true,
    cardinality: "one",
    scopedBy: "projectId"
  }
): ResearchObjectIdInput => ({ location: "input", field, object, format, ...options });

const projectId = id("projectId", "project", "positive_integer", {
  required: true,
  cardinality: "one",
  scopedBy: undefined
});
const manuscriptId = id("manuscriptId", "manuscript");
const revisionId = id("revisionId", "manuscript_revision");
const planId = id("planId", "plan", "uuid");
const runId = id("id", "agent_run", "uuid", { required: true, cardinality: "one", scopedBy: undefined });

const entry = (
  path: string,
  operation: ResearchObjectAccessEntry["operation"],
  capability: ResearchObjectCapability,
  objectIds: readonly ResearchObjectIdInput[],
  mysqlEvidence: readonly string[] = []
): ResearchObjectAccessEntry => ({ path, operation, capability, objectIds, batch: "N/A", mysqlEvidence });

const AGENT_ACCESS = ["research-agent-access.integration.test.ts"];
const AGENT_CONTROLS = ["research-agent-controls-http.integration.test.ts"];
const AGENT_RECONCILIATION = ["research-node-reconciliation.integration.test.ts"];
const AGENT_REPLANS = ["research-agent-replans-http.integration.test.ts"];
const REPLAN_GENERATIONS = ["research-replan-generation.integration.test.ts"];
const ARTIFACTS = ["research-artifacts.integration.test.ts"];
const CORPORA = ["research-corpora.integration.test.ts"];
const CONTEXT_PACKETS = ["research-context-packets.integration.test.ts"];
const DRAFTS = ["research-drafts.integration.test.ts"];
const EVIDENCE_REGIONS = ["research-evidence-regions.integration.test.ts"];
const IDOR = ["research-idor.integration.test.ts"];
const PLANS = ["research-plans.integration.test.ts"];
const SUMMARIES = ["research-summaries.integration.test.ts"];
const WORD_ARTIFACTS = ["research-word-artifacts.integration.test.ts"];
const RESEARCH_IMAGES = ["research-images.integration.test.ts"];
const CODE_ARTIFACTS = ["research-code-artifacts.integration.test.ts"];
const PROJECT_MEMBERS = ["research-project-members.integration.test.ts"];
const PROJECTS = ["research-projects.integration.test.ts"];
const SOURCES_ACCESS = ["research-sources-access.integration.test.ts"];
const PROPOSALS = ["research-proposals.integration.test.ts"];
const REVISIONS = ["research-revisions-http.integration.test.ts"];
const EVALS = ["research-evals.integration.test.ts"];

/**
 * Authoritative first slice for SEC-01/02. Entries describe the effective object
 * capability enforced today; changing a resolver or adding a research procedure
 * requires an explicit review here.
 */
export const researchObjectAccessManifest = [
  entry("agentRuns.generateReplan", "mutation", "run:write", [
    runId,
    id("nodeId", "agent_run_node", "uuid", { required: true, cardinality: "one", scopedBy: "id" }),
    id("expectedPlanVersionId", "plan_version", "uuid", { required: true, cardinality: "one", scopedBy: "id" })
  ], REPLAN_GENERATIONS),
  entry("agentRuns.replanGenerations", "query", "run:read", [runId], REPLAN_GENERATIONS),
  entry("agentRuns.cancelReplanGeneration", "mutation", "run:write", [
    runId,
    id("generationId", "replan_generation", "uuid", { required: true, cardinality: "one", scopedBy: "id" })
  ], REPLAN_GENERATIONS),
  entry("agentRuns.cancel", "mutation", "run:write", [runId], AGENT_ACCESS),
  entry("agentRuns.decideNode", "mutation", "run:write", [
    runId,
    id("nodeId", "agent_run_node", "uuid", { required: true, cardinality: "one", scopedBy: "id" })
  ], AGENT_ACCESS),
  entry("agentRuns.events", "query", "run:read", [runId], AGENT_ACCESS),
  // list/start are principal-scoped: userId comes only from ctx, never from caller-controlled input.
  entry("agentRuns.list", "query", "run:read", [], AGENT_ACCESS),
  // Both require the run owner and current project membership; writes additionally require owner/editor.
  entry("agentRuns.modelCalls", "query", "run:read", [runId], AGENT_RECONCILIATION),
  entry("agentRuns.reconcileModelCall", "mutation", "run:write", [
    runId,
    id("callId", "agent_run_step", "positive_integer", { required: true, cardinality: "one", scopedBy: "id" })
  ], AGENT_RECONCILIATION),
  entry("agentRuns.pause", "mutation", "run:write", [runId], AGENT_CONTROLS),
  entry("agentRuns.proposeReplan", "mutation", "run:write", [
    runId,
    id("nodeId", "agent_run_node", "uuid", { required: false, cardinality: "one", scopedBy: "id" }),
    id("expectedPlanVersionId", "plan_version", "uuid", { required: false, cardinality: "one", scopedBy: "id" }),
    id("targetReplanId", "agent_replan", "uuid", { required: false, cardinality: "one", scopedBy: "id" })
  ], [...AGENT_REPLANS, "research-global-replans.integration.test.ts"]),
  entry("agentRuns.replans", "query", "run:read", [runId], AGENT_REPLANS),
  entry("agentRuns.decideReplan", "mutation", "run:write", [
    runId,
    id("replanId", "agent_replan", "uuid", { required: true, cardinality: "one", scopedBy: "id" })
  ], AGENT_REPLANS),
  entry("agentRuns.resume", "mutation", "run:write", [runId], AGENT_CONTROLS),
  entry("agentRuns.retryFromNode", "mutation", "run:write", [
    runId,
    id("nodeId", "agent_run_node", "uuid", { required: true, cardinality: "one", scopedBy: "id" })
  ], AGENT_CONTROLS),
  entry("agentRuns.start", "mutation", "authenticated", [], AGENT_ACCESS),
  entry("agentRuns.status", "query", "run:read", [runId], AGENT_ACCESS),

  entry("researchClaims.attachChunkEvidence", "mutation", "project:write", [
    projectId,
    id("claimId", "claim"),
    id("chunkId", "source_chunk")
  ], EVIDENCE_REGIONS),
  entry("researchClaims.attachEvidence", "mutation", "project:write", [
    projectId,
    id("claimId", "claim"),
    id("sourceSnapshotId", "source_snapshot")
  ], EVIDENCE_REGIONS),
  entry("researchClaims.create", "mutation", "project:write", [
    projectId,
    manuscriptId,
    revisionId,
    id("sectionId", "manuscript_section")
  ], EVIDENCE_REGIONS),
  entry("researchClaims.evidenceById", "query", "project:read", [
    projectId,
    id("evidenceId", "claim_evidence")
  ], EVIDENCE_REGIONS),
  entry("researchClaims.list", "query", "project:read", [
    projectId,
    manuscriptId,
    id("revisionId", "manuscript_revision", "positive_integer", { required: false, cardinality: "one", scopedBy: "projectId" })
  ], EVIDENCE_REGIONS),

  entry("researchCodeArtifacts.byId", "query", "project:read", [
    projectId, id("artifactPublicId", "code_artifact", "uuid")
  ], CODE_ARTIFACTS),
  entry("researchCodeArtifacts.create", "mutation", "project:write", [projectId], CODE_ARTIFACTS),
  entry("researchCodeArtifacts.createRevision", "mutation", "project:write", [
    projectId,
    id("artifactPublicId", "code_artifact", "uuid"),
    id("expectedCurrentRevisionPublicId", "code_revision", "uuid")
  ], CODE_ARTIFACTS),
  entry("researchCodeArtifacts.list", "query", "project:read", [projectId], CODE_ARTIFACTS),

  entry("researchCorpora.archive", "mutation", "project:write", [projectId, id("corpusId", "corpus")], CORPORA),
  entry("researchCorpora.blocks.sample", "query", "project:read", [
    projectId,
    id("corpusSourceId", "corpus_source"),
    id("ingestionId", "ingestion", "positive_integer", { required: false, cardinality: "one", scopedBy: "projectId" })
  ], CORPORA),
  entry("researchCorpora.chunks.search", "query", "project:read", [
    projectId,
    id("corpusId", "corpus", "positive_integer", { required: false, cardinality: "one", scopedBy: "projectId" })
  ], CORPORA),
  entry("researchCorpora.create", "mutation", "project:write", [projectId], CORPORA),
  entry("researchCorpora.indexes.status", "query", "project:read", [projectId, id("corpusId", "corpus")], ["research-index.integration.test.ts"]),
  entry("researchCorpora.indexes.enqueue", "mutation", "project:write", [projectId, id("corpusId", "corpus"),
    id("corpusSourceId", "corpus_source", "positive_integer", { required: false, cardinality: "one", scopedBy: "corpusId" })
  ], ["research-index.integration.test.ts"]),
  entry("researchCorpora.indexes.cancel", "mutation", "project:write", [projectId, id("jobId", "index_job")], ["research-index.integration.test.ts"]),
  entry("researchCorpora.ingestions.byId", "query", "project:read", [projectId, id("ingestionId", "ingestion")], CORPORA),
  entry("researchCorpora.ingestions.cancel", "mutation", "project:write", [projectId, id("ingestionId", "ingestion")], CORPORA),
  entry("researchCorpora.ingestions.list", "query", "project:read", [
    projectId,
    id("corpusId", "corpus", "positive_integer", { required: false, cardinality: "one", scopedBy: "projectId" })
  ], CORPORA),
  entry("researchCorpora.ingestions.pause", "mutation", "project:write", [projectId, id("ingestionId", "ingestion")], CORPORA),
  entry("researchCorpora.ingestions.resume", "mutation", "project:write", [projectId, id("ingestionId", "ingestion")], CORPORA),
  entry("researchCorpora.ingestions.retry", "mutation", "project:write", [projectId, id("ingestionId", "ingestion")], CORPORA),
  entry("researchCorpora.list", "query", "project:read", [projectId], CORPORA),
  entry("researchCorpora.sources.list", "query", "project:read", [
    projectId,
    id("corpusId", "corpus", "positive_integer", { required: false, cardinality: "one", scopedBy: "projectId" })
  ], CORPORA),
  entry("researchCorpora.sources.revoke", "mutation", "project:write", [projectId, id("corpusSourceId", "corpus_source")], CORPORA),

  entry("researchContextPackets.byId", "query", "project:read", [projectId, id("packetId", "context_packet", "uuid")], CONTEXT_PACKETS),
  entry("researchContextPackets.create", "mutation", "project:write", [
    projectId,
    id("planId", "plan", "uuid"),
    id("planVersionId", "plan_version", "uuid"),
    id("corpusIds", "corpus", "positive_integer", { required: true, cardinality: "many", scopedBy: "projectId" })
  ], CONTEXT_PACKETS),
  entry("researchContextPackets.list", "query", "project:read", [
    projectId,
    id("planId", "plan", "uuid", { required: false, cardinality: "one", scopedBy: "projectId" })
  ], CONTEXT_PACKETS),

  // Draft identity is (projectId, manuscriptId, ctx.user.id); no draftId is accepted from the caller.
  entry("researchDrafts.discard", "mutation", "project:write", [projectId, manuscriptId], DRAFTS),
  entry("researchDrafts.get", "query", "project:read", [projectId, manuscriptId], DRAFTS),
  entry("researchDrafts.save", "mutation", "project:write", [projectId, manuscriptId, id("baseRevisionId", "manuscript_revision")], DRAFTS),

  entry("researchManuscripts.byId", "query", "project:read", [projectId, manuscriptId], ARTIFACTS),
  entry("researchManuscripts.commitRevision", "mutation", "project:write", [
    projectId,
    manuscriptId,
    id("baseRevisionId", "manuscript_revision")
  ], ARTIFACTS),
  entry("researchManuscripts.create", "mutation", "project:write", [projectId], ARTIFACTS),
  entry("researchManuscripts.exportRevision", "mutation", "project:read", [
    projectId, manuscriptId,
    id("revisionId", "manuscript_revision", "positive_integer", { required: true, cardinality: "one", scopedBy: "projectId+manuscriptId" })
  ], ["research-manuscript-export.integration.test.ts"]),
  entry("researchManuscripts.history", "query", "project:read", [projectId, manuscriptId], ARTIFACTS),
  entry("researchManuscripts.list", "query", "project:read", [projectId], REVISIONS),
  entry("researchManuscripts.revisionById", "query", "project:read", [projectId, manuscriptId, revisionId], IDOR),

  entry("researchPlans.byId", "query", "project:read", [projectId, planId], PLANS),
  entry("researchPlans.create", "mutation", "project:write", [
    projectId,
    manuscriptId,
    id("inputRevisionId", "manuscript_revision")
  ], PLANS),
  entry("researchPlans.decide", "mutation", "project:write", [projectId, planId, id("planVersionId", "plan_version", "uuid")], PLANS),
  entry("researchPlans.setApprovalPolicy", "mutation", "project:write", [
    projectId, planId, id("parentVersionId", "plan_version", "uuid", { required: true, cardinality: "one", scopedBy: "planId" })
  ], ["research-plan-approvals.integration.test.ts"]),
  entry("researchPlans.list", "query", "project:read", [
    projectId,
    id("manuscriptId", "manuscript", "positive_integer", { required: false, cardinality: "one", scopedBy: "projectId" })
  ], PLANS),
  entry("researchPlans.revise", "mutation", "project:write", [
    projectId,
    planId,
    id("parentVersionId", "plan_version", "uuid")
  ], PLANS),
  entry("researchPlans.startRun", "mutation", "project:write", [
    projectId,
    planId,
    id("planVersionId", "plan_version", "uuid"),
    id("sourceSnapshotIds", "source_snapshot", "positive_integer", { required: false, cardinality: "many", scopedBy: "projectId" })
  ], PLANS),

  entry("researchSummaries.byId", "query", "project:read", [projectId, id("summaryJobId", "summary_job", "uuid")], SUMMARIES),
  entry("researchSummaries.bySource", "query", "project:read", [projectId, id("corpusSourceId", "corpus_source")], SUMMARIES),
  entry("researchSummaries.cancel", "mutation", "project:write", [projectId, id("summaryJobId", "summary_job", "uuid")], SUMMARIES),
  entry("researchSummaries.create", "mutation", "project:write", [projectId, id("corpusSourceId", "corpus_source")], SUMMARIES),
  entry("researchSummaries.list", "query", "project:read", [
    projectId,
    id("corpusSourceId", "corpus_source", "positive_integer", { required: false, cardinality: "one", scopedBy: "projectId" })
  ], SUMMARIES),
  entry("researchSummaries.retry", "mutation", "project:write", [projectId, id("summaryJobId", "summary_job", "uuid")], SUMMARIES),

  entry("researchRevisions.byId", "query", "project:read", [projectId, id("jobId", "revision_job", "uuid")], REVISIONS),
  entry("researchRevisions.cancel", "mutation", "project:write", [projectId, id("jobId", "revision_job", "uuid")], REVISIONS),
  entry("researchRevisions.create", "mutation", "project:write", [
    projectId, manuscriptId, id("baseRevisionId", "manuscript_revision"), id("targetSectionId", "manuscript_section"),
    id("evidenceIds", "claim_evidence", "positive_integer", { required: true, cardinality: "many", scopedBy: "projectId" })
  ], REVISIONS),
  entry("researchRevisions.decidePatch", "mutation", "project:write", [
    projectId, id("jobId", "revision_job", "uuid"), id("patchItemId", "revision_patch", "uuid")
  ], REVISIONS),
  entry("researchRevisions.finalize", "mutation", "project:write", [projectId, id("jobId", "revision_job", "uuid")], REVISIONS),
  entry("researchRevisions.list", "query", "project:read", [
    projectId, id("manuscriptId", "manuscript", "positive_integer", { required: false, cardinality: "one", scopedBy: "projectId" })
  ], REVISIONS),
  entry("researchRevisions.processing", "query", "project:read", [projectId], REVISIONS),
  entry("researchRevisions.retry", "mutation", "project:write", [projectId, id("jobId", "revision_job", "uuid")], REVISIONS),

  entry("researchEvals.byId", "query", "project:read", [projectId, id("runPublicId", "eval_run", "uuid")], EVALS),
  entry("researchEvals.cancel", "mutation", "project:write", [projectId, id("runPublicId", "eval_run", "uuid")], EVALS),
  entry("researchEvals.create", "mutation", "project:write", [
    projectId,
    id("agentRunPublicId", "agent_run", "uuid", {
      required: false, cardinality: "one", scopedBy: "projectId"
    }),
    id("agentRunPublicIds", "agent_run", "uuid", {
      required: false, cardinality: "many", scopedBy: "projectId"
    })
  ], EVALS),
  entry("researchEvals.eligibleProductBatchRuns", "query", "project:read", [projectId],
    ["research-eval-product-batch.integration.test.ts"]),
  entry("researchEvals.eligibleSeedRuns", "query", "project:read", [projectId], ["research-eval-seed.integration.test.ts"]),
  entry("researchEvals.list", "query", "project:read", [projectId], EVALS),
  entry("researchEvals.processing", "query", "project:read", [projectId], EVALS),
  entry("researchEvals.report", "query", "project:read", [projectId, id("runPublicId", "eval_run", "uuid")], EVALS),
  entry("researchEvals.retry", "mutation", "project:write", [projectId, id("runPublicId", "eval_run", "uuid")], EVALS),

  entry("researchWordArtifacts.byJobId", "query", "project:read", [
    projectId,
    id("jobPublicId", "word_job", "uuid")
  ], WORD_ARTIFACTS),
  entry("researchWordArtifacts.cancel", "mutation", "project:write", [
    projectId,
    id("jobPublicId", "word_job", "uuid")
  ], WORD_ARTIFACTS),
  entry("researchWordArtifacts.createExport", "mutation", "project:write", [
    projectId,
    manuscriptId,
    revisionId
  ], WORD_ARTIFACTS),
  entry("researchWordArtifacts.listJobs", "query", "project:read", [
    projectId,
    id("manuscriptId", "manuscript", "positive_integer", { required: false, cardinality: "one", scopedBy: "projectId" })
  ], WORD_ARTIFACTS),
  entry("researchWordArtifacts.listVersions", "query", "project:read", [
    projectId,
    manuscriptId
  ], WORD_ARTIFACTS),
  entry("researchWordArtifacts.retry", "mutation", "project:write", [
    projectId,
    id("jobPublicId", "word_job", "uuid")
  ], WORD_ARTIFACTS),

  entry("researchImages.byId", "query", "project:read", [
    projectId, id("attachmentId", "image_attachment", "uuid")
  ], RESEARCH_IMAGES),
  entry("researchImages.cancel", "mutation", "project:write", [
    projectId, id("runId", "observation_run", "uuid")
  ], RESEARCH_IMAGES),
  entry("researchImages.list", "query", "project:read", [projectId], RESEARCH_IMAGES),
  entry("researchImages.retry", "mutation", "project:write", [
    projectId, id("runId", "observation_run", "uuid")
  ], RESEARCH_IMAGES),
  entry("researchImages.revoke", "mutation", "project:write", [
    projectId, id("attachmentId", "image_attachment", "uuid")
  ], RESEARCH_IMAGES),
  entry("researchImages.startObservation", "mutation", "project:write", [
    projectId,
    id("attachmentId", "image_attachment", "uuid"),
    id("pageId", "image_page", "uuid", { required: true, cardinality: "one", scopedBy: "attachmentId" })
  ], RESEARCH_IMAGES),

  entry("researchProjects.archive", "mutation", "project:manage", [projectId], PROJECTS),
  entry("researchProjects.byId", "query", "project:read", [projectId], PROJECTS),
  entry("researchProjects.create", "mutation", "authenticated", [], PROJECTS),
  entry("researchProjects.list", "query", "authenticated", [], PROJECTS),
  // add resolves the new account by username; it does not accept a caller-controlled memberId/userId.
  entry("researchProjects.members.add", "mutation", "project:owner", [projectId], PROJECT_MEMBERS),
  entry("researchProjects.members.list", "query", "project:read", [projectId], PROJECT_MEMBERS),
  entry("researchProjects.members.remove", "mutation", "project:owner", [projectId, id("memberId", "project_member")], PROJECT_MEMBERS),
  entry("researchProjects.members.transferOwnership", "mutation", "project:owner", [projectId, id("memberId", "project_member")], PROJECT_MEMBERS),
  entry("researchProjects.members.updateRole", "mutation", "project:owner", [projectId, id("memberId", "project_member")], PROJECT_MEMBERS),
  entry("researchProjects.restore", "mutation", "project:manage", [projectId], PROJECTS),
  entry("researchProjects.update", "mutation", "project:write", [projectId], PROJECTS),

  entry("researchProposals.accept", "mutation", "project:write", [projectId, manuscriptId, id("proposalId", "proposal")], PROPOSALS),
  entry("researchProposals.byId", "query", "project:read", [projectId, manuscriptId, id("proposalId", "proposal")], PROPOSALS),
  entry("researchProposals.create", "mutation", "project:write", [
    projectId,
    manuscriptId,
    id("baseRevisionId", "manuscript_revision")
  ], PROPOSALS),
  entry("researchProposals.createFromAgentRun", "mutation", "project:write", [
    projectId,
    manuscriptId,
    id("baseRevisionId", "manuscript_revision"),
    id("agentRunPublicId", "agent_run", "uuid", { scopedBy: "projectId" })
  ], PROPOSALS),
  entry("researchProposals.list", "query", "project:read", [projectId, manuscriptId], PROPOSALS),
  entry("researchProposals.reject", "mutation", "project:write", [projectId, manuscriptId, id("proposalId", "proposal")], PROPOSALS),
  entry("researchProposals.restoreAsProposal", "mutation", "project:write", [
    projectId,
    manuscriptId,
    id("targetRevisionId", "manuscript_revision")
  ], PROPOSALS),

  entry("researchSources.byId", "query", "project:read", [projectId, id("sourceId", "source")], [...PROJECTS, ...SOURCES_ACCESS]),
  entry("researchSources.importDoi", "mutation", "project:write", [projectId], [...PROJECTS, ...SOURCES_ACCESS]),
  entry("researchSources.list", "query", "project:read", [projectId], [...PROJECTS, ...SOURCES_ACCESS]),
  entry("researchSources.snapshot", "query", "project:read", [projectId, id("snapshotId", "source_snapshot")], SOURCES_ACCESS)
] as const satisfies readonly ResearchObjectAccessEntry[];
