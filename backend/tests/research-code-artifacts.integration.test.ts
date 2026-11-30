import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { removeResearchTestUsers, seedResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function artifact(code = "import json\nraw = input()\nprint(json.dumps({'length': len(raw)}))\n") {
  return {
    schemaVersion: "research-python-code-artifact.v1" as const,
    language: "python" as const,
    code,
    entrypoint: { kind: "script" as const, file: "main.py" },
    runtime: { implementation: "cpython" as const, pythonVersion: "3.8", runCommand: ["python3", "main.py"] },
    dependencies: [],
    inputs: [{ name: "payload", kind: "stdin" as const, dataType: "UTF-8 text", required: true, description: "研究输入" }],
    outputs: [{ name: "result", kind: "stdout" as const, dataType: "JSON", description: "统计结果" }],
    seed: { mode: "not_applicable" as const, rationale: "无随机过程" },
    assumptions: ["输入可被 UTF-8 解码"]
  };
}

test("Python 代码产物 ACL、BOLA、幂等、CAS 与拒绝零副作用", { skip: !enabled }, async (t) => {
  // Direct MySQL procedure evidence:
  // researchCodeArtifacts.create, researchCodeArtifacts.list,
  // researchCodeArtifacts.byId, researchCodeArtifacts.createRevision.
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "代码产物测试只能运行在隔离库");
  const [{ researchCodeArtifactsRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/research-code-artifacts.ts"), import("../src/db/client.ts"),
    import("../src/db/schema.ts"), import("drizzle-orm")
  ]);
  const ids = { owner: 989_501, editor: 989_502, reviewer: 989_503, viewer: 989_504, outsider: 989_505, admin: 989_506, ownerB: 989_507 };
  const userIds = Object.values(ids);
  const projectIds: number[] = [];
  const context = (id: number, role: "user" | "admin" = "user") => ({ user: { id, name: `code-${id}`, role }, authMethod: "local" as const, requestId: randomUUID(), clientAddressHash: "code-test" });
  const caller = (id: number, role: "user" | "admin" = "user") => researchCodeArtifactsRouter.createCaller(context(id, role));

  t.after(async () => {
    try {
      if (projectIds.length) {
        await db.update(schema.researchCodeArtifacts).set({ currentRevisionId: null }).where(drizzle.inArray(schema.researchCodeArtifacts.projectId, projectIds));
        await db.update(schema.researchCodeArtifactRevisions).set({ parentRevisionId: null }).where(drizzle.inArray(schema.researchCodeArtifactRevisions.projectId, projectIds));
        await db.delete(schema.researchCodeArtifactRevisions).where(drizzle.inArray(schema.researchCodeArtifactRevisions.projectId, projectIds));
        await db.delete(schema.researchCodeArtifacts).where(drizzle.inArray(schema.researchCodeArtifacts.projectId, projectIds));
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
    } finally {
      try { await removeResearchTestUsers(userIds); }
      finally { await pool.end(); }
    }
  });
  await seedResearchTestUsers(userIds.map((id) => ({ id })));
  const createProject = async (ownerId: number) => {
    const [inserted] = await db.insert(schema.researchProjects).values({ ownerId, title: `code-${randomUUID()}` });
    const projectId = Number(inserted.insertId); projectIds.push(projectId);
    await db.insert(schema.projectMembers).values({ projectId, userId: ownerId, role: "owner" });
    return projectId;
  };
  const projectId = await createProject(ids.owner);
  const projectB = await createProject(ids.ownerB);
  await db.insert(schema.projectMembers).values([
    { projectId, userId: ids.editor, role: "editor" }, { projectId, userId: ids.reviewer, role: "reviewer" },
    { projectId, userId: ids.viewer, role: "viewer" }
  ]);
  const owner = caller(ids.owner); const editor = caller(ids.editor); const reviewer = caller(ids.reviewer);
  const viewer = caller(ids.viewer); const outsider = caller(ids.outsider); const admin = caller(ids.admin, "admin");
  const requestKey = randomUUID();
  const created = await owner.create({ projectId, title: "复现实验脚本", requestKey, artifact: artifact() });
  assert.equal(created.item.currentRevision.validationStatus, "passed");
  assert.equal(created.item.currentRevision.executionPerformed, false);
  assert.equal((await owner.create({ projectId, title: "复现实验脚本", requestKey, artifact: artifact() })).idempotent, true);
  assert.equal((await reviewer.list({ projectId })).items.length, 1);
  assert.equal((await viewer.byId({ projectId, artifactPublicId: created.item.publicId })).item.publicId, created.item.publicId);
  const before = (await db.select().from(schema.researchCodeArtifactRevisions)).length;
  for (const readOnly of [reviewer, viewer]) await assert.rejects(readOnly.create({ projectId, title: "拒绝", requestKey: randomUUID(), artifact: artifact() }), /无权/);
  for (const outside of [outsider, admin]) await assert.rejects(outside.list({ projectId }), /不存在/);
  await assert.rejects(viewer.byId({ projectId: projectB, artifactPublicId: created.item.publicId }), /不存在/);
  await assert.rejects((owner.create as unknown as (input: unknown) => Promise<unknown>)({ projectId, title: "越权", requestKey: randomUUID(), artifact: artifact(), createdBy: ids.admin }), /Unrecognized key/);
  await assert.rejects((owner.create as unknown as (input: unknown) => Promise<unknown>)({
    projectId, title: "伪造模型来源", requestKey: randomUUID(), artifact: {
      ...artifact(), provenance: {
        modelAlias: "deepseek-v4-flash", promptVersion: "forged", toolVersion: "forged",
        sourceRevisionIds: ["cross-project-revision"], generationRequestHash: "a".repeat(64)
      }
    }
  }), /Unrecognized key/);
  await assert.rejects(owner.create({ projectId, title: "危险", requestKey: randomUUID(), artifact: artifact("import os\nos.system('id')\n") }), /静态验证/);
  assert.equal((await db.select().from(schema.researchCodeArtifactRevisions)).length, before, "全部拒绝路径必须零落盘");
  const storedInitial = await db.select().from(schema.researchCodeArtifactRevisions)
    .where(drizzle.eq(schema.researchCodeArtifactRevisions.publicId, created.item.currentRevision.publicId)).limit(1);
  assert.equal(storedInitial[0]?.modelAlias, "manual-user-authored");
  assert.equal(storedInitial[0]?.toolVersion, "research-code-api.v1");
  assert.deepEqual((storedInitial[0]?.artifactDocument as { provenance?: { sourceRevisionIds?: unknown } }).provenance?.sourceRevisionIds, []);
  assert.match((storedInitial[0]?.artifactDocument as { provenance?: { generationRequestHash?: string } }).provenance?.generationRequestHash ?? "", /^[0-9a-f]{64}$/);

  const revisedArtifact = artifact("import json\nraw = input()\nprint(json.dumps({'chars': len(raw)}, sort_keys=True))\n");
  const revisionRequestKey = randomUUID();
  const revised = await editor.createRevision({ projectId, artifactPublicId: created.item.publicId,
    expectedCurrentRevisionPublicId: created.item.currentRevision.publicId, requestKey: revisionRequestKey, artifact: revisedArtifact, changeSummary: "稳定输出字段" });
  assert.equal(revised.item.currentRevision.revisionNo, 2);
  const revisionReplay = await editor.createRevision({ projectId, artifactPublicId: created.item.publicId,
    expectedCurrentRevisionPublicId: created.item.currentRevision.publicId, requestKey: revisionRequestKey, artifact: revisedArtifact, changeSummary: "稳定输出字段" });
  assert.equal(revisionReplay.idempotent, true);
  assert.equal(revisionReplay.item.currentRevision.publicId, revised.item.currentRevision.publicId);
  const revisionsBeforeStale = (await db.select().from(schema.researchCodeArtifactRevisions)).length;
  await assert.rejects(editor.createRevision({ projectId, artifactPublicId: created.item.publicId,
    expectedCurrentRevisionPublicId: created.item.currentRevision.publicId, requestKey: revisionRequestKey,
    artifact: artifact("import json\nraw = input()\nprint(json.dumps({'different': len(raw)}))\n"), changeSummary: "复用键攻击" }), /已变化/);
  await assert.rejects(owner.createRevision({ projectId, artifactPublicId: created.item.publicId,
    expectedCurrentRevisionPublicId: created.item.currentRevision.publicId, requestKey: randomUUID(),
    artifact: artifact("import json\nraw = input()\nprint(json.dumps({'stale': len(raw)}))\n") }), /已变化/);
  assert.equal((await db.select().from(schema.researchCodeArtifactRevisions)).length, revisionsBeforeStale, "过期 CAS 不得留下孤儿修订");
});
