import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import path from "node:path";
import { requiredImageServices } from "../../deploy/lib/resolve-compose-images.mjs";
import { buildReleaseManifest, verifyFrozenReleaseCompose } from "../../deploy/lib/release-identity.mjs";
import { verifyComposeSecurity } from "../../deploy/lib/verify-compose-security.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const read = (file: string) => readFile(path.join(root, file), "utf8");

test("D-04 pins a patched Node/npm build toolchain without deleting builder dependencies", async () => {
  const dockerfile = await read("deploy/backend.Dockerfile");
  assert.match(dockerfile, /ARG SUBJECT_AGENT_NODE_IMAGE=node@sha256:[a-f0-9]{64}/);
  assert.match(dockerfile, /ARG SUBJECT_AGENT_NPM_VERSION=12\.2\.0/);
  assert.equal((dockerfile.match(/npm install --global --ignore-scripts --no-audit --no-fund/g) ?? []).length, 2);
  assert.equal((dockerfile.match(/rm -rf \/usr\/local\/lib\/node_modules\/npm \/usr\/local\/bin\/npm \/usr\/local\/bin\/npx/g) ?? []).length, 2);
  assert.doesNotMatch(dockerfile, /rm\s+-rf\s+\/app\/(?:node_modules|backend\/node_modules)/);
  assert.match(dockerfile, /ARG SUBJECT_AGENT_APK_MIRROR=""/);
});

test("D-04 keeps production tools free of the development toolchain", async () => {
  const dockerfile = await read("deploy/backend.Dockerfile");
  const compose = await read("deploy/docker-compose.production.yml");
  assert.match(dockerfile, /build-tools-runtime\.mjs/);
  assert.match(dockerfile, /FROM runtime AS tools-runtime/);
  const migrate = compose.match(/\n  migrate:\n([\s\S]*?)\n  ops:/)?.[1] ?? "";
  const ops = compose.match(/\n  ops:\n([\s\S]*?)\n  frontend:/)?.[1] ?? "";
  assert.ok(migrate, "migrate service must remain explicitly declared");
  assert.ok(ops, "ops service must remain explicitly declared");
  assert.match(migrate, /target: tools-runtime/);
  assert.match(ops, /target: tools-runtime/);
  assert.match(migrate, /command: \["node", "backend\/dist\/tools\/migrate\.js"\]/);
  assert.doesNotMatch(migrate, /drizzle-kit|tsx|esbuild/);
  assert.doesNotMatch(ops, /drizzle-kit|tsx|esbuild/);
  assert.match(ops, /user: node/);
  assert.match(ops, /read_only: true/);
  assert.match(ops, /cap_drop: \["ALL"\]/);
  for (const entry of [
    "ingest-worker.js",
    "index-worker.js",
    "summary-worker.js",
    "revision-worker.js",
    "eval-worker.js",
    "graph-update-worker.js",
    "word-worker.js",
    "image-worker.js",
  ]) {
    assert.ok(compose.includes(`command: ["node", "backend/dist/${entry}"]`), entry);
  }
  assert.match(compose, /migrate:[\s\S]*?target: tools-runtime[\s\S]*?SUBJECT_AGENT_APK_MIRROR:/);
  assert.match(compose, /ops:[\s\S]*?target: tools-runtime[\s\S]*?SUBJECT_AGENT_APK_MIRROR:/);
  assert.match(compose, /frontend:[\s\S]*?SUBJECT_AGENT_APK_MIRROR:/);
});

