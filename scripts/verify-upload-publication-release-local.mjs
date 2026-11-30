#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFile, cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const helper = join(root, "deploy/lib/publication-safety.sh");
const probe = join(root, "backend/scripts/probe-publication-protocol.mjs");
const args = process.argv.slice(2);
const help = `Offline local publication release verification.
Usage: node scripts/verify-upload-publication-release-local.mjs --run [--output PATH] [--dist DIR]

Requires cached node:24-alpine and mysql:8.0 and already-built V1 artifacts.
Creates only uniquely labelled disposable containers/images on a local Unix Docker socket.
All containers use network=none, no published ports, no daily/test databases or application APIs.
Exercises the trusted release helper, not the production deployment entrypoint or a full release.
No pull, package installation, build, production environment loading or git operation is performed.
`;
if (args.includes("--help") || args.length === 0) { console.log(help); process.exit(0); }
assert.equal(args[0], "--run", "Explicit --run is required to create isolated fixture containers");
const options = new Map();
for (let index = 1; index < args.length; index += 2) {
  assert.ok(["--output", "--dist"].includes(args[index]) && args[index + 1], "Unknown or incomplete argument");
  assert.ok(!options.has(args[index]), "Duplicate argument");
  options.set(args[index], args[index + 1]);
}
const artifacts = resolve(root, options.get("--dist") ?? "backend/dist");
const output = resolve(root, options.get("--output") ?? "qa/evidence/upload-publication-release-20260917/local-containers.json");
const nonce = randomUUID().replaceAll("-", "").slice(0, 16);
const label = "subject-agent.publication-release-local";
const prefix = `q44-publication-${nonce}`;
const password = randomBytes(24).toString("hex");
const environment = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
  ...(process.env.DOCKER_CONFIG ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG } : {}) };
const idleProgram = 'process.on("SIGTERM",()=>process.exit(0)); setInterval(()=>{},1000);';
const idleEntrypoint = `#!/bin/sh\n# Test fixture only: ignore the application command and run an idle process.\nexec node -e '${idleProgram}'\n`;
const launchMetadata = {
  backend: { entrypoint: ["docker-entrypoint.sh"], command: ["node", "backend/dist/boot.js"], workingDir: "/app" },
  "ingestion-worker": { entrypoint: ["docker-entrypoint.sh"], command: ["node", "backend/dist/ingest-worker.js"], workingDir: "/app" }
};
const report = { format: "publication-release-local.v1", startedAt: new Date().toISOString(),
  scope: "trusted publication helper with isolated real Docker/MySQL; not a full deployment",
  fixtureExecution: { entrypoint: "/usr/local/bin/docker-entrypoint.sh", entrypointReplacedWithIdleOnlyShell: true,
    configuredApplicationCommandIgnored: true, applicationEntrypointsExecuted: false, expectedLaunchMetadata: launchMetadata },
  isolation: { network: "none", publishedPorts: 0, applicationApiCalls: 0, externalRequests: 0, pulls: 0, builds: 0,
    dailyServicesAccessed: false, shared3307Accessed: false }, images: {}, sources: {}, checks: [], cleanup: {} };
const containers = new Set();
const images = new Set();
const composeProjects = new Set();
let runtime;
let trustedRoot;
let artifactSnapshot;
let endpoint;
let dockerBaseline;
let ownedMysql;
let services = {};
let activeWriter;
let activeProbe;
let realComposeArgs;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

function start(binary, commandArgs, { input, timeout = 30_000, interactive = false } = {}) {
  const child = spawn(binary, commandArgs, { cwd: root, env: environment, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let bytes = 0;
  let timedOut = false;
  const stderrHash = createHash("sha256");
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeout);
  child.stdout.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > 1_000_000) child.kill("SIGKILL");
    else stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => stderrHash.update(chunk));
  child.stdin.on("error", () => undefined);
  const done = new Promise((resolveDone, reject) => {
    child.once("error", () => { clearTimeout(timer); reject(new Error(`Unable to launch ${binary}; command details withheld`)); });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolveDone({ code: code ?? 128, stdout: stdout.trim(), stderrSha256: stderrHash.digest("hex"), timedOut, outputBoundExceeded: bytes > 1_000_000 });
    });
  });
  if (!interactive) child.stdin.end(input);
  return { child, done, stdout: () => stdout };
}
async function command(binary, commandArgs, options = {}) {
  const result = await start(binary, commandArgs, options).done;
  assert.ok(!result.timedOut && !result.outputBoundExceeded, `${binary} exceeded its bounded execution limits`);
  if (!options.acceptFailure) assert.equal(result.code, 0, `${binary} failed; stderr SHA256=${result.stderrSha256}`);
  return result;
}
const docker = (commandArgs, options) => command("docker", ["--host", endpoint, ...commandArgs], options);
const dockerStart = (commandArgs, options) => start("docker", ["--host", endpoint, ...commandArgs], options);

