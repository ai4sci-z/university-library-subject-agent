import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

test("项目成员邀请、角色、移除、所有权转移与 BOLA 拒绝形成原子闭环", { skip: !enabled }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "成员安全集成测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const marker = randomUUID();
  const identities = [
    { id: 987_001, username: `owner-${marker}`, name: "成员测试所有者" },
    { id: 987_002, username: `editor-${marker}`, name: "成员测试编辑" },
    { id: 987_003, username: `reviewer-${marker}`, name: "成员测试审阅" },
    { id: 987_004, username: `outsider-${marker}`, name: "成员测试外部用户" }
  ];
  const projectIds: number[] = [];
  const userIds = identities.map((item) => item.id);

  await db.insert(schema.users).values(identities.map((item) => ({
    id: item.id,
    name: item.name,
    email: `${item.username}@example.invalid`,
    role: "user" as const
  })));
  await db.insert(schema.localUsers).values(identities.map((item) => ({
    userId: item.id,
    username: item.username,
    displayName: item.name,
    email: `${item.username}@example.invalid`,
    role: "user" as const,
    passwordHash: "integration-test-not-a-login-secret",
    status: "active" as const,
    emailVerifiedAt: new Date()
  })));

  t.after(async () => {
    if (projectIds.length) {
      await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
      await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
    }
    await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, userIds));
    await db.delete(schema.localUsers).where(drizzle.inArray(schema.localUsers.userId, userIds));
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds));
    await pool.end();
  });

  const caller = (index: number) => appRouter.createCaller({
    user: { id: identities[index]!.id, name: identities[index]!.name, role: "user" },
    authMethod: "local" as const,
    requestId: `${marker}-${index}`,
    clientAddressHash: "research-members-test"
  });
  const owner = caller(0);
  const editor = caller(1);
  const reviewer = caller(2);
  const outsider = caller(3);

  const first = await owner.researchProjects.create({ title: `成员安全-${marker}` });
  const foreign = await outsider.researchProjects.create({ title: `外部项目-${marker}` });
  projectIds.push(first.id, foreign.id);

  const expectCode = async (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });
  await expectCode(outsider.researchProjects.members.list({ projectId: first.id }), "NOT_FOUND");

  // 撤权与项目写入并发时允许“写先提交”或“撤权先提交”两种线性化结果，
  // 但绝不允许撤权审计已落库后旧 editor 又成功写入。
  const raceProject = await owner.researchProjects.create({ title: `撤权竞态-${marker}` });
  projectIds.push(raceProject.id);
  const raceEditor = await owner.researchProjects.members.add({
    projectId: raceProject.id, username: identities[1]!.username, role: "editor"
  });
  const [downgradeResult, writeResult] = await Promise.allSettled([
    owner.researchProjects.members.updateRole({ projectId: raceProject.id, memberId: raceEditor.id, role: "viewer" }),
    editor.researchProjects.update({ projectId: raceProject.id, version: 1, title: `竞态写入-${marker}` })
  ]);
  assert.equal(downgradeResult.status, "fulfilled", "owner 的撤权必须成功");
  const raceAudits = await db.select({ id: schema.auditLogs.id, action: schema.auditLogs.action })
    .from(schema.auditLogs).where(drizzle.and(
      drizzle.inArray(schema.auditLogs.actorId, [identities[0]!.id, identities[1]!.id]),
      drizzle.inArray(schema.auditLogs.action, ["research_project.member_role_update", "research_project.update"])
    )).orderBy(schema.auditLogs.id);
  const downgradeAudit = raceAudits.find((row) => row.action === "research_project.member_role_update");
  assert.ok(downgradeAudit);
  if (writeResult.status === "fulfilled") {
    const writeAudit = raceAudits.find((row) => row.action === "research_project.update");
    assert.ok(writeAudit && writeAudit.id < downgradeAudit.id,
      "并发写若成功，只能线性化在撤权提交之前");
  } else {
    assert.match(String(writeResult.reason), /无权|不存在/);
  }
  await expectCode(editor.researchProjects.update({
    projectId: raceProject.id,
    version: writeResult.status === "fulfilled" ? 2 : 1,
    title: "撤权后的后续写入"
  }), "FORBIDDEN");

  const editorMember = await owner.researchProjects.members.add({
    projectId: first.id, username: identities[1]!.username, role: "editor"
  });
  const reviewerMember = await owner.researchProjects.members.add({
    projectId: first.id, username: identities[2]!.username, role: "reviewer"
  });
  await expectCode(owner.researchProjects.members.add({
    projectId: first.id, username: identities[1]!.username, role: "viewer"
  }), "CONFLICT");
  assert.equal((await editor.researchProjects.update({ projectId: first.id, version: 1, title: "编辑可写" })).version, 2);
  const editorReadOnlyMembers = await editor.researchProjects.members.list({ projectId: first.id });
  assert.equal(editorReadOnlyMembers.items.length, 3, "有效协作者可以只读成员目录");
  await expectCode(editor.researchProjects.members.add({
    projectId: first.id, username: identities[3]!.username, role: "viewer"
  }), "FORBIDDEN");
  await expectCode(editor.researchProjects.members.updateRole({
    projectId: first.id, memberId: reviewerMember.id, role: "viewer"
  }), "FORBIDDEN");
  await expectCode(reviewer.researchProjects.members.remove({
    projectId: first.id, memberId: editorMember.id
  }), "FORBIDDEN");
  assert.equal((await reviewer.researchProjects.members.list({ projectId: first.id })).items.length, 3,
    "reviewer 可以查看协作成员但不能管理");
  await expectCode(reviewer.researchProjects.update({ projectId: first.id, version: 2, title: "审阅者越权" }), "FORBIDDEN");

  const beforeSwap = await owner.researchProjects.members.list({ projectId: first.id });
  const foreignOwner = (await outsider.researchProjects.members.list({ projectId: foreign.id })).items.find((item) => item.role === "owner")!;
  await expectCode(owner.researchProjects.members.updateRole({
    projectId: first.id, memberId: foreignOwner.id, role: "viewer"
  }), "NOT_FOUND");
  assert.deepEqual(await owner.researchProjects.members.list({ projectId: first.id }), beforeSwap, "跨项目 memberId 拒绝后不得产生副作用");

  await owner.researchProjects.members.updateRole({ projectId: first.id, memberId: editorMember.id, role: "viewer" });
  assert.equal((await editor.researchProjects.members.list({ projectId: first.id })).items.length, 3,
    "viewer 可以查看协作成员但不能写项目");
  await expectCode(editor.researchProjects.update({ projectId: first.id, version: 2, title: "降权后越权" }), "FORBIDDEN");
  await owner.researchProjects.members.remove({ projectId: first.id, memberId: editorMember.id });
  await expectCode(editor.researchProjects.byId({ projectId: first.id }), "NOT_FOUND");

  await expectCode(owner.researchProjects.members.remove({
    projectId: first.id,
    memberId: (await owner.researchProjects.members.list({ projectId: first.id })).items.find((item) => item.role === "owner")!.id
  }), "CONFLICT");
  const transferred = await owner.researchProjects.members.transferOwnership({
    projectId: first.id, memberId: reviewerMember.id, version: 2
  });
  assert.equal(transferred.ownerId, identities[2]!.id);
  assert.equal(transferred.version, 3);
  const formerOwnerReadOnlyMembers = await owner.researchProjects.members.list({ projectId: first.id });
  assert.equal(formerOwnerReadOnlyMembers.items.find((item) => item.userId === identities[0]!.id)?.role, "editor");
  const finalMembers = await reviewer.researchProjects.members.list({ projectId: first.id });
  assert.equal(finalMembers.items.filter((item) => item.role === "owner").length, 1);
  assert.equal(finalMembers.items.find((item) => item.userId === identities[0]!.id)?.role, "editor");
  assert.equal((await reviewer.researchProjects.byId({ projectId: first.id })).ownerId, identities[2]!.id);

  const audits = await db.select({ action: schema.auditLogs.action }).from(schema.auditLogs)
    .where(drizzle.inArray(schema.auditLogs.actorId, userIds));
  for (const action of ["research_project.member_add", "research_project.member_role_update", "research_project.member_remove", "research_project.owner_transfer"]) {
    assert.ok(audits.some((row) => row.action === action), `${action} 必须留下审计记录`);
  }
});
