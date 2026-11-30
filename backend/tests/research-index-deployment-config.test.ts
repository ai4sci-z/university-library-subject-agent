import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { runInNewContext } from "node:vm";
import { resolveResearchEmbeddingConfig } from "../src/lib/research-embedding.ts";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const compose = read("deploy/docker-compose.production.yml");
const example = parseEnv(read("deploy/.env.production.example"));
const deploy = read("deploy/一键部署.sh");
const verify = read("deploy/verify-release.sh");
const start = read("launchers/启动完整开发环境.command");
const stop = read("launchers/停止完整开发环境.command");
const status = read("launchers/查看完整环境状态.command");
const worker = compose.match(/^  index-worker:\n[\s\S]*?(?=^  [a-z][\w-]*:)/m)?.[0];
assert.ok(worker);
const health = JSON.parse(worker.match(/      test: (\[.*\])/)![1]!) as string[];
const embedKeys = ["LLM_API_KEY", "LLM_BASE_URL", "LLM_EMBED_MODEL", "SILICONFLOW_API_KEY", "SILICONFLOW_BASE_URL",
  "RESEARCH_EMBED_BASE_URL", "RESEARCH_EMBED_API_KEY",
  "RESEARCH_EMBED_MODEL", "RESEARCH_EMBED_MODEL_VERSION", "RESEARCH_EMBED_BATCH_SIZE", "RESEARCH_EMBED_TIMEOUT_MS",
  "RESEARCH_EMBED_MAX_ATTEMPTS"];

// Configuration only: no daemon requests, real env files, image pulls or service starts.
const fixtureEnv = {
  PATH: process.env.PATH,
  COMPOSE_DISABLE_ENV_FILE: "1",
  PUBLIC_ORIGIN: "https://index-config.example.invalid",
  ...Object.fromEntries(["MYSQL_ROOT_PASSWORD", "MYSQL_APP_PASSWORD", "JWT_SECRET", "SEARXNG_SECRET",
    "DEEPSEEK_USER_SCOPE_SECRET", "RESEARCH_IMAGE_SANITIZER_SHARED_SECRET"]
    .map((key) => [key, `test-only-placeholder-${key.toLowerCase()}`]))
};
const composeAvailable = spawnSync("docker", ["compose", "version", "--short"], {
  env: fixtureEnv, encoding: "utf8", timeout: 10_000
}).status === 0;
const composeOptions = { skip: composeAvailable ? false : "Docker Compose CLI is required for offline config validation" };

interface Service {
  environment: Record<string, string>;
  image: string;
  command: string[];
  user: string;
  read_only: boolean;
  cap_drop: string[];
  security_opt: string[];
  mem_limit: number | string;
  cpus: number | string;
  pids_limit: number;
  tmpfs: string[];
  networks: Record<string, unknown>;
  depends_on: Record<string, { condition: string }>;
  logging: { driver: string; options: Record<string, string> };
  stop_grace_period: string;
  healthcheck: { test: string[] };
  volumes?: unknown[];
  ports?: unknown[];
}