async function check(name, operation) {
  const started = Date.now();
  try {
    const evidence = await operation();
    report.checks.push({ name, passed: true, durationMs: Date.now() - started, ...evidence });
    console.log(`PASS ${name}`);
  } catch (error) {
    report.checks.push({ name, passed: false, durationMs: Date.now() - started });
    throw new Error(`${name}: ${error instanceof Error ? error.message : "failed"}`);
  }
}

async function inspect(id) {
  const result = await docker(["inspect", "--format",
    '{{json .Id}} {{json .Image}} {{json .State.Status}} {{json .HostConfig.NetworkMode}} {{json .HostConfig.PortBindings}}', id]);
  const [containerId, imageId, status, network, ports] = result.stdout.split(" ").map((item) => JSON.parse(item));
  return { id: containerId, imageId, status, network, ports };
}

async function adapter() {
  if (realComposeArgs) return `set -euo pipefail
cd ${quote(trustedRoot)}
source deploy/lib/publication-safety.sh
docker() { command docker --host ${quote(endpoint)} "$@"; }
compose() { docker ${realComposeArgs.map(quote).join(" ")} "$@"; }
`;
  return `set -euo pipefail
cd ${quote(trustedRoot)}
source deploy/lib/publication-safety.sh
docker() { command docker --host ${quote(endpoint)} "$@"; }
fixture_id() {
  case "$1" in
    mysql) printf '%s' ${quote(ownedMysql ?? "")} ;;
    frontend) printf '%s' ${quote(services.frontend ?? "")} ;;
    backend) printf '%s' ${quote(services.backend ?? "")} ;;
    ingestion-worker) printf '%s' ${quote(services["ingestion-worker"] ?? "")} ;;
    *) return 97 ;;
  esac
}
compose() {
  local action="$1" id all=0 service
  shift
  case "$action" in
    exec)
      [ "$1" = -T ] && [ "$2" = mysql ] || return 97
      shift 2
      docker exec -i ${quote(ownedMysql ?? "")} "$@"
      ;;
    stop)
      [ "$#" -eq 1 ] || return 97
      service="$1"; id="$(fixture_id "$service")"
      printf 'stop %s\\n' "$service" >> ${quote(join(runtime, "compose-events"))}
      docker stop --time 3 "$id"
      ;;
    ps)
      if [ "$1" = -a ]; then all=1; shift; fi
      [ "$1" = -q ] && [ "$#" -eq 2 ] || return 97
      service="$2"; id="$(fixture_id "$service")"
      printf 'ps %s\\n' "$service" >> ${quote(join(runtime, "compose-events"))}
      if [ "$all" = 1 ] || [ "$(docker inspect -f '{{.State.Status}}' "$id")" = running ]; then printf '%s' "$id"; fi
      ;;
    *) return 97 ;;
  esac
}
`;
}
async function call(name, values = [], options = {}) {
  assert.ok(["publication_protocol_for_image", "publication_protocol_for_container", "publication_service_is_stopped",
    "quiesce_publication_writers", "publication_database_state_strict", "publication_rollback_is_compatible",
    "verify_publication_runtime_pair", "publication_staged_pair_is_bound"].includes(name));
  return command("bash", ["--noprofile", "--norc", "-c", `${await adapter()}\n${name} "$@"`, "local-publication-check", ...values], options);
}
async function sql(query, options = {}) {
  return docker(["exec", "-i", ownedMysql, "sh", "-c",
    'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --protocol=socket -uroot -NB --unbuffered subject_agent'], { input: query, ...options });
}

async function ownContainer(image, role, extra = [], commandArgs = [], { startNow = true, launchRole } = {}) {
  const name = `${prefix}-${role}`;
  containers.add(name);
  const launch = launchMetadata[launchRole];
  const result = await docker(["create", "--pull", "never", "--name", name, "--label", `${label}=${nonce}`,
    "--network", "none", "--pids-limit", "96", "--memory", "192m", "--cpus", "1", "--user", "1000:1000",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
    "--entrypoint", launch?.entrypoint[0] ?? "node", "--workdir", launch?.workingDir ?? "/app",
    ...extra, image, ...(commandArgs.length ? commandArgs : launch?.command ?? [])]);
  if (startNow) await docker(["start", result.stdout]);
  const state = await inspect(result.stdout);
  assert.equal(state.network, "none");
  assert.ok(state.ports === null || Object.keys(state.ports).length === 0);
  return state.id;
}

