import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const start = await readFile(join(root, "launchers/启动完整开发环境.command"), "utf8");
const stop = await readFile(join(root, "launchers/停止完整开发环境.command"), "utf8");
function launcherFunction(source: string, name: string) {
  const body = source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m"))?.[0];
  assert.ok(body, name);
  return body;
}
const stopWorker = launcherFunction(start, "stop_graph_update_worker");
const startWorker = launcherFunction(start, "start_graph_update_worker");
const readyWorker = launcherFunction(start, "graph_update_worker_ready");

function runFunctions(directory: string, body: string, pollMs = "1000") {
  // Never source or execute either launcher: Docker/npm/curl/open are unavailable stubs.
  return spawnSync("zsh", ["-f", "-e", "-c", `
BACKEND_DIR="$1/backend"
RUNTIME_DIR="$1/runtime"
docker() { exit 99; }
npm() { exit 99; }
curl() { exit 99; }
open() { exit 99; }
${stopWorker}
${startWorker}
${readyWorker}
${body}
`, "launcher-test", directory], { cwd: directory, encoding: "utf8", timeout: 20_000,
    env: { ...process.env, GRAPH_UPDATE_POLL_MS: pollMs } });
}

test("本地launcher先停止图谱worker，再执行版本迁移，且只有完整心跳才报告全部就绪", () => {
  assert.equal(stopWorker, launcherFunction(stop, "stop_graph_update_worker"));
  assert.match(start, /^npm run db:migrate$/m);
  assert.doesNotMatch(start, /^\s*npm run db:push\b/m);
  assert.ok(start.indexOf("\nstop_graph_update_worker || exit 1") < start.indexOf("\nnpm run db:migrate"));
  assert.ok(start.indexOf("\nnpm run db:migrate") < start.indexOf("\nstart_graph_update_worker\n"));
  assert.ok(start.indexOf("\nnpm run db:seed") < start.indexOf("\nstart_graph_update_worker\n"));
  assert.match(start, /if \[ "\$FRONTEND_READY" -eq 1 \] && \[ "\$BACKEND_READY" -eq 1 \] && \[ "\$GRAPH_UPDATE_READY" -eq 1 \] && \[ "\$RESEARCH_INDEX_READY" -eq 1 \]; then/);
  assert.ok(stop.indexOf("\nstop_graph_update_worker || exit 1") < stop.indexOf("\ndocker compose"));
  assert.match(startWorker, /exec nohup env GRAPH_UPDATE_HEARTBEAT_FILE=/);
  assert.match(startWorker, /node --import tsx "\$BACKEND_DIR\/src\/lib\/graph-update-worker.ts"/);
  assert.doesNotMatch(startWorker, /npm run|dist\//, "开发模式直接记录Node PID，不依赖旧dist或npm子进程");
});

test("launcher提取函数可独立启动/健康/重启/停止临时worker，拒绝陈旧心跳与错误PID", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graph-launcher-test-"));
  const runtime = join(directory, "runtime");
  const pidFile = join(runtime, "graph-update-worker.pid");
  const heartbeatFile = join(runtime, "graph-update-worker-heartbeat.json");
  await mkdir(join(directory, "backend/src/lib"), { recursive: true });
  await mkdir(runtime);
  await symlink(join(root, "node_modules"), join(directory, "node_modules"), "dir");
  await writeFile(join(directory, "backend/package.json"), '{"type":"module"}\n');
  await writeFile(join(directory, "backend/src/lib/graph-update-worker.ts"), `
import { writeFileSync } from "node:fs";
writeFileSync(process.env.GRAPH_UPDATE_HEARTBEAT_FILE, JSON.stringify({ status: "idle", updatedAt: new Date().toISOString() }));
const timer = setInterval(() => {}, 1000);
process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
`);
  t.after(async () => {
    // Any leftover process must still match this private fixture path before termination.
    runFunctions(directory, "stop_graph_update_worker");
    await rm(directory, { recursive: true, force: true });
  });
  const lifecycle = runFunctions(directory, `
await_ready() {
  for _ in {1..100}; do
    graph_update_worker_ready && return 0
    sleep 0.05
  done
  return 1
}
start_graph_update_worker
await_ready
first_worker_pid="$(cat "$RUNTIME_DIR/graph-update-worker.pid")"
stop_graph_update_worker
! kill -0 "$first_worker_pid" 2>/dev/null
[ ! -f "$RUNTIME_DIR/graph-update-worker.pid" ]
[ ! -f "$RUNTIME_DIR/graph-update-worker-heartbeat.json" ]
start_graph_update_worker
await_ready
second_worker_pid="$(cat "$RUNTIME_DIR/graph-update-worker.pid")"
[ "$first_worker_pid" != "$second_worker_pid" ]
stop_graph_update_worker
! kill -0 "$second_worker_pid" 2>/dev/null
printf 'LIFECYCLE_OK'
`);
  const log = await readFile(join(runtime, "graph-update-worker.log"), "utf8").catch(() => "");
  assert.equal(lifecycle.status, 0, `${lifecycle.stderr}\n${lifecycle.stdout}\n${log}`);
  assert.equal(lifecycle.stdout, "LIFECYCLE_OK");
  for (const pid of ["0", "1", "-1", "invalid", String(process.pid)]) {
    await writeFile(pidFile, pid);
    const result = runFunctions(directory, "stop_graph_update_worker");
    assert.notEqual(result.status, 0, `unsafe PID ${pid} must be rejected`);
    assert.equal(await readFile(pidFile, "utf8"), pid);
  }
  // Readiness only reads the current test process and a private heartbeat fixture.
  await writeFile(pidFile, String(process.pid));
  for (const [status, updatedAt, pollMs, ready] of [
    ["idle", new Date().toISOString(), "1000", true],
    ["working", new Date().toISOString(), "1000", true],
    ["error", new Date().toISOString(), "1000", false],
    ["idle", "invalid", "1000", false],
    ["idle", new Date(Date.now() - 31_000).toISOString(), "1000", false],
    ["idle", new Date(Date.now() + 60_000).toISOString(), "1000", false],
    ["idle", new Date(Date.now() - 60_000).toISOString(), "60000", true],
    ["idle", new Date(Date.now() - 76_000).toISOString(), "60000", false]
  ] as const) {
    await writeFile(heartbeatFile, JSON.stringify({ status, updatedAt }));
    const result = runFunctions(directory, "graph_update_worker_ready", pollMs);
    assert.equal(result.status === 0, ready, `${status}/${updatedAt}: ${result.stderr}`);
  }
  await writeFile(heartbeatFile, "{broken");
  assert.notEqual(runFunctions(directory, "graph_update_worker_ready").status, 0);
  await rm(pidFile);
});