test("D-04 keeps image sanitizer private, decoder-aware and independent from API startup", async () => {
  const compose = await read("deploy/docker-compose.production.yml");
  const service = await read("backend/src/lib/research-image-sanitizer-service.ts");
  const sanitizer = compose.match(/\n  image-sanitizer:\n([\s\S]*?)\n  backend:\n/)?.[1] ?? "";
  const backend = compose.match(/\n  backend:\n([\s\S]*?)\n  ingestion-worker:\n/)?.[1] ?? "";
  assert.ok(sanitizer, "image-sanitizer service must remain explicitly declared");
  assert.ok(backend, "backend service must remain explicitly declared");
  assert.doesNotMatch(sanitizer, /\n    ports:/, "8790 must remain Compose-private");
  assert.match(sanitizer,
    /test: \["CMD-SHELL", "command -v vips .*command -v vipsthumbnail .*127\.0\.0\.1:8790\/healthz/,
    "sanitizer health must verify both decoder binaries and the HTTP endpoint");
  assert.match(backend, /RESEARCH_IMAGE_SANITIZER_SERVICE_URL: http:\/\/image-sanitizer:8790/);
  assert.doesNotMatch(backend, /\n    ports:/, "backend must remain behind the frontend gateway");
  assert.doesNotMatch(backend, /\n      image-sanitizer:/,
    "sanitizer failure must not prevent the main API from starting; image calls fail closed at the client boundary");
  assert.match(service, /research image sanitizer service failed to start \(\$\{code\}\)/,
    "startup failures must expose only a safe classification for operators");
});

test("D-04 application tool dependencies are on fixed patched versions", async () => {
  const packageJson = JSON.parse(await read("backend/package.json"));
  const lock = JSON.parse(await read("package-lock.json"));
  assert.equal(packageJson.devDependencies.esbuild, "0.28.2");
  assert.equal(lock.packages.backend.devDependencies.esbuild, "0.28.2");
  assert.equal(lock.packages["backend/node_modules/esbuild"].version, "0.28.2");
  assert.equal(packageJson.devDependencies.tsx, "4.23.15");
  assert.equal(packageJson.devDependencies["drizzle-kit"], "0.31.11");
});

test("D-04 uses one refreshed, shell-free MySQL runtime for database and backup", async () => {
  const dockerfile = await read("deploy/mysql.Dockerfile");
  const compose = await read("deploy/docker-compose.production.yml");
  assert.match(dockerfile, /ARG SUBJECT_AGENT_MYSQL_IMAGE=mysql@sha256:[a-f0-9]{64}/);
  assert.match(dockerfile, /microdnf upgrade --refresh -y/);
  assert.match(dockerfile, /microdnf install -y util-linux/);
  assert.match(dockerfile, /microdnf remove -y mysql-shell/);
  assert.match(dockerfile, /\/usr\/sbin\/runuser/);
  assert.match(compose, /\n  mysql:\n    image: \$\{MYSQL_IMAGE:-subject-agent-mysql:8\.0\}/);
  assert.match(compose, /mysql:\n[\s\S]*?dockerfile: deploy\/mysql\.Dockerfile/);
  assert.match(compose, /\n  backup:\n    image: \$\{MYSQL_IMAGE:-subject-agent-mysql:8\.0\}/);
});

test("D-04 builds a pinned, runnable and scanner-visible SearXNG candidate", async () => {
  const dockerfile = await read("deploy/searxng.Dockerfile");
  const requirements = await read("deploy/searxng-requirements.txt");
  const compose = await read("deploy/docker-compose.production.yml");
  const deploy = await read("deploy/一键部署.sh");
  const environmentExample = await read("deploy/.env.production.example");
  assert.match(dockerfile, /ARG SUBJECT_AGENT_SEARXNG_IMAGE=searxng\/searxng@sha256:[a-f0-9]{64}/);
  assert.match(dockerfile, /ARG SUBJECT_AGENT_PYTHON_IMAGE=mirror\.gcr\.io\/library\/python@sha256:[a-f0-9]{64}/);
  assert.match(dockerfile, /apk add --no-cache ca-certificates/);
  assert.match(dockerfile, /\/usr\/local\/searxng\/.venv\/lib\/python3\.14\/site-packages\/setuptools\*/);
  assert.match(requirements, /^granian\[pname\]==2\.7\.9$/m);
  assert.match(requirements, /^msgpack==1\.2\.1$/m);
  assert.match(requirements, /^setuptools==78\.1\.1$/m);
  assert.match(requirements, /^urllib3==2\.8\.0$/m);
  assert.match(compose, /\n  searxng:\n    image: \$\{SEARXNG_IMAGE:-subject-agent-searxng:latest\}/);
  assert.match(compose, /searxng:\n[\s\S]*?dockerfile: deploy\/searxng\.Dockerfile/);
  assert.match(compose, /searxng:\n[\s\S]*?SUBJECT_AGENT_PYTHON_IMAGE: \$\{SUBJECT_AGENT_PYTHON_IMAGE:-mirror\.gcr\.io\/library\/python@sha256:[a-f0-9]{64}\}/);
  assert.match(deploy, /禁止使用浮动 SearXNG latest 镜像/);
  assert.doesNotMatch(deploy, /docker pull/);
  assert.equal((environmentExample.match(/^SEARXNG_IMAGE=/gm) ?? []).length, 1,
    "the handoff environment must have one authoritative SearXNG candidate name");
  assert.match(environmentExample, /^SEARXNG_IMAGE=subject-agent-searxng:latest$/m);
});

test("D-04 one-click deployment persists the actual Docker target architecture", async () => {
  const deploy = await read("deploy/一键部署.sh");
  const environmentExample = await read("deploy/.env.production.example");
  assert.match(deploy, /docker version --format '\{\{\.Server\.Arch\}\}'/);
  assert.match(deploy, /CONTAINER_SECURITY_EXPECTED_ARCHITECTURE=\$\{detected_container_architecture\}/);
  assert.match(deploy, /if ! grep -q '\^CONTAINER_SECURITY_EXPECTED_ARCHITECTURE='/);
  assert.match(deploy, /CONTAINER_SECURITY_EXPECTED_ARCHITECTURE=%s/);
  assert.equal((environmentExample.match(/^CONTAINER_SECURITY_EXPECTED_ARCHITECTURE=/gm) ?? []).length, 1);
  assert.match(environmentExample, /^CONTAINER_SECURITY_EXPECTED_ARCHITECTURE=amd64$/m);
});

test("D-04 release identity binds source, migration, build inputs and every immutable image without Docker", async t => {
  const sourceRoot = await mkdtemp(path.join(tmpdir(), "d04-release-identity-"));
  t.after(() => rm(sourceRoot, { recursive: true, force: true }));
  await mkdir(path.join(sourceRoot, "backend/drizzle"), { recursive: true });
  await mkdir(path.join(sourceRoot, "deploy"), { recursive: true });
  await writeFile(path.join(sourceRoot, "backend/drizzle/0001_fixture.sql"), "select 1;\n");
  await writeFile(path.join(sourceRoot, "deploy/backend.Dockerfile"), "FROM scratch\n");
  await writeFile(path.join(sourceRoot, "source.txt"), "alpha\n");
  await writeFile(path.join(sourceRoot, ".dockerignore"), ".runtime\n");
  const imageId = `sha256:${"a".repeat(64)}`;
  const inventory = requiredImageServices.map(service => `${service} ${imageId} linux arm64`).join("\n");
  const composeConfig = { services: Object.fromEntries(requiredImageServices.map(service => [service, {
    image: `${service}:development`,
    ...(service === "backend" ? { build: { context: sourceRoot, dockerfile: "deploy/backend.Dockerfile", target: "runtime", args: { CHANNEL: "stable" } } } : {}),
  }])) };
  const sourceCommit = "b".repeat(40);
  const manifest = await buildReleaseManifest({ sourceRoot, composeSourceRoot: sourceRoot, composeConfig, inventory, architecture: "arm64", sourceCommit });
  assert.equal(manifest.identity.sourceCommit, sourceCommit);
  assert.equal(manifest.identity.migration.head, "0001_fixture");
  assert.equal(manifest.identity.images.services.length, 17);
  assert.deepEqual(manifest.identity.images.uniqueImageIds, [imageId]);
  assert.match(manifest.identity.context.sha256, /^[a-f0-9]{64}$/);
  assert.match(manifest.identity.build.parametersSha256, /^[a-f0-9]{64}$/);
  assert.ok(manifest.buildParameters.services.backend.build.args.every((entry: any) => !Object.hasOwn(entry, "value")));

  const frozen = { services: Object.fromEntries(requiredImageServices.map(service => [service, { image: imageId }])) };
  assert.equal(verifyFrozenReleaseCompose(frozen, manifest.identity), true);
  assert.throws(() => verifyFrozenReleaseCompose({ services: { ...frozen.services, backend: { image: "deploy-backend:latest" } } }, manifest.identity), /non_immutable_release_reference/);
  assert.throws(() => verifyFrozenReleaseCompose({ services: { ...frozen.services, mysql: { image: "subject-agent-mysql:8.0" } } }, manifest.identity), /non_immutable_release_reference/);

  await writeFile(path.join(sourceRoot, "source.txt"), "beta\n");
  const sourceDrift = await buildReleaseManifest({ sourceRoot, composeSourceRoot: sourceRoot, composeConfig, inventory, architecture: "arm64", sourceCommit });
  assert.notEqual(sourceDrift.identity.context.sha256, manifest.identity.context.sha256);
  composeConfig.services.backend.build.args.CHANNEL = "candidate";
  const buildDrift = await buildReleaseManifest({ sourceRoot, composeSourceRoot: sourceRoot, composeConfig, inventory, architecture: "arm64", sourceCommit });
  assert.notEqual(buildDrift.identity.build.parametersSha256, sourceDrift.identity.build.parametersSha256);
  await writeFile(path.join(sourceRoot, "backend/drizzle/0001_fixture.sql"), "select 2;\n");
  const migrationDrift = await buildReleaseManifest({ sourceRoot, composeSourceRoot: sourceRoot, composeConfig, inventory, architecture: "arm64", sourceCommit });
  assert.notEqual(migrationDrift.identity.migration.sha256, buildDrift.identity.migration.sha256);
});

test("D-04 release identity CLI creates, freezes and rejects source drift", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "d04-release-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sourceRoot = path.join(directory, "source");
  const evidenceRoot = path.join(directory, "evidence");
  await mkdir(path.join(sourceRoot, "backend/drizzle"), { recursive: true });
  await mkdir(path.join(sourceRoot, "deploy"), { recursive: true });
  await mkdir(evidenceRoot);
  await writeFile(path.join(sourceRoot, "backend/drizzle/0001_fixture.sql"), "select 1;\n");
  await writeFile(path.join(sourceRoot, "deploy/backend.Dockerfile"), "FROM scratch\n");
  await writeFile(path.join(sourceRoot, "source.txt"), "alpha\n");
  const imageId = `sha256:${"c".repeat(64)}`;
  const inventory = requiredImageServices.map(service => `${service} ${imageId} linux arm64`).join("\n");
  const compose = { services: Object.fromEntries(requiredImageServices.map(service => [service, {
    image: `${service}:candidate`,
    ...(service === "backend" ? { build: { context: sourceRoot, dockerfile: "deploy/backend.Dockerfile", target: "runtime", args: { CHANNEL: "stable" } } } : {}),
  }])) };
  const composeFile = path.join(directory, "compose.json");
  const inventoryFile = path.join(directory, "inventory.txt");
  const manifestFile = path.join(evidenceRoot, "release-manifest.json");
  const releaseComposeFile = path.join(evidenceRoot, "release-images.json");
  await writeFile(composeFile, JSON.stringify(compose));
  await writeFile(inventoryFile, `${inventory}\n`);
  const cli = path.join(root, "deploy/lib/release-identity.mjs");
  const sourceCommit = "d".repeat(40);
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

  const create = run("create", "--source-root", sourceRoot, "--compose-root", sourceRoot,
    "--compose", composeFile, "--inventory", inventoryFile, "--architecture", "arm64",
    "--source-commit", sourceCommit, "--output", manifestFile);
  assert.equal(create.status, 0, create.stderr);
  assert.match(create.stdout, /^[a-f0-9]{64}\n$/);
  const freeze = run("freeze-compose", "--compose", composeFile, "--inventory", inventoryFile,
    "--output", releaseComposeFile);
  assert.equal(freeze.status, 0, freeze.stderr);
  const frozen = JSON.parse(await readFile(releaseComposeFile, "utf8"));
  assert.deepEqual(Object.keys(frozen.services).sort(), [...requiredImageServices].sort());
  for (const service of Object.values(frozen.services) as any[]) {
    assert.deepEqual(Object.keys(service), ["image"]);
    assert.equal(service.image, imageId);
  }

  const verifyArgs = ["verify", "--source-root", sourceRoot, "--compose-root", sourceRoot,
    "--compose", composeFile, "--inventory", inventoryFile, "--architecture", "arm64",
    "--current-source-commit", sourceCommit, "--manifest", manifestFile,
    "--release-compose", releaseComposeFile];
  const verify = run(...verifyArgs);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).passed, true);

  await writeFile(path.join(sourceRoot, "source.txt"), "tampered\n");
  const drift = run(...verifyArgs);
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /^release_identity_mismatch\n$/);
});

