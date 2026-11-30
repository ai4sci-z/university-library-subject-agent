import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const script = path.join(root, "deploy/build-frontend-resilient.sh");
const dockerfile = await readFile(path.join(root, "deploy/frontend.Dockerfile"), "utf8");
const pinned = dockerfile.match(/^ARG SUBJECT_AGENT_NGINX_IMAGE=(\S+)$/m)?.[1];
assert.ok(pinned);
const digest = pinned.split("@")[1]!;
const mirror = `mirror.gcr.io/library/nginx@${digest}`;
const imageId = `sha256:${"a".repeat(64)}`;
const oldId = `sha256:${"b".repeat(64)}`;

async function runBuild(overrides: Record<string, string> = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "frontend-resilient-test-"));
  try {
    const calls = path.join(dir, "calls.jsonl");
    const docker = path.join(dir, "docker");
    await writeFile(docker, `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2), env = process.env;
appendFileSync(env.FIXTURE_CALLS, JSON.stringify(args) + '\\n');
switch (args[0]) {
  case 'compose': process.exit(env.FIXTURE_STANDARD === 'success' ? 0 : 1);
  case 'image': {
    const ref = args.at(-1);
    if (ref === 'old-frontend:latest') {
      console.log(env.FIXTURE_OLD_ID + '\\nold-frontend@sha256:' + 'c'.repeat(64));
    } else if (env.FIXTURE_BASE !== 'missing' && ref === env.FIXTURE_MIRROR) {
      console.log(env.FIXTURE_ID + '\\n' + env.FIXTURE_MIRROR);
    } else process.exit(1);
    break;
  }
  case 'run':
    if (args.includes(env.FIXTURE_OLD_ID) || args.includes('old-frontend:latest')) process.exit(96);
    if (args.includes(env.FIXTURE_ID) && env.FIXTURE_BASE === 'not-nginx') process.exit(1);
    if (args.includes('fixture-frontend:current') && env.FIXTURE_VALIDATE === 'fail') process.exit(1);
    break;
  case 'build': process.exit(env.FIXTURE_BUILDER === 'fail' ? 1 : 0);
  case 'create': case 'cp': case 'rm': case 'start': case 'commit': break;
  default: process.exit(97);
}
`);
    await chmod(docker, 0o700);
    const result = spawnSync("bash", [script], {
      cwd: root, encoding: "utf8", timeout: 15_000,
      env: {
        PATH: `${dir}:${path.dirname(process.execPath)}:${process.env.PATH}`,
        TMPDIR: dir, ENV_FILE: "/dev/null", FRONTEND_IMAGE: "fixture-frontend:current",
        FIXTURE_CALLS: calls, FIXTURE_MIRROR: mirror, FIXTURE_ID: imageId, FIXTURE_OLD_ID: oldId,
        ...overrides
      }
    });
    const entries: string[][] = await readFile(calls, "utf8")
      .then(bytes => bytes.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)))
      .catch(error => { if (error.code === "ENOENT") return []; throw error; });
    return { ...result, calls: entries };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("standard build forwards the pinned runtime and never starts fallback assembly", async () => {
  const result = await runBuild({ FIXTURE_STANDARD: "success" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls[0]!.includes(`SUBJECT_AGENT_NGINX_IMAGE=${pinned}`));
  assert.deepEqual(result.calls.map(args => args[0]), ["compose", "run", "rm"]);
});

test("same-digest mirror override is passed to the actual Compose build", async () => {
  const result = await runBuild({ FIXTURE_STANDARD: "success", SUBJECT_AGENT_NGINX_IMAGE: mirror });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls[0]!.includes(`SUBJECT_AGENT_NGINX_IMAGE=${mirror}`));
});

for (const ref of ["nginx:alpine", `nginx@sha256:${"d".repeat(64)}`, "nginx@sha256:bad"]) {
  test(`unreviewed runtime input is rejected before Docker: ${ref}`, async () => {
    const result = await runBuild({ SUBJECT_AGENT_NGINX_IMAGE: ref });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /固定摘要/);
    assert.deepEqual(result.calls, []);
  });
}

test("metadata failure assembles current assets only on the matching local mirror ID", async () => {
  const result = await runBuild();
  assert.equal(result.status, 0, result.stderr);
  const build = result.calls.find(args => args[0] === "build")!;
  assert.ok(build.includes("--target") && build.includes("builder"));
  assert.ok(build.includes(`SUBJECT_AGENT_NGINX_IMAGE=${pinned}`));
  const assembly = result.calls.find(args => args[0] === "create" && args.includes(imageId));
  assert.ok(assembly, "assembly must use the inspected immutable local ID");
  assert.ok(assembly.includes("none") && assembly.includes("ALL"));
  const copies = result.calls.filter(args => args[0] === "cp");
  assert.equal(copies.length, 3);
  assert.ok(copies.some(args => args.includes("deploy/nginx.conf")));
  assert.equal(result.calls.filter(args => args[0] === "commit").length, 1);
  assert.equal(result.calls.at(-1)?.[0], "rm");
});

test("an explicitly configured old image is inspected but never executed or assembled", async () => {
  const result = await runBuild({ FRONTEND_FALLBACK_IMAGE: "old-frontend:latest" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(args => args[0] === "image" && args.at(-1) === "old-frontend:latest"));
  assert.ok(result.calls.filter(args => args[0] === "run" || args[0] === "create")
    .every(args => !args.includes(oldId) && !args.includes("old-frontend:latest")));
  assert.ok(!result.calls.flat().includes("nginx:alpine"));
  assert.ok(!result.calls.flat().includes("nginx:1.27-alpine"));
});

for (const state of ["missing", "not-nginx"]) {
  test(`unavailable matching runtime stops before the builder: ${state}`, async () => {
    const result = await runBuild({ FIXTURE_BASE: state, FRONTEND_FALLBACK_IMAGE: "old-frontend:latest" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /离线回退不可用/);
    assert.ok(result.calls.every(args => !["build", "create", "commit"].includes(args[0]!)));
  });
}

test("builder failure cannot publish a fallback and still cleans owned containers", async () => {
  const result = await runBuild({ FIXTURE_BUILDER: "fail" });
  assert.equal(result.status, 1);
  assert.ok(!result.calls.some(args => ["create", "commit"].includes(args[0]!)));
  assert.equal(result.calls.at(-1)?.[0], "rm");
});

test("failed validation of a standard build does not conceal failure with fallback", async () => {
  const result = await runBuild({ FIXTURE_STANDARD: "success", FIXTURE_VALIDATE: "fail" });
  assert.equal(result.status, 1);
  assert.ok(!result.calls.some(args => ["image", "build", "create", "commit"].includes(args[0]!)));
});
