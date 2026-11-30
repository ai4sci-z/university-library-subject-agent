import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import path from "node:path";
import { requiredImageServices, resolveComposeImages } from "../lib/resolve-compose-images.mjs";
import { parseFlags } from "../lib/release-identity.mjs";

const root = path.resolve(import.meta.dirname, "../..");

test("D-04 candidate inventory keeps image-sanitizer in the exact role set", () => {
  assert.equal(new Set(requiredImageServices).size, requiredImageServices.length);
  assert.equal(requiredImageServices.length, 17);
  assert.ok(requiredImageServices.includes("image-sanitizer"));

  const services = Object.fromEntries(requiredImageServices.map((service) => [service, {
    image: `candidate-${service}:test`,
  }]));
  const inventory = resolveComposeImages({ services }).trim().split("\n");
  assert.equal(inventory.length, requiredImageServices.length);
  assert.match(inventory[requiredImageServices.indexOf("image-sanitizer")], /^image-sanitizer candidate-image-sanitizer:test$/);
});

test("D-04 Compose declares an explicit image reference for image-sanitizer", async () => {
  const compose = await readFile(path.join(root, "deploy/docker-compose.production.yml"), "utf8");
  assert.match(compose, /\n  image-sanitizer:\n    image: \$\{IMAGE_SANITIZER_IMAGE:-deploy-image-sanitizer:latest\}/);
});

test("D-04 pins the refreshed Redis candidate by default", async () => {
  const compose = await readFile(path.join(root, "deploy/docker-compose.production.yml"), "utf8");
  assert.match(compose, /\n  redis:\n    image: \$\{REDIS_IMAGE:-redis:8-alpine@sha256:3811787313eba226a2ef38658c6ccb91cd5e110edc89c37767de373120a0e5a0\}/);
});

test("D-04 Docker build context excludes the operator-supplied import directory", async () => {
  const dockerignore = await readFile(path.join(root, ".dockerignore"), "utf8");
  assert.match(dockerignore, /^\/deploy\/import\/$/m);
});

test("D-04 release gate requires and enforces an explicit target architecture", async () => {
  const gate = await readFile(path.join(root, "deploy/verify-container-security.sh"), "utf8");
  assert.match(gate, /CONTAINER_SECURITY_EXPECTED_ARCHITECTURE/);
  assert.match(gate, /expected linux\/\$\{expected_architecture\}/);
});

test("D-04 release verification consumes the scanned digest-only Compose override", async () => {
  const deploy = await readFile(path.join(root, "deploy/一键部署.sh"), "utf8");
  const verify = await readFile(path.join(root, "deploy/verify-release.sh"), "utf8");
  assert.match(deploy, /RELEASE_COMPOSE_FILE=.*release-images\.json/);
  assert.match(deploy, /docker compose "\$\{compose_files\[@\]\}"/);
  assert.match(deploy, /local RELEASE_COMPOSE_FILE=""/);
  assert.match(verify, /RELEASE_COMPOSE_FILE=.*release-images\.json/);
  assert.match(verify, /digest-only Compose 覆盖文件缺失/);
  assert.match(verify, /docker compose "\$\{compose_files\[@\]\}"/);
});

test("release identity CLI flags are fail-closed on duplicate arguments", () => {
  assert.throws(() => parseFlags(["--source-root", "/tmp/a", "--source-root", "/tmp/b"]), /duplicate_argument/);
});