function render(overrides: Record<string, string> = {}) {
  const result = spawnSync("docker", ["compose", "--project-name", "research-index-config-test",
    "--project-directory", fileURLToPath(new URL("../../deploy/", import.meta.url)),
    "--env-file", "/dev/null", "--file", "-", "config", "--format", "json"], {
    input: compose, env: { ...fixtureEnv, ...overrides }, encoding: "utf8", timeout: 10_000
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return JSON.parse(result.stdout).services as Record<string, Service>;
}

function shellFunction(source: string, name: string) {
  const value = source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m"))?.[0];
  assert.ok(value, name);
  return value;
}

test("research index build and both npm entrypoints use the shared runtime image", () => {
  const backend = JSON.parse(read("backend/package.json")).scripts;
  const root = JSON.parse(read("package.json")).scripts;
  assert.ok(backend.build.split(" && ").includes("esbuild src/lib/research-index-worker.ts --bundle --platform=node --format=esm --packages=external --outfile=dist/index-worker.js"));
  assert.equal(backend["worker:research-index"], "node dist/index-worker.js");
  assert.equal(backend["worker:research-index:dev"], "tsx src/lib/research-index-worker.ts");
  for (const suffix of ["", ":dev"]) {
    assert.equal(root[`worker:research-index${suffix}`], `npm run worker:research-index${suffix} --workspace=library-subject-agent-api --`);
  }
  assert.match(read("deploy/backend.Dockerfile"), /COPY --from=builder \/app\/backend\/dist \.\/backend\/dist/);
  assert.equal(example.RESEARCH_INDEX_POLL_MS, "1000");
  assert.equal(example.RESEARCH_INDEX_WORKER_MEMORY_LIMIT, "512m");
  assert.equal(example.RESEARCH_INDEX_WORKER_CPU_LIMIT, "0.5");
  assert.equal(example.RESEARCH_INDEX_STOP_GRACE_PERIOD, "3m");
  assert.equal(example.RESEARCH_EMBED_MODEL, "BAAI/bge-m3");
  assert.equal(example.RESEARCH_EMBED_MODEL_VERSION, "");
});

for (const [name, overrides, model, version] of [
  ["no deployment model override", {}, "", ""],
  ["empty values remain available to the resolver", Object.fromEntries(embedKeys.map((key) => [key, ""])), "", ""],
  ["OpenAI-compatible fallback", { LLM_API_KEY: "fake-key-embedding", LLM_BASE_URL: "http://campus-embedding:8000/v1",
    LLM_EMBED_MODEL: "campus-embed", RESEARCH_EMBED_MODEL: "", RESEARCH_EMBED_MODEL_VERSION: "" }, "", ""],
  ["explicit model and version", { RESEARCH_EMBED_MODEL: "campus-bge", RESEARCH_EMBED_MODEL_VERSION: "campus-bge-v2",
    SILICONFLOW_API_KEY: "fake-key-siliconflow", SILICONFLOW_BASE_URL: "https://embedding.example.invalid/v1",
    RESEARCH_EMBED_BATCH_SIZE: "16", RESEARCH_EMBED_TIMEOUT_MS: "45000", RESEARCH_EMBED_MAX_ATTEMPTS: "2",
    LLM_API_KEY: "fake-key-backup", LLM_BASE_URL: "http://campus-embedding:8000/v1", LLM_EMBED_MODEL: "backup-embed"
  }, "campus-bge", "campus-bge-v2"],
  ["version defaults in the resolver", { RESEARCH_EMBED_MODEL: "campus-model-v3" }, "campus-model-v3", ""]
] as const) {
  test(`API, ingestion and index worker embedding config: ${name}`, composeOptions, () => {
    const services = render(overrides);
    for (const name of ["backend", "ingestion-worker", "index-worker"]) {
      const env = services[name]!.environment;
      for (const key of embedKeys) {
        assert.equal(typeof env[key], "string", `${name}.${key} must be explicitly passed`);
        assert.equal(env[key], services.backend!.environment[key], `${name}.${key}`);
      }
      assert.equal(env.RESEARCH_EMBED_MODEL, model);
      assert.equal(env.RESEARCH_EMBED_MODEL_VERSION, version);
      for (const [key, value] of Object.entries(overrides)) {
        if (value) assert.equal(env[key], value, `${name}.${key}`);
      }
    }
  });
}

test("dedicated campus embedding credentials reach only their three consumers", composeOptions, () => {
  const overrides = { RESEARCH_EMBED_BASE_URL: "http://campus-embedding:8000/v1",
    RESEARCH_EMBED_API_KEY: "fake-key-campus", RESEARCH_EMBED_MODEL: "campus-embed" };
  const services = render(overrides);
  for (const [name, service] of Object.entries(services)) {
    for (const key of ["RESEARCH_EMBED_BASE_URL", "RESEARCH_EMBED_API_KEY"] as const) {
      assert.equal(service.environment?.[key], ["backend", "ingestion-worker", "index-worker"].includes(name)
        ? overrides[key] : undefined, `${name}.${key}`);
    }
  }
});

test("Compose preserves missing dedicated model and legacy resolver defaults", composeOptions, () => {
  const incomplete = render({ RESEARCH_EMBED_BASE_URL: "http://campus-embedding:8000/v1",
    RESEARCH_EMBED_API_KEY: "fake-key-campus", SILICONFLOW_API_KEY: "fake-key-merchant", LLM_EMBED_MODEL: "chat-model" });
  for (const name of ["backend", "ingestion-worker", "index-worker"]) {
    assert.equal(resolveResearchEmbeddingConfig(incomplete[name]!.environment), null);
  }
  const legacy = render({ SILICONFLOW_API_KEY: "fake-key-merchant" });
  assert.equal(resolveResearchEmbeddingConfig(legacy.backend!.environment)?.model, "BAAI/bge-m3");
  const fallback = render({ LLM_API_KEY: "fake-key-backup", LLM_BASE_URL: "http://campus-embedding:8000/v1",
    LLM_EMBED_MODEL: "campus-embed" });
  assert.equal(resolveResearchEmbeddingConfig(fallback.backend!.environment)?.model, "campus-embed");
});

test("index Compose service has bounded isolation, only embedding credentials and no exposed ports or object mounts", composeOptions, () => {
  const services = render();
  const index = services["index-worker"]!;
  assert.equal(index.image, services.backend!.image);
  assert.equal(index.user, "node");
  assert.equal(index.read_only, true);
  assert.deepEqual(index.cap_drop, ["ALL"]);
  assert.deepEqual(index.security_opt, ["no-new-privileges:true"]);
  assert.equal(index.pids_limit, 64);
  assert.equal(Number(index.mem_limit), 512 * 1024 * 1024);
  assert.equal(Number(index.cpus), 0.5);
  assert.equal(index.stop_grace_period, "3m0s");
  assert.deepEqual(index.command, ["node", "backend/dist/index-worker.js"]);
  assert.deepEqual(index.tmpfs, ["/tmp:rw,noexec,nosuid,nodev,size=8m"]);
  assert.deepEqual(Object.keys(index.networks), ["private"]);
  assert.deepEqual(Object.keys(index.depends_on), ["mysql"]);
  assert.equal(index.depends_on.mysql!.condition, "service_healthy");
  assert.equal(index.volumes, undefined);
  assert.equal(index.ports, undefined);
  assert.deepEqual(index.logging, { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } });
  assert.equal(index.environment.DATABASE_URL, services.backend!.environment.DATABASE_URL);
  assert.deepEqual(Object.keys(index.environment).sort(), [...embedKeys, "NODE_ENV", "DATABASE_URL",
    "RESEARCH_INDEX_POLL_MS", "RESEARCH_INDEX_HEARTBEAT_FILE"].sort());
  assert.equal(index.environment.RESEARCH_INDEX_HEARTBEAT_FILE, "/tmp/research-index-heartbeat.json");
  assert.deepEqual(index.healthcheck.test, health);
});

test("index worker poll and resource budgets can be configured independently", composeOptions, () => {
  const index = render({ RESEARCH_INDEX_POLL_MS: "60000", RESEARCH_INDEX_WORKER_MEMORY_LIMIT: "768m",
    RESEARCH_INDEX_WORKER_CPU_LIMIT: "1.0", RESEARCH_INDEX_STOP_GRACE_PERIOD: "5m" })["index-worker"]!;
  assert.equal(index.environment.RESEARCH_INDEX_POLL_MS, "60000");
  assert.equal(Number(index.mem_limit), 768 * 1024 * 1024);
  assert.equal(Number(index.cpus), 1);
  assert.equal(index.stop_grace_period, "5m0s");
});

test("heartbeat checks reject stale, future, malformed and unhealthy records while allowing a long idle poll", () => {
  const ready = shellFunction(start, "research_index_worker_ready");
  const launcherProbe = ready.match(/-e '\n([\s\S]*?)\n  ' /)?.[1];
  assert.ok(launcherProbe);
  const now = Date.now();
  for (const [state, age, poll, version, expected] of [
    ["idle", 0, "1000", 1, true], ["working", 10_000, "1000", 1, true],
    ["error", 0, "1000", 1, false], ["stopping", 0, "1000", 1, false],
    ["idle", 0, "1000", 2, false], ["idle", -60_000, "1000", 1, false],
    ["idle", 31_000, "1000", 1, false], ["idle", 60_000, "60000", 1, true],
    ["idle", 76_000, "60000", 1, false], ["idle", 31_000, "invalid", 1, false],
    ["idle", 76_000, "99999999", 1, false], ["idle", 31_000, "", 1, false],
    ["idle", Number.NaN, "1000", 1, false]
  ] as const) {
    const payload = JSON.stringify({ schemaVersion: version, status: state,
      updatedAt: Number.isFinite(age) ? new Date(now - age).toISOString() : "invalid" });
    for (const code of [health[3]!, launcherProbe]) {
      let exitCode = 0;
      runInNewContext(code, {
        require: () => ({ readFileSync: () => payload }), Date: { now: () => now, parse: Date.parse },
        process: { argv: ["node", "/tmp/test-heartbeat"], env: { RESEARCH_INDEX_HEARTBEAT_FILE: "/tmp/test-heartbeat",
          RESEARCH_INDEX_POLL_MS: poll }, exit: (code: number) => { exitCode = code; } }
      });
      assert.equal(exitCode === 0, expected, `${state}/${age}/${poll}/${version}`);
    }
  }
  for (const payload of ["{invalid", "null"]) {
    for (const code of [health[3]!, launcherProbe]) {
      let exitCode = 0;
      try {
        runInNewContext(code, { require: () => ({ readFileSync: () => payload }),
          process: { argv: ["node", "/tmp/test-heartbeat"], env: {}, exit: (code: number) => { exitCode = code; } }, Date });
      } catch { exitCode = 1; }
      assert.equal(exitCode, 1, payload);
    }
  }
  assert.match(read("backend/src/lib/research-index-worker.ts"), /RESEARCH_INDEX_HEARTBEAT_FILE \?\? "\/tmp\/research-index-heartbeat.json"/);
});

test("release includes index worker in startup, quiescence, fail-closed shutdown and compatible rollback", () => {
  assert.match(deploy, /writer_quiesce_services\+=\(index-worker\)/);
  assert.match(deploy, /application_internal_services=\(image-sanitizer backend[^\n]*index-worker/);
  assert.match(deploy, /compose up --no-start --no-build --no-deps --force-recreate "\$\{application_internal_services\[@\]\}"/);
  assert.match(deploy, /compose start "\$\{application_internal_services\[@\]\}"/);
  const shutdown = shellFunction(deploy, "stop_application_services_fail_closed");
  assert.match(shutdown, /application_services=\([^\n]*index-worker/);
  assert.match(shutdown, /for service in "\$\{application_services\[@\]\}"; do/);
  assert.match(shutdown, /if ! compose stop "\$service"[^\n]*then failed=1/);
  assert.match(shutdown, /if ! publication_service_is_stopped "\$service"; then failed=1/);
  const rollback = shellFunction(deploy, "restore_rollback_images");
  assert.match(rollback, /docker run --rm --network none --entrypoint sh "\$ROLLBACK_BACKEND" \\\n\s+-c 'test -f \/app\/backend\/dist\/index-worker.js'[^\n]*\n\s+rollback_services\+=\(index-worker\)/);
  assert.match(rollback, /if ! compose stop index-worker[^\n]*rollback_startup_failed; return 1/);
  const services = verify.match(/for service in ([^;]+); do/)![1]!.split(" ");
  assert.equal(services.length, 14);
  assert.equal(services.filter((value) => value === "index-worker").length, 1);
  assert.match(verify, /"\$index_worker_image_id" = "\$backend_actual_image_id"/);
  assert.match(verify, /"\$service" = "index-worker".*"\$health" != "healthy"/);
  assert.match(verify, /test -s \/tmp\/research-index-heartbeat.json && test -s \/app\/backend\/dist\/index-worker.js/);
});

test("local launchers use a separate validated PID and refuse migration or database stop until graceful shutdown", () => {
  const shutdown = shellFunction(start, "stop_research_index_worker");
  assert.equal(shutdown, shellFunction(stop, "stop_research_index_worker"));
  assert.equal(shellFunction(start, "research_index_worker_ready"), shellFunction(status, "research_index_worker_ready"));
  assert.match(shutdown, /''\|\*\[!0-9\]\*\|0\|1\)/);
  assert.match(shutdown, /ps -p "\$worker_pid" -o command=/);
  assert.match(shutdown, /\*"\$BACKEND_DIR\/src\/lib\/research-index-worker.ts"\*\|\*"\$BACKEND_DIR\/dist\/index-worker.js"\*/);
  assert.match(shutdown, /kill -TERM "\$worker_pid"/);
  assert.doesNotMatch(shutdown, /kill -9|kill -KILL|pkill|killall/);
  assert.match(shutdown, /if kill -0 "\$worker_pid" 2>\/dev\/null; then\n\s+echo [^\n]*\n\s+return 1/);
  assert.ok(start.indexOf("\nstop_research_index_worker || exit 1") < start.indexOf("\nnpm run db:migrate"));
  assert.ok(start.indexOf("\nnpm run db:seed") < start.indexOf("\nstart_research_index_worker\n"));
  assert.ok(stop.indexOf("\nstop_research_index_worker || exit 1") < stop.indexOf("\ndocker compose"));
  const launch = shellFunction(start, "start_research_index_worker");
  assert.match(launch, /exec nohup env RESEARCH_INDEX_HEARTBEAT_FILE=/);
  assert.match(launch, /node --import tsx "\$BACKEND_DIR\/src\/lib\/research-index-worker.ts"/);
  assert.match(launch, /echo \$! >"\$RUNTIME_DIR\/research-index-worker.pid"/);
  assert.doesNotMatch(launch, /npm run|dist\/|API_KEY|EMBED_MODEL/);
  assert.match(start, /\[ "\$GRAPH_UPDATE_READY" -eq 1 \] && \[ "\$RESEARCH_INDEX_READY" -eq 1 \]; then/);
  assert.match(read("backend/src/lib/research-index-worker.ts"), /from "\.\.\/db\/client.js"/);
  assert.match(read("backend/src/db/client.ts"), /import \{ env \} from "\.\.\/env.js"/);
  assert.match(read("backend/src/env.ts"), /if \(process.env\[key\] === undefined\) process.env\[key\] = value/);
});

test("edited launchers and deployment scripts pass syntax checks without executing them", () => {
  for (const [shell, files] of [["zsh", ["launchers/启动完整开发环境.command", "launchers/停止完整开发环境.command", "launchers/查看完整环境状态.command"]],
    ["bash", ["deploy/一键部署.sh", "deploy/verify-release.sh"]]] as const) {
    for (const file of files) {
      const result = spawnSync(shell, ["-n", fileURLToPath(new URL(`../../${file}`, import.meta.url))], {
        encoding: "utf8", timeout: 10_000
      });
      assert.equal(result.status, 0, `${file}: ${result.error?.message ?? result.stderr}`);
    }
  }
});
