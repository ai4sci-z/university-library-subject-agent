import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { connect } from "node:net";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const backend = resolve(root, "backend");
const composeFile = resolve(backend, "docker-compose.test.yml");
const testDatabaseUrl = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const testMigrationDatabaseUrl = "mysql://root:test_root_password@127.0.0.1:3307/subject_agent_test";
const composeArgs = ["compose", "--project-name", "subject-agent-test", "--file", composeFile];
const testEnv = {
  ...process.env,
  NODE_ENV: "test",
  REQUIRE_MYSQL_INTEGRATION: "1",
  RESEARCH_EMBED_BASE_URL: "",
  RESEARCH_EMBED_API_KEY: "",
  RESEARCH_EMBED_MODEL: "",
  RESEARCH_EMBED_MODEL_VERSION: "",
  REDIS_URL: ""
};
// Keep the resolved loopback fixture as the single source of truth for all child processes.
// Property assignment also makes it clear this is a runtime value, not a checked-in credential.
testEnv.DATABASE_URL = testDatabaseUrl;
testEnv.MIGRATION_DATABASE_URL = testMigrationDatabaseUrl;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    env: testEnv,
    encoding: "utf8",
    stdio: options.capture ? "pipe" : "inherit"
  });
  if (result.error) throw result.error;
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} 执行失败（退出码 ${result.status ?? "unknown"}）`);
  }
  return result;
}

function stopTestDatabase() {
  run("docker", [...composeArgs, "down", "--remove-orphans"], { allowFailure: true });
}

async function waitForHostPort(port, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await new Promise((resolveReady) => {
      const socket = connect({ host: "127.0.0.1", port });
      socket.setTimeout(1_000);
      socket.once("connect", () => { socket.destroy(); resolveReady(true); });
      socket.once("error", () => resolveReady(false));
      socket.once("timeout", () => { socket.destroy(); resolveReady(false); });
    });
    if (ready) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  throw new Error(`隔离 MySQL 的主机端口 ${port} 在 ${timeoutMs}ms 内未就绪`);
}

let exitCode = 0;
try {
  run("docker", [...composeArgs, "config", "--quiet"]);
  run("docker", [...composeArgs, "up", "--detach", "--wait", "mysql-test"]);
  await waitForHostPort(3307);
  run("npm", ["run", "db:migrate", "--workspace=library-subject-agent-api"]);

  const availableTestFiles = readdirSync(resolve(backend, "tests"))
    .filter((name) => name.endsWith(".test.ts"))
    .sort();
  const requestedTestFiles = process.argv.slice(2);
  const unknownTestFiles = requestedTestFiles.filter((name) => !availableTestFiles.includes(name));
  if (unknownTestFiles.length > 0) {
    throw new Error(`指定的后端测试文件不存在：\n${unknownTestFiles.join("\n")}`);
  }
  const testFiles = (requestedTestFiles.length > 0 ? requestedTestFiles : availableTestFiles)
    .map((name) => `tests/${name}`);
  if (testFiles.length === 0) throw new Error("未发现后端测试文件");

  const result = run(process.execPath, [
    "--import", "tsx",
    "--test",
    "--test-concurrency=1",
    "--test-reporter=tap",
    ...testFiles
  ], { cwd: backend, capture: true, allowFailure: true });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");

  const skipLines = (result.stdout ?? "")
    .split(/\r?\n/)
    .filter((line) => /# SKIP\b/i.test(line));
  const unexpectedSkips = skipLines.filter((line) => !line.includes("Redis 原子信号量"));
  if (unexpectedSkips.length > 0) {
    throw new Error(`隔离测试出现未授权跳过：\n${unexpectedSkips.join("\n")}`);
  }
  if (skipLines.length > 1) {
    throw new Error(`隔离测试跳过数异常：预期最多 1 个 Redis 可选测试，实际 ${skipLines.length} 个`);
  }
  if (result.status !== 0) {
    throw new Error(`后端隔离测试失败（退出码 ${result.status ?? "unknown"}）`);
  }
  console.log(`隔离后端门禁通过：${testFiles.length} 个测试文件，MySQL 集成测试 0 跳过。`);
} catch (error) {
  exitCode = 1;
  console.error(error instanceof Error ? error.message : String(error));
} finally {
  stopTestDatabase();
}

process.exitCode = exitCode;
