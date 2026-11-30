import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { PoolConnection } from "mysql2/promise";
import { seedResearchTestUsers, removeResearchTestUsers } from "./fixtures/research-test-users.ts";

const TEST_DATABASE_URL = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const enabled = process.env.DATABASE_URL === TEST_DATABASE_URL;

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("项目恢复在授权变化后必须重新核对当前所有者", { skip: !enabled, timeout: 30_000 }, async (t) => {
  assert.equal(process.env.DATABASE_URL, TEST_DATABASE_URL, "恢复竞态测试只能运行在隔离库");
  const [{ appRouter }, { db, pool }, schema, drizzle] = await Promise.all([
    import("../src/api/root.ts"),
    import("../src/db/client.ts"),
    import("../src/db/schema.ts"),
    import("drizzle-orm")
  ]);
  const ownerId = 989_001;
  const successorId = 989_002;
  const marker = randomUUID();
  const projectIds: number[] = [];
  const context = (userId: number) => ({
    user: { id: userId, name: `恢复竞态测试-${userId}`, role: "user" as const },
    authMethod: "local" as const,
    requestId: `${marker}-${userId}`,
    clientAddressHash: "research-project-restore-race"
  });
  const owner = appRouter.createCaller(context(ownerId));
  let holder: PoolConnection | undefined;

  t.after(async () => {
    try {
      if (holder) {
        await holder.rollback().catch(() => undefined);
        holder.release();
        holder = undefined;
      }
      if (projectIds.length) {
        await db.delete(schema.auditLogs).where(drizzle.inArray(schema.auditLogs.actorId, [ownerId, successorId]));
        await db.delete(schema.projectMembers).where(drizzle.inArray(schema.projectMembers.projectId, projectIds));
        await db.delete(schema.researchProjects).where(drizzle.inArray(schema.researchProjects.id, projectIds));
      }
    } finally {
      await removeResearchTestUsers([ownerId, successorId]);
      await pool.end();
    }
  });

  await seedResearchTestUsers([{ id: ownerId }, { id: successorId }]);
  const created = await owner.researchProjects.create({ title: `恢复竞态-${marker}` });
  projectIds.push(created.id);
  await db.insert(schema.projectMembers).values({ projectId: created.id, userId: successorId, role: "editor" });
  const archived = await owner.researchProjects.archive({ projectId: created.id, version: created.version });

  // Hold the project row while the old owner completes the transaction-outside ACL preflight.
  // The ownership change then commits before the restore transaction can update the row.
  holder = await pool.getConnection();
  const preflightReached = latch();
  const originalQuery = pool.query.bind(pool);
  t.mock.method(pool, "query", async (options: unknown, values?: unknown) => {
    const sql = typeof options === "string" ? options : String((options as { sql?: unknown })?.sql ?? "");
    const result = await originalQuery(options as never, values as never);
    if (/research_projects/i.test(sql) && /project_members/i.test(sql) && /inner join/i.test(sql)) {
      preflightReached.resolve();
    }
    return result;
  });

  await holder.beginTransaction();
  await holder.query("SELECT id FROM research_projects WHERE id = ? FOR UPDATE", [created.id]);
  const pendingRestore = owner.researchProjects.restore({ projectId: created.id, version: archived.version });
  await preflightReached.promise;

  await holder.query("UPDATE project_members SET role = 'editor' WHERE project_id = ? AND user_id = ?", [created.id, ownerId]);
  await holder.query("UPDATE project_members SET role = 'owner' WHERE project_id = ? AND user_id = ?", [created.id, successorId]);
  await holder.query("UPDATE research_projects SET owner_id = ? WHERE id = ?", [successorId, created.id]);
  await holder.commit();
  holder.release();
  holder = undefined;

  await assert.rejects(pendingRestore, (error: unknown) => {
    assert.equal((error as { code?: string }).code, "NOT_FOUND");
    return true;
  }, "失去所有权的旧请求不得恢复项目");

  const [project] = await db.select({ ownerId: schema.researchProjects.ownerId, status: schema.researchProjects.status, version: schema.researchProjects.version })
    .from(schema.researchProjects).where(drizzle.eq(schema.researchProjects.id, created.id));
  assert.deepEqual(project, { ownerId: successorId, status: "archived", version: archived.version });
  const restoreAudits = await db.select({ id: schema.auditLogs.id }).from(schema.auditLogs).where(drizzle.and(
    drizzle.eq(schema.auditLogs.actorId, ownerId), drizzle.eq(schema.auditLogs.action, "research_project.restore")
  ));
  assert.equal(restoreAudits.length, 0, "被拒绝的恢复不得写入成功审计");
});
