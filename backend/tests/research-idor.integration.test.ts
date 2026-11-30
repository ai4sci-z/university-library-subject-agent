import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("文稿、revision、proposal、claim/evidence 跨项目 ID 置换统一拒绝且零副作用", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "科研 IDOR 测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const userAId = 985_001;
  const userBId = 985_002;
  const projectIds: number[] = [];
  const previousFetch = globalThis.fetch;

  t.after(async () => {
    globalThis.fetch = previousFetch;
    try {
      if (projectIds.length) {
        const manuscripts = await db.select({ id: schema.researchManuscripts.id }).from(schema.researchManuscripts)
          .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        const manuscriptIds = manuscripts.map((row) => row.id);
        if (manuscriptIds.length) {
          const claims = await db.select({ id: schema.researchClaims.id }).from(schema.researchClaims)
            .where(drizzle.inArray(schema.researchClaims.manuscriptId, manuscriptIds));
          if (claims.length) await db.delete(schema.claimEvidence).where(drizzle.inArray(schema.claimEvidence.claimId, claims.map((row) => row.id)));
          await db.delete(schema.researchClaims).where(drizzle.inArray(schema.researchClaims.manuscriptId, manuscriptIds));
          const proposals = await db.select({ id: schema.manuscriptProposals.id }).from(schema.manuscriptProposals)
            .where(drizzle.inArray(schema.manuscriptProposals.manuscriptId, manuscriptIds));
          if (proposals.length) await db.delete(schema.manuscriptProposalSections)
            .where(drizzle.inArray(schema.manuscriptProposalSections.proposalId, proposals.map((row) => row.id)));
          await db.delete(schema.manuscriptProposals).where(drizzle.inArray(schema.manuscriptProposals.manuscriptId, manuscriptIds));
          await db.delete(schema.manuscriptDraftSections).where(drizzle.inArray(schema.manuscriptDraftSections.manuscriptId, manuscriptIds));
          await db.delete(schema.manuscriptDrafts).where(drizzle.inArray(schema.manuscriptDrafts.manuscriptId, manuscriptIds));
          await db.delete(schema.manuscriptSections).where(drizzle.inArray(schema.manuscriptSections.manuscriptId, manuscriptIds));
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
          const revisions = await db.select({ id: schema.manuscriptRevisions.id }).from(schema.manuscriptRevisions)
            .where(drizzle.inArray(schema.manuscriptRevisions.manuscriptId, manuscriptIds)).orderBy(drizzle.desc(schema.manuscriptRevisions.id));
          for (const revision of revisions) await db.delete(schema.manuscriptRevisions).where(drizzle.eq(schema.manuscriptRevisions.id, revision.id));
          await db.delete(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
        }
        const sources = await db.select({ id: schema.researchSources.id }).from(schema.researchSources)
          .where(drizzle.inArray(schema.researchSources.projectId, projectIds));
        if (sources.length) await db.delete(schema.sourceSnapshots).where(drizzle.inArray(schema.sourceSnapshots.sourceId, sources.map((row) => row.id)));
        await db.delete(schema.researchSources).where(drizzle.inArray(schema.researchSources.projectId, projectIds));
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, [userAId, userBId]));
    } finally {
      await removeResearchTestUsers([userAId, userBId]);
      await pool.end();
    }
  });

  globalThis.fetch = async (input) => {
    const doi = decodeURIComponent(String(input).split("/works/")[1] ?? "");
    return Response.json({ message: {
      DOI: doi,
      URL: `https://doi.org/${doi}`,
      title: [`IDOR evidence ${doi}`],
      type: "journal-article",
      author: [{ given: "Security", family: "Fixture", affiliation: [] }],
      published: { "date-parts": [[2026]] },
      "container-title": ["Security Fixture Journal"],
      publisher: "Security Fixture Publisher"
    } });
  };

  await seedResearchTestUsers([{ id: userAId }, { id: userBId }]);
  const caller = (id: number, label: string) => appRouter.createCaller({
    user: { id, name: label, role: "user" }, authMethod: "local" as const,
    requestId: `${marker}-${label}`, clientAddressHash: "research-idor-test"
  });
  const userA = caller(userAId, "用户甲");
  const userB = caller(userBId, "用户乙");
  const projectA = await userA.researchProjects.create({ title: `IDOR-A-${marker}` });
  const projectB = await userB.researchProjects.create({ title: `IDOR-B-${marker}` });
  projectIds.push(projectA.id, projectB.id);
  const manuscriptA = await userA.researchManuscripts.create({ projectId: projectA.id, title: "甲文稿", firstHeading: "甲章节" });
  const manuscriptB = await userB.researchManuscripts.create({ projectId: projectB.id, title: "乙文稿", firstHeading: "乙章节" });
  const viewA = await userA.researchManuscripts.byId({ projectId: projectA.id, manuscriptId: manuscriptA.id });
  const viewB = await userB.researchManuscripts.byId({ projectId: projectB.id, manuscriptId: manuscriptB.id });
  assert.ok(viewA && viewB);
  const sourceA = await userA.researchSources.importDoi({ projectId: projectA.id, doi: "10.1234/idor-a" });
  const sourceB = await userB.researchSources.importDoi({ projectId: projectB.id, doi: "10.1234/idor-b" });
  const claimA = await userA.researchClaims.create({
    projectId: projectA.id, manuscriptId: manuscriptA.id, revisionId: viewA.currentRevision.id,
    sectionId: viewA.sections[0]!.id, claimText: "甲项目主张"
  });
  const claimB = await userB.researchClaims.create({
    projectId: projectB.id, manuscriptId: manuscriptB.id, revisionId: viewB.currentRevision.id,
    sectionId: viewB.sections[0]!.id, claimText: "乙项目主张"
  });
  const proposalA = await userA.researchProposals.create({
    projectId: projectA.id, manuscriptId: manuscriptA.id, baseRevisionId: viewA.currentRevision.id,
    requestKey: randomUUID(), title: "甲待审建议",
    sections: [{ sectionKey: viewA.sections[0]!.sectionKey, heading: "甲章节", level: 1, content: "甲建议正文" }]
  });
  const proposalB = await userB.researchProposals.create({
    projectId: projectB.id, manuscriptId: manuscriptB.id, baseRevisionId: viewB.currentRevision.id,
    requestKey: randomUUID(), title: "乙待审建议",
    sections: [{ sectionKey: viewB.sections[0]!.sectionKey, heading: "乙章节", level: 1, content: "乙建议正文" }]
  });

  const expectCode = async (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });
  const snapshot = async () => ({
    manuscripts: await db.select().from(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds)).orderBy(schema.researchManuscripts.id),
    revisions: await db.select().from(schema.manuscriptRevisions).where(drizzle.inArray(schema.manuscriptRevisions.projectId, projectIds)).orderBy(schema.manuscriptRevisions.id),
    sections: await db.select().from(schema.manuscriptSections).where(drizzle.inArray(schema.manuscriptSections.projectId, projectIds)).orderBy(schema.manuscriptSections.id),
    proposals: await db.select().from(schema.manuscriptProposals).where(drizzle.inArray(schema.manuscriptProposals.projectId, projectIds)).orderBy(schema.manuscriptProposals.id),
    proposalSections: await db.select().from(schema.manuscriptProposalSections).where(drizzle.inArray(schema.manuscriptProposalSections.projectId, projectIds)).orderBy(schema.manuscriptProposalSections.id),
    claims: await db.select().from(schema.researchClaims).where(drizzle.inArray(schema.researchClaims.projectId, projectIds)).orderBy(schema.researchClaims.id),
    evidence: await db.select().from(schema.claimEvidence).where(drizzle.inArray(schema.claimEvidence.projectId, projectIds)).orderBy(schema.claimEvidence.id),
    drafts: await db.select().from(schema.manuscriptDrafts).where(drizzle.inArray(schema.manuscriptDrafts.projectId, projectIds)).orderBy(schema.manuscriptDrafts.id),
    audits: await db.select().from(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, [userAId, userBId])).orderBy(schema.auditLogs.id)
  });
  const before = await snapshot();

  await expectCode(userA.researchManuscripts.byId({ projectId: projectB.id, manuscriptId: manuscriptB.id }), "NOT_FOUND");
  await expectCode(userA.researchManuscripts.revisionById({
    projectId: projectA.id, manuscriptId: manuscriptA.id, revisionId: viewB.currentRevision.id
  }), "NOT_FOUND");
  await expectCode(userA.researchManuscripts.commitRevision({
    projectId: projectA.id, manuscriptId: manuscriptB.id, manuscriptVersion: viewB.version,
    baseRevisionId: viewB.currentRevision.id, idempotencyKey: randomUUID(),
    sections: [{ sectionKey: viewB.sections[0]!.sectionKey, heading: "越权", level: 1, content: "不得写入" }]
  }), "NOT_FOUND");
  await expectCode(userA.researchClaims.create({
    projectId: projectA.id, manuscriptId: manuscriptA.id, revisionId: viewB.currentRevision.id,
    sectionId: viewB.sections[0]!.id, claimText: "跨项目伪造主张"
  }), "NOT_FOUND");
  await expectCode(userA.researchClaims.attachEvidence({
    projectId: projectA.id, claimId: claimB.id, sourceSnapshotId: sourceA.snapshotId,
    evidenceKind: "metadata", supportType: "context", locator: "Crossref"
  }), "NOT_FOUND");
  await expectCode(userA.researchClaims.attachEvidence({
    projectId: projectA.id, claimId: claimA.id, sourceSnapshotId: sourceB.snapshotId,
    evidenceKind: "metadata", supportType: "context", locator: "Crossref"
  }), "NOT_FOUND");
  await expectCode(userA.researchProposals.create({
    projectId: projectA.id, manuscriptId: manuscriptB.id, baseRevisionId: viewB.currentRevision.id,
    requestKey: randomUUID(), title: "跨项目建议",
    sections: [{ sectionKey: viewB.sections[0]!.sectionKey, heading: "越权", level: 1, content: "不得写入" }]
  }), "NOT_FOUND");
  await expectCode(userA.researchProposals.byId({
    projectId: projectA.id, manuscriptId: manuscriptA.id, proposalId: proposalB.proposal.id
  }), "NOT_FOUND");
  await expectCode(userA.researchProposals.accept({
    projectId: projectA.id, manuscriptId: manuscriptA.id, proposalId: proposalB.proposal.id,
    proposalVersion: proposalB.proposal.version, manuscriptVersion: viewA.version, decisionKey: randomUUID()
  }), "NOT_FOUND");
  await expectCode(userA.researchProposals.reject({
    projectId: projectA.id, manuscriptId: manuscriptA.id, proposalId: proposalB.proposal.id,
    proposalVersion: proposalB.proposal.version, decisionKey: randomUUID(), reviewNote: "不得处理"
  }), "NOT_FOUND");
  await expectCode(userA.researchProposals.restoreAsProposal({
    projectId: projectA.id, manuscriptId: manuscriptA.id, targetRevisionId: viewB.currentRevision.id, requestKey: randomUUID()
  }), "NOT_FOUND");
  await expectCode(userA.researchDrafts.save({
    projectId: projectA.id, manuscriptId: manuscriptB.id, baseRevisionId: viewB.currentRevision.id,
    expectedVersion: 0, requestKey: randomUUID(),
    sections: [{ sectionKey: viewB.sections[0]!.sectionKey, heading: "越权", level: 1, content: "不得保存" }]
  }), "NOT_FOUND");
  assert.deepEqual(await userA.researchClaims.list({
    projectId: projectA.id, manuscriptId: manuscriptA.id, revisionId: viewB.currentRevision.id
  }), { items: [] });
  assert.deepEqual(await userA.researchProposals.list({ projectId: projectA.id, manuscriptId: manuscriptB.id, limit: 50 }), { items: [] });
  assert.deepEqual(await snapshot(), before, "全部跨项目 path/body/nested ID 拒绝后业务与审计表必须零变化");

  assert.equal((await userA.researchProposals.byId({
    projectId: projectA.id, manuscriptId: manuscriptA.id, proposalId: proposalA.proposal.id
  })).proposal.id, proposalA.proposal.id, "拒绝攻击后甲项目合法对象仍可读");
});
