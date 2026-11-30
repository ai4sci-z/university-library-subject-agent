import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const deployDirectory = fileURLToPath(new URL("../../deploy/", import.meta.url));
const compose = readFileSync(new URL("../../deploy/docker-compose.production.yml", import.meta.url), "utf8");
const example = readFileSync(new URL("../../deploy/.env.production.example", import.meta.url), "utf8");
const defaults = {
  RATE_LIMIT_PER_MIN: "600",
  LOGIN_RATE_WINDOW_MS: "600000",
  LOGIN_RATE_ACCOUNT_MAX: "10",
  LOGIN_RATE_IP_MAX: "30"
};

// A clean environment and explicit empty env-file keep local credentials out of config output.
const fixtureEnvironment = {
  PATH: process.env.PATH,
  COMPOSE_DISABLE_ENV_FILE: "1",
  PUBLIC_ORIGIN: "https://classroom.example.invalid",
  ...Object.fromEntries([
    "MYSQL_ROOT_PASSWORD", "MYSQL_APP_PASSWORD", "JWT_SECRET", "SEARXNG_SECRET",
    "DEEPSEEK_USER_SCOPE_SECRET", "RESEARCH_IMAGE_SANITIZER_SHARED_SECRET"
  ].map((name) => [name, `test-only-placeholder-${name.toLowerCase()}`]))
};
const composeAvailable = spawnSync("docker", ["compose", "version", "--short"], {
  env: fixtureEnvironment, encoding: "utf8", timeout: 10_000
}).status === 0;

function renderCompose(overrides: Record<string, string>) {
  const result = spawnSync("docker", [
    "compose", "--project-name", "classroom-config-test", "--project-directory", deployDirectory,
    "--env-file", "/dev/null", "--file", "-", "config", "--format", "json"
  ], {
    input: compose, env: { ...fixtureEnvironment, ...overrides },
    encoding: "utf8", timeout: 10_000
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return JSON.parse(result.stdout) as {
    services: Record<string, {
      environment?: Record<string, string>;
      cap_drop?: string[];
      cap_add?: string[];
      privileged?: boolean;
      security_opt?: string[];
      pids_limit?: number;
      logging?: { driver: string; options: Record<string, string> };
      read_only?: boolean;
      mem_limit?: number | string;
      cpus?: number | string;
      tmpfs?: string[];
    }>;
  };
}

for (const [name, pidsLimit] of [["backend", 256], ["ingestion-worker", 128]] as const) {
  test(`production Compose: ${name} drops capabilities, bounds resources and uses a read-only root`, {
    skip: composeAvailable ? false : "Docker Compose CLI is required for offline configuration validation"
  }, () => {
    const service = renderCompose({}).services[name];
    assert.ok(service);
    assert.deepEqual(service.cap_drop, ["ALL"]);
    assert.equal(service.cap_add, undefined);
    assert.notEqual(service.privileged, true);
    assert.deepEqual(service.security_opt, ["no-new-privileges:true"]);
    assert.equal(service.pids_limit, pidsLimit);
    assert.deepEqual(service.logging, { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } });
    assert.equal(service.read_only, true);
    assert.ok(service.mem_limit !== undefined);
    assert.ok(service.cpus !== undefined);
    assert.ok(service.tmpfs?.some((mount) => mount.startsWith("/tmp:")));
  });
}

test("classroom example keeps secure defaults and leaves the tuned profile commented out", () => {
  const environment = parseEnv(example);
  for (const [name, value] of Object.entries(defaults)) {
    assert.equal(environment[name], value, name);
  }
  assert.equal(environment.TRUST_PROXY_CLIENT_IP, "true");
  assert.match(example, /^# LOGIN_RATE_IP_MAX=120$/m);
  assert.match(example, /^# RATE_LIMIT_PER_MIN=12000$/m);
});

test("backend retains generic, login and independent endpoint guard defaults", () => {
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(index, /app\.use\("\/trpc\/\*",\s*rateLimit\(\{\s*scope: "trpc",\s*windowMs: 60_000,\s*max: Number\(process\.env\.RATE_LIMIT_PER_MIN\) \|\| 600\s*\}\)\)/);
  for (const [name, value] of Object.entries({
    RATE_LIMIT_AI_PER_MIN: 12,
    RATE_LIMIT_RESEARCH_UPLOAD_PER_MIN: 30,
    RATE_LIMIT_RESEARCH_WORD_IMPORT_PER_MIN: 12,
    RATE_LIMIT_RESEARCH_IMAGE_UPLOAD_PER_MIN: 12
  })) {
    assert.match(index, new RegExp(`Number\\(process\\.env\\.${name}\\) \\|\\| ${value}\\b`), name);
  }
  const auth = readFileSync(new URL("../src/api/local-auth.ts", import.meta.url), "utf8");
  assert.match(auth, /const windowMs = Number\(process\.env\.LOGIN_RATE_WINDOW_MS\) \|\| 10 \* 60_000;/);
  assert.match(auth, /consumeRateLimit\(`login:account:\$\{identifierHash\(input\.username\)\}`, Number\(process\.env\.LOGIN_RATE_ACCOUNT_MAX\) \|\| 10, windowMs\)/);
  assert.match(auth, /consumeRateLimit\(`login:ip:\$\{ctx\.clientAddressHash\}`, Number\(process\.env\.LOGIN_RATE_IP_MAX\) \|\| 30, windowMs\)/);
  assert.match(auth, /const LOGIN_MAX_FAILURES = Number\(process\.env\.LOGIN_MAX_FAILURES\) \|\| 5;/);
  assert.match(auth, /const LOGIN_LOCK_MS = Number\(process\.env\.LOGIN_LOCK_MS\) \|\| 10 \* 60_000;/);
});

for (const [name, overrides, expected] of [
  ["unset values retain production defaults", {}, defaults],
  ["empty values retain production defaults", Object.fromEntries(Object.keys(defaults).map((key) => [key, ""])), defaults],
  ["explicit shared-NAT tuning preserves per-account and independent guards", {
    LOGIN_RATE_IP_MAX: "120", RATE_LIMIT_PER_MIN: "12000"
  }, { ...defaults, LOGIN_RATE_IP_MAX: "120", RATE_LIMIT_PER_MIN: "12000" }]
] as const) {
  test(`production Compose: ${name}`, {
    skip: composeAvailable ? false : "Docker Compose CLI is required for offline configuration validation"
  }, () => {
    const { services } = renderCompose(overrides);
    const backend = services.backend?.environment;
    assert.ok(backend);
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(backend[key], value, key);
      assert.deepEqual(Object.keys(services).filter((service) => key in (services[service].environment ?? {})),
        ["backend"], `${key} must only reach backend`);
    }
    assert.equal(backend.TRUST_PROXY_CLIENT_IP, "true");
    assert.equal(backend.RATE_LIMIT_RESEARCH_UPLOAD_PER_MIN, "30");
    assert.equal(backend.RATE_LIMIT_RESEARCH_IMAGE_UPLOAD_PER_MIN, "12");
    for (const key of ["RATE_LIMIT_AI_PER_MIN", "RATE_LIMIT_RESEARCH_WORD_IMPORT_PER_MIN", "LOGIN_MAX_FAILURES", "LOGIN_LOCK_MS"]) {
      assert.equal(backend[key], undefined, `${key} must retain its application default`);
    }
  });
}
