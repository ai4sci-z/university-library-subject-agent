import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("论文项目 ACL、乐观锁、归档和 DOI 不可变快照形成闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "科研项目集成测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const ownerId = 980_001;
  const otherId = 980_002;
  const marker = randomUUID();
  const owner = appRouter.createCaller({
    user: { id: ownerId, name: "科研项目测试用户", role: "user" },
    authMethod: "local", requestId: marker, clientAddressHash: "research-project-test"
  });
  const other = appRouter.createCaller({
    user: { id: otherId, name: "非项目成员", role: "admin" },
    authMethod: "local", requestId: `${marker}-other`, clientAddressHash: "research-project-test"
  });
  const previousFetch = globalThis.fetch;
  const projectIds: number[] = [];

  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (projectIds.length) {
      const sources = await db.select({ id: schema.researchSources.id })
        .from(schema.researchSources)
        .where(drizzle.inArray(schema.researchSources.projectId, projectIds));
      const sourceIds = sources.map((item) => item.id);
      if (sourceIds.length) await db.delete(schema.sourceSnapshots).where(drizzle.inArray(schema.sourceSnapshots.sourceId, sourceIds));
      await db.delete(schema.researchSources).where(drizzle.inArray(schema.researchSources.projectId, projectIds));
      await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
      await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
    }
    await db.delete(schema.auditLogs).where(drizzle.eq(schema.auditLogs.actorId, ownerId));
    await removeResearchTestUsers([ownerId]);
    await pool.end();
  });

  await seedResearchTestUsers([{ id: ownerId }]);
  const created = await owner.researchProjects.create({ title: `隔离科研项目-${marker}`, description: "ACL 集成测试" });
  projectIds.push(created.id);
  assert.equal(created.version, 1);
  assert.ok((await owner.researchProjects.list({ status: "active" })).items.some((item) => item.id === created.id && item.role === "owner"));
  assert.equal((await owner.researchProjects.byId({ projectId: created.id })).role, "owner");
  await assert.rejects(other.researchProjects.byId({ projectId: created.id }), /科研项目不存在/);
  await assert.rejects(other.researchProjects.update({ projectId: created.id, version: 1, title: "越权修改" }), /科研项目不存在/);

  const updated = await owner.researchProjects.update({ projectId: created.id, version: 1, title: "乐观锁已更新" });
  assert.equal(updated.version, 2);
  await assert.rejects(owner.researchProjects.update({ projectId: created.id, version: 1, title: "陈旧写入" }), /已被其他页面修改/);

  let fetchCalls = 0;
  globalThis.fetch = async (input) => {
    fetchCalls += 1;
    assert.match(String(input), /api\.crossref\.org\/works\/10\.1234%2Fresearch-test/);
    return Response.json({ message: {
      DOI: "10.1234/research-test",
      URL: "https://doi.org/10.1234/research-test",
      title: ["A reproducible research source"],
      type: "journal-article",
      author: [{ given: "Ada", family: "Researcher", affiliation: [] }],
      published: { "date-parts": [[2026]] },
      "container-title": ["Test Journal"],
      publisher: "Test Publisher",
      subject: ["Reproducibility"]
    } });
  };
  const imported = await owner.researchSources.importDoi({ projectId: created.id, doi: "10.1234/research-test" });
  const repeated = await owner.researchSources.importDoi({ projectId: created.id, doi: "https://doi.org/10.1234/research-test" });
  assert.equal(fetchCalls, 2);
  assert.equal(imported.sourceId, repeated.sourceId);
  assert.equal(imported.snapshotId, repeated.snapshotId);
  assert.equal(imported.snapshotCreated, true);
  assert.equal(repeated.snapshotCreated, false);
  assert.equal((await owner.researchSources.list({ projectId: created.id })).items.length, 1);
  const source = await owner.researchSources.byId({ projectId: created.id, sourceId: imported.sourceId });
  assert.equal(source?.snapshots.length, 1, "相同内容只能保留一个不可变快照");
  assert.equal(source?.title, "A reproducible research source");
  await assert.rejects(other.researchSources.byId({ projectId: created.id, sourceId: imported.sourceId }), /科研项目不存在/);

  const archived = await owner.researchProjects.archive({ projectId: created.id, version: 2 });
  assert.equal(archived.version, 3);
  await assert.rejects(owner.researchSources.importDoi({ projectId: created.id, doi: "10.1234/blocked" }), /项目已归档/);
  const restored = await owner.researchProjects.restore({ projectId: created.id, version: 3 });
  assert.equal(restored.version, 4);
});
