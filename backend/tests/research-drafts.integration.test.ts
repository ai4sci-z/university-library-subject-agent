import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("跨设备自动草稿具备幂等、CAS、旧基线隔离与明确放弃语义", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "草稿集成测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const ownerId = 983_001;
  const marker = randomUUID();
  const caller = appRouter.createCaller({
    user: { id: ownerId, name: "Draft 测试用户", role: "user" },
    authMethod: "local", requestId: marker, clientAddressHash: "research-draft-test"
  });
  const projectIds: number[] = [];

  t.after(async () => {
    try {
      if (projectIds.length) {
        const manuscripts = await db.select({ id: schema.researchManuscripts.id })
          .from(schema.researchManuscripts)
          .where(drizzle.inArray(schema.researchManuscripts.projectId, projectIds));
        const manuscriptIds = manuscripts.map((row) => row.id);
        if (manuscriptIds.length) {
          const drafts = await db.select({ id: schema.manuscriptDrafts.id }).from(schema.manuscriptDrafts)
            .where(drizzle.inArray(schema.manuscriptDrafts.manuscriptId, manuscriptIds));
          if (drafts.length) {
            await db.delete(schema.manuscriptDraftSections)
              .where(drizzle.inArray(schema.manuscriptDraftSections.draftId, drafts.map((row) => row.id)));
            await db.delete(schema.manuscriptDrafts)
              .where(drizzle.inArray(schema.manuscriptDrafts.id, drafts.map((row) => row.id)));
          }
          const proposals = await db.select({ id: schema.manuscriptProposals.id }).from(schema.manuscriptProposals)
            .where(drizzle.inArray(schema.manuscriptProposals.manuscriptId, manuscriptIds));
          if (proposals.length) {
            await db.delete(schema.manuscriptProposalSections)
              .where(drizzle.inArray(schema.manuscriptProposalSections.proposalId, proposals.map((row) => row.id)));
            await db.delete(schema.manuscriptProposals)
              .where(drizzle.inArray(schema.manuscriptProposals.id, proposals.map((row) => row.id)));
          }
          await db.delete(schema.manuscriptSections).where(drizzle.inArray(schema.manuscriptSections.manuscriptId, manuscriptIds));
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null })
            .where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
          const revisions = await db.select({ id: schema.manuscriptRevisions.id }).from(schema.manuscriptRevisions)
            .where(drizzle.inArray(schema.manuscriptRevisions.manuscriptId, manuscriptIds))
            .orderBy(drizzle.desc(schema.manuscriptRevisions.id));
          for (const revision of revisions) {
            await db.delete(schema.manuscriptRevisions).where(drizzle.eq(schema.manuscriptRevisions.id, revision.id));
          }
          await db.delete(schema.researchManuscripts).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
        }
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
      await db.delete(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, ownerId));
    } finally {
      await removeResearchTestUsers([ownerId]);
      await pool.end();
    }
  });

  await seedResearchTestUsers([{ id: ownerId }]);
  const project = await caller.researchProjects.create({ title: `Draft-${marker}` });
  projectIds.push(project.id);
  const created = await caller.researchManuscripts.create({ projectId: project.id, title: "自动草稿文稿", firstHeading: "引言" });
  const manuscript = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
  assert.ok(manuscript);
  const sectionKey = manuscript.sections[0].sectionKey;
  const requestKey = randomUUID();
  const sections = [{ sectionKey, heading: "引言", level: 1, content: "这段自动草稿必须跨刷新恢复，但不能进入确认版本。" }];

  const saved = await caller.researchDrafts.save({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: manuscript.currentRevision.id,
    expectedVersion: 0,
    requestKey,
    sections
  });
  assert.equal(saved.version, 1);
  assert.equal(saved.stale, false);
  const replay = await caller.researchDrafts.save({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: manuscript.currentRevision.id,
    expectedVersion: 0,
    requestKey,
    sections
  });
  assert.equal(replay.idempotent, true);
  assert.equal(replay.version, 1);
  await assert.rejects(caller.researchDrafts.save({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: manuscript.currentRevision.id,
    expectedVersion: 1,
    requestKey,
    sections: [{ ...sections[0], content: "同一请求键不能偷换正文" }]
  }), /同一自动保存请求不能用于不同/);

  const restored = await caller.researchDrafts.get({ projectId: project.id, manuscriptId: created.id });
  assert.equal(restored.draft?.version, 1);
  assert.equal("lastRequestHash" in restored.draft!, false, "读取 DTO 不得暴露内部幂等请求哈希");
  assert.equal(restored.sections[0].content, sections[0].content);
  assert.equal((await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id }))?.currentRevision.id, manuscript.currentRevision.id);

  const race = await Promise.allSettled(["并发页面 A", "并发页面 B"].map((content) => caller.researchDrafts.save({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: manuscript.currentRevision.id,
    expectedVersion: 1,
    requestKey: randomUUID(),
    sections: [{ ...sections[0], content }]
  })));
  assert.equal(race.filter((item) => item.status === "fulfilled").length, 1, "同一草稿版本只能有一个并发保存成功");
  assert.equal(race.filter((item) => item.status === "rejected").length, 1);
  const afterRace = await caller.researchDrafts.get({ projectId: project.id, manuscriptId: created.id });
  assert.equal(afterRace.draft?.version, 2);
  assert.ok(["并发页面 A", "并发页面 B"].includes(afterRace.sections[0].content));

  const secondSection = { sectionKey: randomUUID(), heading: "方法", level: 1, content: "第二节必须与第一节在同一草稿快照中持久化。" };
  const twoSectionSave = await caller.researchDrafts.save({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: manuscript.currentRevision.id,
    expectedVersion: 2,
    requestKey: randomUUID(),
    sections: [{ ...sections[0], content: afterRace.sections[0].content }, secondSection]
  });
  assert.equal(twoSectionSave.version, 3);
  const twoSectionDraft = await caller.researchDrafts.get({ projectId: project.id, manuscriptId: created.id });
  assert.equal(twoSectionDraft.sections.length, 2);
  assert.deepEqual(twoSectionDraft.sections.map((section) => section.heading), ["引言", "方法"]);
  assert.deepEqual(twoSectionDraft.sections.map((section) => section.content), [afterRace.sections[0].content, secondSection.content]);
  assert.equal(twoSectionDraft.draft?.contentHash, twoSectionSave.contentHash);

  const proposal = await caller.researchProposals.create({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: manuscript.currentRevision.id,
    requestKey: randomUUID(),
    title: "推进确认版本",
    sections: [{ ...sections[0], content: "这是人工接受后的 v2。" }]
  });
  await caller.researchProposals.accept({
    projectId: project.id,
    manuscriptId: created.id,
    proposalId: proposal.proposal.id,
    proposalVersion: proposal.proposal.version,
    manuscriptVersion: manuscript.version,
    decisionKey: randomUUID()
  });
  const stale = await caller.researchDrafts.get({ projectId: project.id, manuscriptId: created.id });
  assert.equal(stale.stale, true);
  assert.equal(stale.draft?.baseRevisionId, manuscript.currentRevision.id);
  assert.equal(stale.draft?.version, 3);
  assert.deepEqual(stale.sections.map((section) => section.content), [afterRace.sections[0].content, secondSection.content], "确认版本前进不得覆盖旧基线草稿");

  const staleSaved = await caller.researchDrafts.save({
    projectId: project.id,
    manuscriptId: created.id,
    baseRevisionId: manuscript.currentRevision.id,
    expectedVersion: 3,
    requestKey: randomUUID(),
    sections: [{ ...sections[0], content: "旧基线草稿继续保存，但仍不得自动重基。" }]
  });
  assert.equal(staleSaved.version, 4);
  assert.equal(staleSaved.stale, true);

  const second = await caller.researchManuscripts.create({ projectId: project.id, title: "另一文稿", firstHeading: "摘要" });
  await assert.rejects(caller.researchDrafts.save({
    projectId: project.id,
    manuscriptId: second.id,
    baseRevisionId: manuscript.currentRevision.id,
    expectedVersion: 0,
    requestKey: randomUUID(),
    sections: [{ sectionKey: randomUUID(), heading: "摘要", level: 1, content: "跨文稿基线" }]
  }), /草稿基线不属于当前文稿/);

  await assert.rejects(caller.researchDrafts.discard({
    projectId: project.id,
    manuscriptId: created.id,
    expectedVersion: 3
  }), /其他页面更新/);
  const discarded = await caller.researchDrafts.discard({
    projectId: project.id,
    manuscriptId: created.id,
    expectedVersion: 4
  });
  assert.equal(discarded.discarded, true);
  assert.equal((await caller.researchDrafts.get({ projectId: project.id, manuscriptId: created.id })).draft, null);

  const audits = await db.select().from(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, ownerId));
  assert.ok(audits.some((row) => row.action === "manuscript_draft.create"));
  assert.ok(audits.some((row) => row.action === "manuscript_draft.discard"));
  assert.ok(!JSON.stringify(audits).includes("这段自动草稿必须"), "审计记录不得保存草稿正文");
});