async function artifactImage(nodeImage, directory, role) {
  const name = `${prefix}-image-${role}`;
  containers.add(name);
  await docker(["create", "--pull", "never", "--network", "none", "--name", name, "--label", `${label}=${nonce}`,
    "--entrypoint", "node", nodeImage]);
  const app = join(runtime, role, "app");
  await mkdir(join(app, "backend"), { recursive: true });
  await cp(directory, join(app, "backend/dist"), { recursive: true });
  await docker(["cp", app, `${name}:/app`]);
  const entrypoint = join(runtime, role, "docker-entrypoint.sh");
  await writeFile(entrypoint, idleEntrypoint, { mode: 0o755 });
  await docker(["cp", entrypoint, `${name}:/usr/local/bin/docker-entrypoint.sh`]);
  // Local fixture snapshot only: no Dockerfile/build/registry operation and no Git commit.
  const image = (await docker(["commit", "--change", `LABEL ${label}=${nonce}`,
    "--change", 'ENTRYPOINT ["docker-entrypoint.sh"]', "--change", 'CMD ["node","backend/dist/boot.js"]',
    "--change", "WORKDIR /app", name])).stdout;
  assert.match(image, /^sha256:[0-9a-f]{64}$/);
  images.add(image);
  return image;
}

async function cleanup() {
  if (activeWriter) { activeWriter.child.stdin.end("ROLLBACK;\n"); await activeWriter.done; }
  if (activeProbe) await activeProbe.done;
  const failures = [];
  const ownedVolumes = new Set();
  for (const name of [...containers].reverse()) {
    const exists = await docker(["inspect", "--format", `{{index .Config.Labels ${JSON.stringify(label)}}}`, name], { acceptFailure: true });
    if (exists.code !== 0) continue;
    if (exists.stdout !== nonce) { failures.push("container ownership mismatch"); continue; }
    const mounts = await docker(["inspect", "--format", '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}', name]);
    for (const volume of mounts.stdout.split("\n").filter(Boolean)) ownedVolumes.add(volume);
    const result = await docker(["rm", "--force", "--volumes", name], { acceptFailure: true });
    if (result.code !== 0) failures.push("container removal failed");
  }
  for (const id of [...images].reverse()) {
    const result = await docker(["image", "rm", id], { acceptFailure: true });
    if (result.code !== 0) failures.push("fixture image removal failed");
  }
  const remaining = (await docker(["ps", "-a", "--filter", `label=${label}=${nonce}`, "--format", "{{.ID}}"])).stdout;
  const remainingImages = (await docker(["image", "ls", "--filter", `label=${label}=${nonce}`, "--format", "{{.ID}}"])).stdout;
  let remainingVolumes = 0;
  for (const volume of ownedVolumes) {
    if ((await docker(["volume", "inspect", "--format", "{{.Name}}", volume], { acceptFailure: true })).code === 0) remainingVolumes++;
  }
  let remainingComposeNetworks = 0;
  for (const project of composeProjects) {
    const networks = (await docker(["network", "ls", "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{.ID}}"])).stdout;
    remainingComposeNetworks += networks ? networks.split("\n").length : 0;
  }
  const after = (await docker(["ps", "-a", "--format", "{{.ID}} {{.Names}} {{.Status}}"])).stdout.split("\n").sort();
  const preexistingUnchanged = !dockerBaseline || JSON.stringify(after.map((row) => row.split(" ").slice(0, 2)))
    === JSON.stringify(dockerBaseline.map((row) => row.split(" ").slice(0, 2)));
  report.cleanup = { remainingContainers: remaining ? remaining.split("\n").length : 0,
    remainingImages: remainingImages ? remainingImages.split("\n").length : 0,
    identifiedOwnedVolumes: ownedVolumes.size, remainingVolumes, remainingComposeNetworks, preexistingContainerIdentitiesUnchanged: preexistingUnchanged,
    failures, passed: !remaining && !remainingImages && remainingVolumes === 0 && remainingComposeNetworks === 0 && failures.length === 0 && preexistingUnchanged };
  if (runtime && report.cleanup.passed) await rm(runtime, { recursive: true, force: true });
  assert.ok(report.cleanup.passed, "Fixture cleanup or pre-existing container inventory check failed");
}

