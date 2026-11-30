import assert from "node:assert/strict";
import { test } from "node:test";
import { appRouter } from "../src/api/root.ts";
import type { ProcedureAccessTier } from "../src/trpc.ts";

/**
 * 权威叶接口清单。新增、删除或改变 procedure 权限时必须显式审阅并更新这里；
 * 不能再用“源码某处出现过 adminProcedure”冒充逐接口权限证明。
 */
const accessControlManifest = {
  public: [
    "auth.oauthMe", "auth.status", "chat.models", "databases.byId", "databases.list",
    "events.byId", "events.calendar", "events.list", "experts.byId", "experts.list", "faqs.list",
    "friendLinks.list", "frontier.byId", "frontier.list", "graph.buildStatus",
    "graph.communities", "graph.community", "graph.declareExport", "graph.edgeEvidence", "graph.expandCluster",
    "graph.neighborhood", "graph.nodeDetail", "graph.overview", "graph.ragSearch",
    "graph.searchNodes", "graph.shortestPath", "graph.subjectMap", "journalReviews.published",
    "localAuth.completeRiskyLogin", "localAuth.confirmPasswordReset", "localAuth.login",
    "localAuth.register", "localAuth.resendVerification", "localAuth.resetPassword",
    "localAuth.verifyEmail", "partners.list", "resources.byId", "resources.export", "resources.list", "resources.metadataContract", "resources.unifiedSearch", "reviews.featured"
  ],
  authed: [
    "annotations.create", "annotations.listAllMine", "annotations.listMine", "annotations.remove", "annotations.update", "stats.overview",
    "agentRuns.cancel", "agentRuns.decideNode", "agentRuns.decideReplan", "agentRuns.events", "agentRuns.list", "agentRuns.modelCalls", "agentRuns.pause",
    "agentRuns.reconcileModelCall",
    "agentRuns.generateReplan", "agentRuns.replanGenerations", "agentRuns.cancelReplanGeneration",
    "agentRuns.proposeReplan", "agentRuns.replans", "agentRuns.resume", "agentRuns.retryFromNode", "agentRuns.start", "agentRuns.status",
    "auth.logout", "auth.me", "browse.listMine", "browse.record", "chat.history", "chat.source",
    "consultations.listMine", "expertApplications.listMine", "expertApplications.submit", "experts.consult", "favorites.add",
    "favorites.listMine", "favorites.remove", "feedback.listMine", "feedback.submit",
    "journalReviews.listMine", "journalReviews.submit", "localAuth.currentUser", "localAuth.profile",
    "localAuth.updateProfile", "notifications.listMine", "notifications.markAllRead",
    "notifications.markRead", "publications.listMine", "publications.submit", "registrations.byEvent", "registrations.cancel", "registrations.enroll",
    "registrations.listMine", "reports.listMine", "reports.submit", "researchClaims.attachChunkEvidence",
    "researchClaims.attachEvidence", "researchClaims.create", "researchClaims.evidenceById", "researchClaims.list", "researchCorpora.archive",
    "researchCodeArtifacts.byId", "researchCodeArtifacts.create", "researchCodeArtifacts.createRevision", "researchCodeArtifacts.list",
    "researchCorpora.blocks.sample", "researchCorpora.chunks.search", "researchCorpora.create",
    "researchCorpora.ingestions.byId", "researchCorpora.ingestions.cancel",
    "researchCorpora.ingestions.list", "researchCorpora.ingestions.pause",
    "researchCorpora.ingestions.resume", "researchCorpora.ingestions.retry", "researchCorpora.list",
    "researchCorpora.indexes.status", "researchCorpora.indexes.enqueue", "researchCorpora.indexes.cancel",
    "researchCorpora.sources.list", "researchCorpora.sources.revoke", "researchDrafts.discard",
    "researchDrafts.get", "researchDrafts.save", "researchManuscripts.byId",
    "researchManuscripts.commitRevision", "researchManuscripts.create", "researchManuscripts.exportRevision", "researchManuscripts.history",
    "researchManuscripts.list", "researchManuscripts.revisionById", "researchPlans.byId",
    "researchPlans.create", "researchPlans.decide", "researchPlans.list", "researchPlans.revise", "researchPlans.setApprovalPolicy",
    "researchContextPackets.byId", "researchContextPackets.create", "researchContextPackets.list",
    "researchPlans.startRun", "researchSummaries.byId", "researchSummaries.bySource",
    "researchSummaries.cancel", "researchSummaries.create", "researchSummaries.list", "researchSummaries.retry",
    "researchRevisions.byId", "researchRevisions.cancel", "researchRevisions.create", "researchRevisions.decidePatch",
    "researchRevisions.finalize", "researchRevisions.list", "researchRevisions.processing", "researchRevisions.retry",
    "researchEvals.byId", "researchEvals.cancel", "researchEvals.create", "researchEvals.eligibleProductBatchRuns",
    "researchEvals.eligibleSeedRuns",
    "researchEvals.list", "researchEvals.processing", "researchEvals.report", "researchEvals.retry",
    "researchWordArtifacts.byJobId", "researchWordArtifacts.cancel", "researchWordArtifacts.createExport",
    "researchWordArtifacts.listJobs", "researchWordArtifacts.listVersions", "researchWordArtifacts.retry",
    "researchImages.byId", "researchImages.cancel", "researchImages.list", "researchImages.retry", "researchImages.revoke",
    "researchImages.startObservation",
    "researchProjects.archive", "researchProjects.byId",
    "researchProjects.create", "researchProjects.list", "researchProjects.members.add",
    "researchProjects.members.list", "researchProjects.members.remove",
    "researchProjects.members.transferOwnership", "researchProjects.members.updateRole",
    "researchProjects.restore", "researchProjects.update", "researchProposals.accept", "researchProposals.byId",
    "researchProposals.create", "researchProposals.createFromAgentRun", "researchProposals.list", "researchProposals.reject",
    "researchProposals.restoreAsProposal", "researchSources.byId", "researchSources.importDoi",
    "researchSources.list", "researchSources.snapshot", "reviews.like", "reviews.submit"
  ],
  expert: [
    "consultations.listAssigned", "consultations.reply", "experts.myProfile", "experts.updateMine"
  ],
  admin: [
    "analytics.export", "analytics.llmOps", "analytics.overview", "analytics.summary", "analytics.trends",
    "analytics.userCenter", "audit.export", "audit.list", "consultations.list", "databases.adminList", "databases.create",
    "databases.remove", "databases.update", "events.adminList", "events.create", "events.remove",
    "events.update", "expertApplications.approve", "expertApplications.list",
    "expertApplications.reject", "experts.adminList", "experts.create", "experts.remove", "experts.update",
    "faqs.adminList", "faqs.create", "faqs.remove", "faqs.update", "feedback.list",
    "feedback.reply", "friendLinks.adminList", "friendLinks.create", "friendLinks.remove",
    "friendLinks.update", "frontier.adminList", "frontier.create", "frontier.remove", "frontier.update", "graph.rebuild",
    "graph.sync", "journalReviews.approve", "journalReviews.list", "journalReviews.reject",
    "localAuth.adminResetPassword", "localAuth.adminVerifyEmail", "localAuth.listUsers", "localAuth.setStatus",
    "graphUpdates.cancel", "graphUpdates.contract", "graphUpdates.create", "graphUpdates.exportRun",
    "graphUpdates.get", "graphUpdates.list", "graphUpdates.retry", "graphUpdates.setEnabled",
    "localAuth.setRole", "metadataImports.commit", "metadataImports.contract", "metadataImports.create",
    "metadataImports.export", "metadataImports.get", "metadataImports.list",
    "notifications.create", "notifications.listAll", "partners.adminList",
    "partners.create", "partners.remove", "partners.update", "publications.approve",
    "publications.list", "publications.reject", "registrations.approve", "registrations.list",
    "registrations.reject", "reports.list", "reports.resolve", "resources.adminList",
    "resources.approve", "resources.create", "resources.reject", "resources.remove",
    "resources.update", "reviews.approve", "reviews.feature", "reviews.list", "reviews.remove",
    "settings.getLLM", "settings.testLLM", "settings.updateLLM", "runtimeExport.dataDictionary", "runtimeExport.dispatch", "runtimeExport.export"
  ]
} satisfies Record<ProcedureAccessTier, readonly string[]>;