test("D-04 runtime policy is machine-readable and requires an explained MySQL exception", async () => {
  const policy = JSON.parse(await read("deploy/container-security-policy.json"));
  const services = {};
  for (const name of requiredImageServices) {
    const rule = policy.services[name];
    const readOnly = rule.readOnly ?? policy.defaults.readOnly;
    services[name] = {
      read_only: readOnly,
      cap_drop: (rule.capDropAll ?? policy.defaults.capDropAll) ? ["ALL"] : [],
      cap_add: rule.capAdd ?? [],
      security_opt: (rule.noNewPrivileges ?? policy.defaults.noNewPrivileges) ? ["no-new-privileges:true"] : [],
      pids_limit: 64,
      mem_limit: 1024,
      cpus: 0.5,
      tmpfs: ["/tmp:rw,noexec,nosuid,nodev,size=8m"],
      logging: { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } },
      volumes: (rule.writablePaths ?? []).filter((target: string) => target !== "/tmp").map((target: string) => ({ target, read_only: false })),
      networks: Object.fromEntries((rule.networks ?? []).map((network: string) => [network, null])),
      ports: (rule.publicPorts ?? []).map((target: number) => ({ target })),
    };
  }
  assert.equal(verifyComposeSecurity({ services }, policy).passed, true);
  const missingReason = structuredClone(policy);
  missingReason.services.mysql.exception.reason = "";
  assert.throws(() => verifyComposeSecurity({ services }, missingReason), /database_exception_not_explained/);
  services.backend.read_only = false;
  assert.throws(() => verifyComposeSecurity({ services }, policy), /read_only_policy_mismatch/);
});

test("D-04 exposes the frontend readiness probe to Compose health", async () => {
  const compose = await read("deploy/docker-compose.production.yml");
  const frontend = compose.match(/\n  frontend:\n([\s\S]*?)(?=\n  backup:\n)/)?.[1] ?? "";
  assert.ok(frontend, "frontend service must remain explicitly declared");
  assert.match(frontend,
    /healthcheck:\n      test: \["CMD", "wget", "-qO-", "http:\/\/127\.0\.0\.1\/api-health\/ready"\]/,
    "frontend readiness must be visible to Compose, not only to a deployment shell probe");
  assert.match(frontend, /start_period: 20s/);
});