async function main() {
  const helperBytes = await readFile(helper);
  const probeBytes = await readFile(probe);
  const context = (await command("docker", ["context", "show"])).stdout;
  endpoint = (await command("docker", ["context", "inspect", context, "--format", "{{.Endpoints.docker.Host}}"])).stdout;
  assert.match(endpoint, /^unix:\/\//, "Only a local Unix Docker socket is permitted");
  assert.ok((await lstat(endpoint.slice(7))).isSocket(), "Docker endpoint must be a local socket");
  runtime = await mkdtemp(join(tmpdir(), "q44-publication-release-"));
  trustedRoot = join(runtime, "trusted-source");
  await mkdir(join(trustedRoot, "deploy/lib"), { recursive: true });
  await mkdir(join(trustedRoot, "backend/scripts"), { recursive: true });
  await writeFile(join(trustedRoot, "deploy/lib/publication-safety.sh"), helperBytes);
  await writeFile(join(trustedRoot, "backend/scripts/probe-publication-protocol.mjs"), probeBytes);
  dockerBaseline = (await docker(["ps", "-a", "--format", "{{.ID}} {{.Names}} {{.Status}}"])).stdout.split("\n").sort();
  for (const [name, tag] of [["node", "node:24-alpine"], ["mysql", "mysql:8.0"]]) {
    const result = await docker(["image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}", tag]);
    const [id, platform] = result.stdout.split(" ");
    assert.match(id, /^sha256:[0-9a-f]{64}$/);
    report.images[name] = { id, platform, cachedTag: tag };
  }
  report.sources["deploy/lib/publication-safety.sh"] = sha256(helperBytes);
  report.sources["backend/scripts/probe-publication-protocol.mjs"] = sha256(probeBytes);
  artifactSnapshot = join(runtime, "built-artifacts");
  await mkdir(artifactSnapshot);
  for (const name of ["boot.js", "ingest-worker.js", "publication-protocol.json"]) {
    assert.ok((await lstat(join(artifacts, name))).isFile(), "Source artifacts must be ordinary files");
    const bytes = await readFile(join(artifacts, name));
    report.sources[`artifacts/${name}`] = sha256(bytes);
    await writeFile(join(artifactSnapshot, name), bytes, { mode: 0o644 });
  }
  const trusted = await command(process.execPath, ["--input-type=module", "-", artifactSnapshot], { input: probeBytes });
  assert.equal(trusted.stdout, "V1", "Build the finalized publication artifacts before starting the harness");
  await runCases();
}

async function runCases() {
  const good = await artifactImage(report.images.node.id, artifactSnapshot, "v1");
  const legacyDist = join(runtime, "legacy-dist");
  const tamperedDist = join(runtime, "tampered-dist");
  await cp(artifactSnapshot, legacyDist, { recursive: true });
  await rm(join(legacyDist, "publication-protocol.json"));
  await cp(artifactSnapshot, tamperedDist, { recursive: true });
  await appendFile(join(tamperedDist, "ingest-worker.js"), "\n// isolated artifact drift fixture\n");
  const legacy = await artifactImage(report.images.node.id, legacyDist, "legacy");
  const tampered = await artifactImage(report.images.node.id, tamperedDist, "tampered");
  report.images.fixtures = { v1: good, legacy, tampered };

  await check("immutable image probes accept V1 and readable legacy artifacts", async () => {
    assert.equal((await call("publication_protocol_for_image", [good])).stdout, "V1");
    assert.equal((await call("publication_protocol_for_image", [legacy])).stdout, "LEGACY");
    return { v1: true, legacy: true, trustedProbeSourceHash: report.sources["backend/scripts/probe-publication-protocol.mjs"] };
  });
  await check("image probe rejects changed bundles and missing entrypoints", async () => {
    assert.notEqual((await call("publication_protocol_for_image", [tampered], { acceptFailure: true })).code, 0);
    assert.notEqual((await call("publication_protocol_for_image", [report.images.node.id], { acceptFailure: true })).code, 0);
    return { bundleHashMismatchRejected: true, bareRuntimeRejected: true };
  });

  await check("real Compose stages and force-recreates idle artifact services before explicit start", async () => {
    const project = `${prefix}-compose`;
    composeProjects.add(project);
    const composeFile = join(runtime, "compose.json");
    const emptyEnvironment = join(runtime, "compose.env");
    const roles = ["frontend", "backend", "ingestion-worker"];
    const definition = { services: Object.fromEntries(roles.map((role) => {
      const name = `${project}-${role}`;
      containers.add(name);
      const launch = launchMetadata[role];
      return [role, { image: good, container_name: name, labels: { [label]: nonce }, pull_policy: "never",
        network_mode: "none", read_only: true, user: "1000:1000", cap_drop: ["ALL"], security_opt: ["no-new-privileges"],
        pids_limit: 96, mem_limit: "192m", cpus: 1, stop_grace_period: "1s", working_dir: "/app",
        entrypoint: launch?.entrypoint ?? ["node"], command: launch?.command ?? ["-e", idleProgram] }];
    })) };
    await writeFile(composeFile, JSON.stringify(definition));
    await writeFile(emptyEnvironment, "");
    realComposeArgs = ["compose", "--project-name", project, "--project-directory", runtime,
      "--env-file", emptyEnvironment, "--file", composeFile];
    const compose = (values) => docker([...realComposeArgs, ...values]);
    const stageArgs = ["up", "--no-start", "--no-build", "--no-deps", "--force-recreate", ...roles];
    const passes = [];
    let previousIds;
    try {
      await compose(["config", "--quiet"]);
      for (const round of ["initial", "force-recreate"]) {
        await compose(stageArgs);
        const ids = {};
        for (const role of roles) {
          ids[role] = (await compose(["ps", "-a", "-q", role])).stdout;
          const state = await inspect(ids[role]);
          assert.equal(state.status, "created");
          assert.equal(state.imageId, good);
          assert.equal(state.network, "none");
          assert.ok(state.ports === null || Object.keys(state.ports).length === 0);
          if (previousIds) assert.notEqual(ids[role], previousIds[role], "--force-recreate must replace the stopped container");
        }
        assert.equal((await call("publication_staged_pair_is_bound", [good])).code, 0);
        await compose(["start", "backend", "ingestion-worker"]);
        assert.equal((await inspect(ids.frontend)).status, "created", "Frontend must remain unstarted during internal runtime acceptance");
        assert.equal((await call("verify_publication_runtime_pair", [good])).code, 0);
        await compose(["start", "frontend"]);
        for (const role of roles) assert.equal((await inspect(ids[role])).status, "running");
        assert.equal((await call("quiesce_publication_writers")).code, 0);
        for (const role of roles) assert.equal((await inspect(ids[role])).status, "exited");
        passes.push({ round, staged: "created", stagedGatePassed: true, frontendHeldUntilRuntimeGate: true,
          runtimeGatePassed: true, started: "running", quiesced: "exited", replacedPreviousContainers: Boolean(previousIds) });
        previousIds = ids;
      }
      return { runningProcess: "idle-only entrypoint fixture ignores configured API/npm commands", composeVersion: (await docker(["compose", "version", "--short"])).stdout,
        stagingCommand: stageArgs, pullPolicy: "never", networkMode: "none", passes };
    } finally { realComposeArgs = undefined; }
  });

  const idle = ["-e", idleProgram];
  for (const role of ["frontend", "backend", "ingestion-worker"]) services[role] = await ownContainer(good, role, [],
    role === "frontend" ? idle : [], { startNow: false, launchRole: role });
  await check("pre-start gate accepts matching artifact containers while neither writer has started", async () => {
    const tuples = {};
    for (const role of ["backend", "ingestion-worker"]) {
      assert.equal((await inspect(services[role])).status, "created");
      tuples[role] = (await docker(["inspect", "--format", '{{json .Config.Entrypoint}}|{{json .Config.Cmd}}|{{.Config.WorkingDir}}', services[role]])).stdout;
      const launch = launchMetadata[role];
      assert.equal(tuples[role], `${JSON.stringify(launch.entrypoint)}|${JSON.stringify(launch.command)}|${launch.workingDir}`);
    }
    assert.equal((await call("publication_staged_pair_is_bound", [good])).code, 0);
    return { backendState: "created", ingestionState: "created", started: false, launchTuples: tuples };
  });
  await check("pre-start gate rejects wrong images and app code or package mounts without starting writers", async () => {
    const original = services["ingestion-worker"];
    const rejected = [];
    const packageFile = join(runtime, "fixture-package.json");
    await writeFile(packageFile, JSON.stringify({ scripts: { "ingestion:worker": "node stale-worker.js" } }));
    const candidates = [
      { role: "staged-wrong-image", image: legacy, extra: [] },
      { role: "staged-parent-mount", image: good, extra: ["--mount", `type=bind,src=${tamperedDist},dst=/app,readonly`] },
      { role: "staged-exact-mount", image: good, extra: ["--mount", `type=bind,src=${tamperedDist},dst=/app/backend/dist,readonly`] },
      { role: "staged-child-mount", image: good, extra: ["--mount", `type=bind,src=${join(tamperedDist, "ingest-worker.js")},dst=/app/backend/dist/ingest-worker.js,readonly`] },
      { role: "staged-package-mount", image: good, extra: ["--mount", `type=bind,src=${packageFile},dst=/app/backend/package.json,readonly`] },
      { role: "staged-modules-mount", image: good, extra: ["--mount", `type=bind,src=${tamperedDist},dst=/app/node_modules,readonly`] },
      { role: "staged-app-sibling-mount", image: good, extra: ["--mount", `type=bind,src=${tamperedDist},dst=/app/backend/dist-unrelated,readonly`] }
    ];
    try {
      for (const candidate of candidates) {
        services["ingestion-worker"] = await ownContainer(candidate.image, candidate.role, candidate.extra, [], { startNow: false, launchRole: "ingestion-worker" });
        assert.notEqual((await call("publication_staged_pair_is_bound", [good], { acceptFailure: true })).code, 0, candidate.role);
        assert.equal((await inspect(services.backend)).status, "created");
        assert.equal((await inspect(services["ingestion-worker"])).status, "created");
        rejected.push(candidate.role);
      }
      services["ingestion-worker"] = await ownContainer(good, "staged-runtime-data-mount", ["--mount",
        `type=bind,src=${tamperedDist},dst=/data/research-objects,readonly`], [], { startNow: false, launchRole: "ingestion-worker" });
      assert.equal((await call("publication_staged_pair_is_bound", [good])).code, 0, "The production research-object mount is explicitly allowed");
    } finally { services["ingestion-worker"] = original; }
    return { rejected, allRejectedContainersStayedCreated: true, allowedMount: "/data/research-objects" };
  });
  await check("pre-start gate rejects launcher, interpreter and unknown mounts before start", async () => {
    const original = services["ingestion-worker"];
    const rejected = [];
    try {
      for (const candidate of [
        { role: "staged-launcher-mount", source: join(runtime, "v1/docker-entrypoint.sh"), destination: "/usr/local/bin/docker-entrypoint.sh" },
        { role: "staged-interpreter-mount", source: join(tamperedDist, "ingest-worker.js"), destination: "/usr/local/bin/node" },
        { role: "staged-unknown-mount", source: tamperedDist, destination: "/fixture-data" }
      ]) {
        services["ingestion-worker"] = await ownContainer(good, candidate.role, ["--mount",
          `type=bind,src=${candidate.source},dst=${candidate.destination},readonly`], [], { startNow: false, launchRole: "ingestion-worker" });
        assert.notEqual((await call("publication_staged_pair_is_bound", [good], { acceptFailure: true })).code, 0, candidate.destination);
        assert.equal((await inspect(services.backend)).status, "created");
        assert.equal((await inspect(services["ingestion-worker"])).status, "created");
        rejected.push(candidate.destination);
      }
    } finally { services["ingestion-worker"] = original; }
    return { rejectedMounts: rejected, allRejectedContainersStayedCreated: true };
  });
  await check("pre-start gate rejects command, entrypoint and working-directory mismatch before start", async () => {
    const original = services["ingestion-worker"];
    const rejected = [];
    try {
      for (const candidate of [
        { role: "staged-wrong-command", extra: [], command: ["node", "backend/dist/ingest-worker.js"] },
        { role: "staged-wrong-entrypoint", extra: ["--entrypoint", "node"], command: [] },
        { role: "staged-wrong-workdir", extra: ["--workdir", "/"], command: [] }
      ]) {
        services["ingestion-worker"] = await ownContainer(good, candidate.role, candidate.extra, candidate.command, { startNow: false, launchRole: "ingestion-worker" });
        assert.notEqual((await call("publication_staged_pair_is_bound", [good], { acceptFailure: true })).code, 0, candidate.role);
        assert.equal((await inspect(services["ingestion-worker"])).status, "created");
        rejected.push(candidate.role);
      }
    } finally { services["ingestion-worker"] = original; }
    return { rejected, allRejectedContainersStayedCreated: true };
  });
  await check("pre-start gate permits exited writers but rejects writers already running", async () => {
    await docker(["start", services.backend]);
    await docker(["stop", "--time", "3", services.backend]);
    assert.equal((await inspect(services.backend)).status, "exited");
    assert.equal((await call("publication_staged_pair_is_bound", [good])).code, 0);
    for (const role of ["frontend", "backend", "ingestion-worker"]) await docker(["start", services[role]]);
    assert.notEqual((await call("publication_staged_pair_is_bound", [good], { acceptFailure: true })).code, 0);
    return { exitedAccepted: true, runningRejected: true, runningProcess: "idle Node" };
  });
  await check("real containers carrying API and worker artifacts bind the same image and V1 bytes", async () => {
    assert.equal((await call("verify_publication_runtime_pair", [good])).code, 0);
    return { runningProcess: "idle Node; application entrypoints are not executed", backendImage: (await inspect(services.backend)).imageId,
      ingestionImage: (await inspect(services["ingestion-worker"])).imageId };
  });
  await check("explicit legacy runtime acceptance requires both legacy containers", async () => {
    const original = { ...services };
    try {
      services.backend = await ownContainer(legacy, "legacy-backend", [], idle);
      services["ingestion-worker"] = await ownContainer(legacy, "legacy-worker", [], idle);
      assert.equal((await call("verify_publication_runtime_pair", [legacy, "LEGACY"])).code, 0);
      assert.notEqual((await call("verify_publication_runtime_pair", [legacy], { acceptFailure: true })).code, 0);
    } finally { services = original; }
    return { explicitLegacyAccepted: true, defaultV1Rejected: true, runningProcess: "idle Node" };
  });
  await check("runtime acceptance rejects image mismatch and same-image mounted byte drift", async () => {
    const original = services["ingestion-worker"];
    try {
      services["ingestion-worker"] = await ownContainer(legacy, "wrong-image", [], idle);
      assert.notEqual((await call("verify_publication_runtime_pair", [good], { acceptFailure: true })).code, 0);
      services["ingestion-worker"] = await ownContainer(good, "mounted-drift", ["--mount",
        `type=bind,src=${tamperedDist},dst=/app/backend/dist,readonly`], idle);
      assert.equal((await inspect(services["ingestion-worker"])).imageId, good);
      assert.notEqual((await call("verify_publication_runtime_pair", [good], { acceptFailure: true })).code, 0);
    } finally { services["ingestion-worker"] = original; }
    return { differentImageRejected: true, unchangedImageWithChangedRuntimeBytesRejected: true };
  });
  await check("quiesce stops and verifies frontend then API then ingestion in real containers", async () => {
    await writeFile(join(runtime, "compose-events"), "");
    assert.equal((await call("quiesce_publication_writers")).code, 0);
    const events = (await readFile(join(runtime, "compose-events"), "utf8")).trim().split("\n");
    assert.deepEqual(events, ["stop frontend", "ps frontend", "stop backend", "ps backend", "stop ingestion-worker", "ps ingestion-worker"]);
    const statuses = {};
    for (const role of ["frontend", "backend", "ingestion-worker"]) {
      statuses[role] = (await inspect(services[role])).status;
      assert.equal(statuses[role], "exited");
    }
    return { events, statuses };
  });
  await check("paused writer is not mistaken for stopped", async () => {
    await docker(["start", services.backend]);
    await docker(["pause", services.backend]);
    try { assert.notEqual((await call("publication_service_is_stopped", ["backend"], { acceptFailure: true })).code, 0); }
    finally { await docker(["unpause", services.backend]); await docker(["stop", "--time", "3", services.backend]); }
    return { pausedRejected: true };
  });

  const mysqlName = `${prefix}-mysql`;
  containers.add(mysqlName);
  ownedMysql = (await docker(["run", "--detach", "--pull", "never", "--name", mysqlName, "--label", `${label}=${nonce}`,
    "--network", "none", "--memory", "768m", "--cpus", "1", "--pids-limit", "192",
    "--tmpfs", "/var/lib/mysql:rw,noexec,nosuid,size=512m", "--tmpfs", "/var/run/mysqld:rw,nosuid,size=16m",
    "--env", `MYSQL_ROOT_PASSWORD=${password}`, "--env", "MYSQL_DATABASE=subject_agent",
    report.images.mysql.id, "--skip-networking", "--innodb-buffer-pool-size=64M", "--performance-schema=ON"])).stdout;
  const mysqlState = await inspect(ownedMysql);
  assert.equal(mysqlState.network, "none");
  assert.ok(mysqlState.ports === null || Object.keys(mysqlState.ports).length === 0);
  const mounts = JSON.parse((await docker(["inspect", "--format", "{{json .Mounts}}", ownedMysql])).stdout);
  assert.equal(mounts.filter((mount) => mount.Type === "volume").length, 0, "MySQL fixture must not create anonymous volumes");
  const readyBy = Date.now() + 75_000;
  while (true) {
    const ready = await docker(["exec", ownedMysql, "sh", "-c", 'test "$(cat /proc/1/comm)" = mysqld'], { acceptFailure: true });
    if (ready.code === 0 && (await sql("select 1;", { acceptFailure: true })).stdout === "1") break;
    assert.ok(Date.now() < readyBy, "Isolated MySQL initialization timed out");
    await delay(250);
  }

  const createTable = "create table research_ingestion_jobs (id bigint primary key auto_increment, input_hash varchar(64) not null, checkpoint json, status varchar(16) not null default 'queued') engine=InnoDB;";
  const inputHash = "a".repeat(64);
  const marker = (status, extra = {}) => ({ schemaVersion: 1, publication: {
    schemaVersion: 1, status, objectSha256: "b".repeat(64), inputHash, ...extra } });
  const insert = (checkpoint, status = "queued") => `insert into research_ingestion_jobs(input_hash,checkpoint,status) values ('${inputHash}',${checkpoint === null ? "NULL" : `cast(convert(0x${Buffer.from(JSON.stringify(checkpoint)).toString("hex")} using utf8mb4) as json)`},'${status}');`;

  await check("real MySQL distinguishes absent and empty valid ingestion table", async () => {
    assert.equal((await call("publication_database_state_strict")).stdout, "ABSENT");
    await sql(createTable);
    assert.equal((await call("publication_database_state_strict")).stdout, "0:0:0:0");
    return { absent: "ABSENT", empty: "0:0:0:0", mysqlNetwork: mysqlState.network, anonymousVolumes: 0 };
  });
  await check("real MySQL rejects views, wrong engines, wrong JSON and hash columns", async () => {
    const shapes = [
      ["view", "create view research_ingestion_jobs as select 1 as id;", "drop view research_ingestion_jobs;"],
      ["wrong-engine", createTable.replace("engine=InnoDB", "engine=MyISAM"), "drop table research_ingestion_jobs;"],
      ["text-checkpoint", createTable.replace("checkpoint json", "checkpoint text"), "drop table research_ingestion_jobs;"],
      ["nullable-hash", createTable.replace("input_hash varchar(64) not null", "input_hash varchar(64)"), "drop table research_ingestion_jobs;"],
      ["wrong-hash-size", createTable.replace("varchar(64)", "varchar(63)"), "drop table research_ingestion_jobs;"]
    ];
    await sql("drop table research_ingestion_jobs;");
    for (const [, create, drop] of shapes) {
      await sql(create);
      assert.notEqual((await call("publication_database_state_strict", [], { acceptFailure: true })).code, 0);
      await sql(drop);
    }
    await sql(createTable);
    return { rejectedShapes: shapes.map(([name]) => name) };
  });
  await check("locked SQL aggregate classifies real marker shapes and terminal V1 rows", async () => {
    const invalid = [[], "bad", { publication: null }, marker("pending", { schemaVersion: "1" }),
      marker("READY"), marker("ready", { objectSha256: "B".repeat(64) }), marker("pending", { inputHash: "c".repeat(64) }),
      marker("pending", { inputHash: null })];
    await sql([insert(null), insert({}), insert(marker("pending")), insert(marker("ready"), "completed"),
      insert(marker("ready"), "cancelled"), ...invalid.map((value) => insert(value))].join("\n"));
    assert.equal((await sql("select JSON_TYPE(checkpoint) from research_ingestion_jobs where id=2;")).stdout, "OBJECT", "Fixture JSON must be parsed UTF-8, not a MySQL binary JSON scalar");
    const state = (await call("publication_database_state_strict")).stdout;
    assert.equal(state, "2:1:2:8");
    for (const capability of ["V1", "LEGACY"]) assert.notEqual((await call("publication_rollback_is_compatible", [capability, state], { acceptFailure: true })).code, 0);
    await sql("delete from research_ingestion_jobs where id>5;");
    const clean = (await call("publication_database_state_strict")).stdout;
    assert.equal(clean, "2:1:2:0");
    assert.equal((await call("publication_rollback_is_compatible", ["V1", clean])).code, 0);
    assert.notEqual((await call("publication_rollback_is_compatible", ["LEGACY", clean], { acceptFailure: true })).code, 0);
    await sql("delete from research_ingestion_jobs where id=3;");
    const terminalOnly = (await call("publication_database_state_strict")).stdout;
    assert.equal(terminalOnly, "2:0:2:0");
    assert.notEqual((await call("publication_rollback_is_compatible", ["LEGACY", terminalOnly], { acceptFailure: true })).code, 0);
    await sql("delete from research_ingestion_jobs where id>2;");
    const legacyOnly = (await call("publication_database_state_strict")).stdout;
    assert.equal(legacyOnly, "2:0:0:0");
    assert.equal((await call("publication_rollback_is_compatible", ["LEGACY", legacyOnly])).code, 0);
    return { mixed: state, validV1: clean, terminalOnly, legacyOnly, invalidRowsBlockBoth: true,
      legacyRejectsPendingAndTerminalV1: true, v1AcceptsValidMarkers: true };
  });
  await check("lock read waits for an in-flight uncommitted publication before deciding rollback", async () => {
    await sql("truncate table research_ingestion_jobs;");
    activeWriter = dockerStart(["exec", "-i", ownedMysql, "sh", "-c",
      'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --protocol=socket -uroot -NB --unbuffered subject_agent'], { interactive: true, timeout: 30_000 });
    activeWriter.child.stdin.write(`start transaction;\n${insert(marker("pending"))}\nselect 'Q44_TRANSACTION_OPEN';\n`);
    const transactionBy = Date.now() + 5_000;
    while (!activeWriter.stdout().includes("Q44_TRANSACTION_OPEN")) {
      assert.ok(Date.now() < transactionBy, "Writer transaction did not open");
      await delay(50);
    }
    activeProbe = start("bash", ["--noprofile", "--norc", "-c", `${await adapter()}\npublication_database_state_strict`], { timeout: 25_000 });
    let probeSettled = false;
    void activeProbe.done.then(() => { probeSettled = true; });
    const lockBy = Date.now() + 6_000;
    let waiting = false;
    while (Date.now() < lockBy && !probeSettled) {
      waiting = Number((await sql("select count(*) from performance_schema.metadata_locks where OBJECT_SCHEMA='subject_agent' and OBJECT_NAME='research_ingestion_jobs' and LOCK_STATUS='PENDING';")).stdout) > 0;
      if (waiting) break;
      await delay(50);
    }
    assert.ok(waiting && !probeSettled, "The guard must wait in MySQL rather than read an incomplete transaction snapshot");
    activeWriter.child.stdin.end("commit;\n");
    assert.equal((await activeWriter.done).code, 0);
    activeWriter = undefined;
    const result = await activeProbe.done;
    activeProbe = undefined;
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "0:1:0:0");
    assert.notEqual((await call("publication_rollback_is_compatible", ["LEGACY", result.stdout], { acceptFailure: true })).code, 0);
    return { uncommittedWriteObserved: true, pendingMetadataLockObserved: true, returnedBeforeCommit: false,
      afterCommit: result.stdout, legacyRollbackBlocked: true };
  });
  await check("unavailable MySQL fails closed instead of claiming absent or legacy", async () => {
    await docker(["stop", "--time", "5", ownedMysql]);
    const failed = await call("publication_database_state_strict", [], { acceptFailure: true });
    assert.notEqual(failed.code, 0);
    assert.equal(failed.stdout, "");
    return { failedClosed: true };
  });
}

try { await main(); }
catch (error) { report.failure = error instanceof Error ? error.message : "verification failed"; process.exitCode = 1; }
finally {
  if (endpoint) {
    try { await cleanup(); }
    catch (error) { report.cleanupFailure = error instanceof Error ? error.message : "cleanup failed"; process.exitCode = 1; }
  }
  report.completedAt = new Date().toISOString();
  report.passed = !process.exitCode && report.checks.length > 0 && report.checks.every((item) => item.passed);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  console.log(`Evidence: ${output}`);
  if (report.failure) console.error(report.failure);
}