function expectedManifest() {
  const result = new Map<string, ProcedureAccessTier>();
  for (const [tier, paths] of Object.entries(accessControlManifest) as [ProcedureAccessTier, readonly string[]][]) {
    for (const path of paths) {
      assert.equal(result.has(path), false, `权限清单重复登记：${path}`);
      result.set(path, tier);
    }
  }
  return result;
}

test("296 个 tRPC 叶接口逐项登记权限层级且实际挂载对应门禁", () => {
  const expected = expectedManifest();
  const procedures = Object.entries(appRouter._def.procedures);
  assert.equal(expected.size, 296, "权限清单数量变化必须人工审阅");
  assert.equal(procedures.length, expected.size, "新增或删除接口必须同步更新权威权限清单");

  for (const [path, procedure] of procedures) {
    const tier = procedure._def.meta?.access;
    assert.equal(tier, expected.get(path), `${path} 的实际权限层级与权威清单不一致`);
    const guards = procedure._def.middlewares.map((middleware) => middleware.name);
    if (tier !== "public") assert.ok(guards.includes("requireAuthenticated"), `${path} 缺少登录门禁`);
    if (tier === "admin") assert.ok(guards.includes("requireAdmin"), `${path} 缺少管理员门禁`);
    if (tier === "expert") assert.ok(guards.includes("requireExpert"), `${path} 缺少专家门禁`);
  }

  assert.deepEqual(
    [...expected.keys()].filter((path) => !appRouter._def.procedures[path]),
    [],
    "权限清单包含已经不存在的接口"
  );
});
