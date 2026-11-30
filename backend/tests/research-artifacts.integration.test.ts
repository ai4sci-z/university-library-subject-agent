import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("论文 revision、幂等、并发 CAS 与跨项目主张证据形成闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "Artifact 集成测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const ownerId = 981_001;
  const marker = randomUUID();
  const caller = appRouter.createCaller({
    user: { id: ownerId, name: "Artifact 测试用户", role: "user" },
    authMethod: "local", requestId: marker, clientAddressHash: "research-artifact-test"
  });
  const previousFetch = globalThis.fetch;
  const projectIds: number[] = [];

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
          await db.delete(schema.manuscriptSections).where(drizzle.inArray(schema.manuscriptSections.manuscriptId, manuscriptIds));
          await db.update(schema.researchManuscripts).set({ currentRevisionId: null }).where(drizzle.inArray(schema.researchManuscripts.id, manuscriptIds));
          const revisions = await db.select({ id: schema.manuscriptRevisions.id }).from(schema.manuscriptRevisions)
            .where(drizzle.inArray(schema.manuscriptRevisions.manuscriptId, manuscriptIds))
            .orderBy(drizzle.desc(schema.manuscriptRevisions.id));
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
      await db.delete(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, ownerId));
    } finally {
      await removeResearchTestUsers([ownerId]);
      await pool.end();
    }
  });

  globalThis.fetch = async (input) => {
    const doi = decodeURIComponent(String(input).split("/works/")[1] ?? "");
    return Response.json({ message: {
      DOI: doi,
      URL: `https://doi.org/${doi}`,
      title: [`Evidence ${doi}`],
      type: "journal-article",
      author: [{ given: "Evidence", family: "Author", affiliation: [] }],
      published: { "date-parts": [[2026]] },
      "container-title": ["Evidence Journal"],
      publisher: "Evidence Publisher"
    } });
  };

  await seedResearchTestUsers([{ id: ownerId }]);
  const project = await caller.researchProjects.create({ title: `Artifact-${marker}` });
  const otherProject = await caller.researchProjects.create({ title: `Artifact-other-${marker}` });
  projectIds.push(project.id, otherProject.id);
  const source = await caller.researchSources.importDoi({ projectId: project.id, doi: "10.1234/artifact-one" });
  const otherSource = await caller.researchSources.importDoi({ projectId: otherProject.id, doi: "10.1234/artifact-two" });

  const created = await caller.researchManuscripts.create({ projectId: project.id, title: "可追溯文稿", firstHeading: "引言" });
  const initial = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
  assert.ok(initial);
  assert.equal(initial.currentRevision.revisionNo, 1);
  assert.equal(initial.sections.length, 1);
  const firstKey = initial.sections[0].sectionKey;

  const commitInput = {
    projectId: project.id,
    manuscriptId: created.id,
    manuscriptVersion: initial.version,
    baseRevisionId: initial.currentRevision.id,
    idempotencyKey: randomUUID(),
    changeSummary: "增加方法章节",
    sections: [
      { sectionKey: firstKey, heading: "引言", level: 1, content: "这是经用户确认的引言。" },
      { sectionKey: randomUUID(), heading: "方法", level: 1, content: "方法章节保留可追溯主张。" }
    ]
  } as const;
  const revision2 = await caller.researchManuscripts.commitRevision(commitInput);
  assert.equal(revision2.revisionNo, 2);
  const replay = await caller.researchManuscripts.commitRevision(commitInput);
  assert.equal(replay.revisionId, revision2.revisionId);
  assert.equal(replay.idempotent, true, "响应丢失后重放必须返回同一 revision");
  await assert.rejects(caller.researchManuscripts.commitRevision({
    ...commitInput,
    idempotencyKey: randomUUID(),
    sections: [{ sectionKey: firstKey, heading: "陈旧草稿", level: 1, content: "不得覆盖" }]
  }), /服务器已有新版本/);
  const history = await caller.researchManuscripts.history({ projectId: project.id, manuscriptId: created.id });
  assert.deepEqual(history.items.map((item) => item.revisionNo), [2, 1]);
  const oldSections = await db.select().from(schema.manuscriptSections)
    .where(drizzle.eq(schema.manuscriptSections.revisionId, initial.currentRevision.id));
  assert.equal(oldSections[0].content, "", "新版本不得覆盖旧章节");

  const current = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
  assert.ok(current);
  const claim = await caller.researchClaims.create({
    projectId: project.id,
    manuscriptId: created.id,
    revisionId: current.currentRevision.id,
    sectionId: current.sections[0].id,
    claimText: "该论文的书目元数据可以被稳定定位。"
  });
  assert.ok(claim?.id);
  const sameClaim = await caller.researchClaims.create({
    projectId: project.id,
    manuscriptId: created.id,
    revisionId: current.currentRevision.id,
    sectionId: current.sections[0].id,
    claimText: "该论文的书目元数据可以被稳定定位。"
  });
  assert.equal(sameClaim?.id, claim.id);
  assert.equal(sameClaim?.created, false);
  await assert.rejects(caller.researchClaims.attachEvidence({
    projectId: project.id,
    claimId: claim.id,
    sourceSnapshotId: source.snapshotId,
    evidenceKind: "fulltext",
    supportType: "supports",
    locator: "p.1"
  }), /必须从已解析的真实文献分片关联/);
  await assert.rejects(caller.researchClaims.attachEvidence({
    projectId: project.id,
    claimId: claim.id,
    sourceSnapshotId: otherSource.snapshotId,
    evidenceKind: "metadata",
    supportType: "context",
    locator: "Crossref"
  }), /来源快照不存在/);
  const linked = await caller.researchClaims.attachEvidence({
    projectId: project.id,
    claimId: claim.id,
    sourceSnapshotId: source.snapshotId,
    evidenceKind: "metadata",
    supportType: "supports",
    locator: "Crossref:title"
  });
  const linkedAgain = await caller.researchClaims.attachEvidence({
    projectId: project.id,
    claimId: claim.id,
    sourceSnapshotId: source.snapshotId,
    evidenceKind: "metadata",
    supportType: "supports",
    locator: "Crossref:title"
  });
  assert.equal(linked?.id, linkedAgain?.id);
  assert.equal(linkedAgain?.created, false);
  const contradicted = await caller.researchClaims.attachEvidence({
    projectId: project.id,
    claimId: claim.id,
    sourceSnapshotId: source.snapshotId,
    evidenceKind: "metadata",
    supportType: "contradicts",
    locator: "Crossref:published"
  });
  assert.equal(contradicted?.claimStatus, "contested");
  const listedClaims = await caller.researchClaims.list({ projectId: project.id, manuscriptId: created.id });
  assert.equal(listedClaims.items[0].status, "contested");
  assert.equal(listedClaims.items[0].evidence.length, 2);

  await assert.rejects(db.insert(schema.claimEvidence).values({
    projectId: otherProject.id,
    claimId: claim.id,
    sourceSnapshotId: otherSource.snapshotId,
    evidenceKey: "f".repeat(64),
    evidenceKind: "metadata",
    supportType: "context",
    locator: "illegal cross-project row",
    createdBy: ownerId
  }), (error: unknown) => /foreign key constraint fails/i.test(String((error as { cause?: unknown }).cause ?? error)), "数据库层必须拒绝跨项目证据");

  const beforeLarge = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
  assert.ok(beforeLarge);
  const large = await caller.researchManuscripts.commitRevision({
    projectId: project.id,
    manuscriptId: created.id,
    manuscriptVersion: beforeLarge.version,
    baseRevisionId: beforeLarge.currentRevision.id,
    idempotencyKey: randomUUID(),
    changeSummary: "验证中文大章节",
    sections: [{ sectionKey: beforeLarge.sections[0].sectionKey, heading: "大章节", level: 1, content: "汉".repeat(60_000) }]
  });
  assert.equal(large.revisionNo, 3, "MEDIUMTEXT 必须容纳 6 万中文字符");

  const beforeRace = await caller.researchManuscripts.byId({ projectId: project.id, manuscriptId: created.id });
  assert.ok(beforeRace);
  const raceBase = {
    projectId: project.id,
    manuscriptId: created.id,
    manuscriptVersion: beforeRace.version,
    baseRevisionId: beforeRace.currentRevision.id,
    changeSummary: "并发提交"
  };
  const raced = await Promise.allSettled([
    caller.researchManuscripts.commitRevision({ ...raceBase, idempotencyKey: randomUUID(), sections: [{ sectionKey: beforeRace.sections[0].sectionKey, heading: "A", level: 1, content: "A 获胜" }] }),
    caller.researchManuscripts.commitRevision({ ...raceBase, idempotencyKey: randomUUID(), sections: [{ sectionKey: beforeRace.sections[0].sectionKey, heading: "B", level: 1, content: "B 不得覆盖 A" }] })
  ]);
  assert.equal(raced.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(raced.filter((item) => item.status === "rejected").length, 1);

  const audits = await db.select().from(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, ownerId));
  assert.ok(audits.some((row) => row.action === "research_manuscript.commit_revision"));
  assert.ok(audits.some((row) => row.action === "research_claim.attach_evidence"));
  assert.ok(!JSON.stringify(audits).includes("汉".repeat(100)), "审计不得保存论文正文");
});
