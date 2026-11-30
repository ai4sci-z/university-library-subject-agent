import { pathToFileURL } from "node:url";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { graphUpdateTasks, users } from "../src/db/schema.js";
import { env } from "../src/env.js";
import { createGraphUpdateTask, getGraphUpdateTask, setGraphUpdateTaskEnabled } from "../src/lib/graph-update-store.js";
import { runOneGraphUpdate } from "../src/lib/graph-update-worker.js";

export async function seedGraphUpdateDemo() {
  const database = new URL(env.DATABASE_URL);
  if (env.NODE_ENV === "production" || !["127.0.0.1", "localhost"].includes(database.hostname)
    || !["3306", "3307", ""].includes(database.port) || !["/subject_agent", "/subject_agent_test"].includes(database.pathname)) {
    throw new Error("图谱任务演示仅允许本地开发或隔离测试库");
  }
  const [admin] = await db.select().from(users).where(eq(users.role, "admin")).orderBy(users.id).limit(1);
  if (!admin) throw new Error("请先创建本地管理员账号");
  const ctx = { user: { id: admin.id, name: admin.name, role: "admin" as const }, authMethod: "local" as const };
  const results: Array<{ taskId: number; status: string }> = [];
  for (const [mode, requestKey] of [
    ["full", "953949c7-7dca-4552-8923-e7c0c2a67201"],
    ["incremental", "953949c7-7dca-4552-8923-e7c0c2a67202"]
  ] as const) {
    const task = await createGraphUpdateTask({ requestKey, name: `本地演示：图谱${mode === "full" ? "全量更新" : "增量核对"}`, mode, trigger: "manual" }, ctx);
    const detail = await getGraphUpdateTask({ id: task.id, page: 1, pageSize: 1 });
    const run = detail.runs[0];
    if (!run) throw new Error("演示任务缺少执行记录");
    // Target only the demo run, without dispatching unrelated user schedules.
    const result = run.status === "queued" ? await runOneGraphUpdate({ runId: run.id }) : { status: run.status };
    results.push({ taskId: task.id, status: result.status });
    if (result.status !== "succeeded") throw new Error("演示图谱构建未完成，请在管理页检查真实失败记录");
  }
  const requestKey = "953949c7-7dca-4552-8923-e7c0c2a67203";
  const [existing] = await db.select().from(graphUpdateTasks).where(and(eq(graphUpdateTasks.createdBy, admin.id), eq(graphUpdateTasks.requestKey, requestKey)));
  if (!existing) {
    const task = await createGraphUpdateTask({ requestKey, name: "本地演示：每日增量计划（初始暂停）", mode: "incremental", trigger: "scheduled",
      runAt: new Date(Date.now() + 86_400_000).toISOString(), repeatMinutes: 1440 }, ctx);
    await setGraphUpdateTaskEnabled(task.id, false, ctx);
  }
  return { results, scheduledDemo: "initially_paused", modelCalls: 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seedGraphUpdateDemo().then((result) => console.log(JSON.stringify(result)))
    .catch(() => { console.error("图谱任务演示初始化失败，请检查本地管理页中的执行记录"); process.exitCode = 1; })
    .finally(() => pool.end());
}
