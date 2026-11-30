import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requiredImageServices } from "./resolve-compose-images.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function fail(code, service = "") {
  const error = new Error(service ? `${code}:${service}` : code);
  error.code = code;
  throw error;
}

function hasSecurityOpt(service, value) {
  return Array.isArray(service.security_opt) && service.security_opt.includes(value);
}

function hasTmpfs(service, target) {
  return (service.tmpfs ?? []).some(entry => typeof entry === "string" && entry.split(":")[0] === target);
}

function mountTarget(entry) {
  if (typeof entry === "string") return entry.split(":")[1]?.split(":", 1)[0] ?? "";
  return entry?.target ?? "";
}

function isWritableMount(entry) {
  if (typeof entry === "string") return !entry.endsWith(":ro") && !entry.includes(":ro,");
  return entry?.read_only !== true && entry?.volume?.read_only !== true;
}

export function verifyComposeSecurity(compose, policy) {
  if (policy?.format !== "subject-agent.container-security-policy.v1") fail("invalid_security_policy");
  if (!compose?.services || typeof compose.services !== "object") fail("invalid_compose");
  const names = Object.keys(compose.services).sort();
  const expected = [...requiredImageServices].sort();
  if (names.length !== expected.length || names.some((name, index) => name !== expected[index])) fail("service_set_mismatch");
  for (const name of expected) {
    const service = compose.services[name];
    const rule = policy.services?.[name];
    if (!rule) fail("missing_service_policy", name);
    const defaults = policy.defaults;
    const readOnly = rule.readOnly ?? defaults.readOnly;
    const capDropAll = rule.capDropAll ?? defaults.capDropAll;
    const noNewPrivileges = rule.noNewPrivileges ?? defaults.noNewPrivileges;
    if (Boolean(service.read_only) !== readOnly) fail("read_only_policy_mismatch", name);
    const dropped = new Set(service.cap_drop ?? []);
    if (capDropAll && !dropped.has("ALL")) fail("cap_drop_all_missing", name);
    if (noNewPrivileges && !hasSecurityOpt(service, "no-new-privileges:true")) fail("no_new_privileges_missing", name);
    const allowedCaps = new Set(rule.capAdd ?? []);
    for (const capability of service.cap_add ?? []) if (!allowedCaps.has(capability)) fail("unexpected_capability", name);
    if ((defaults.requireResources ?? true) && (!Number.isFinite(Number(service.pids_limit)) || Number(service.pids_limit) <= 0
      || !Number.isFinite(Number(service.mem_limit)) || Number(service.mem_limit) <= 0
      || !Number.isFinite(Number(service.cpus)) || Number(service.cpus) <= 0)) fail("resource_limit_missing", name);
    if (defaults.requireLogRotation ?? true) {
      if (service.logging?.driver !== "json-file" || service.logging?.options?.["max-size"] !== "10m"
        || service.logging?.options?.["max-file"] !== "3") fail("log_rotation_missing", name);
    }
    if ((defaults.requireTmpfs ?? true) && !(service.tmpfs ?? []).some(entry => typeof entry === "string")) fail("tmpfs_missing", name);
    const writablePaths = new Set((service.volumes ?? []).filter(isWritableMount).map(mountTarget));
    const allowedWritablePaths = new Set(rule.writablePaths ?? []);
    for (const target of writablePaths) if (!allowedWritablePaths.has(target)) fail("unexpected_writable_mount", `${name}:${target}`);
    for (const target of rule.writablePaths ?? []) {
      if (hasTmpfs(service, target)) continue;
      if (!writablePaths.has(target)) fail("writable_path_not_declared", `${name}:${target}`);
    }
    const actualNetworks = Object.keys(service.networks ?? {}).sort();
    const expectedNetworks = [...(rule.networks ?? [])].sort();
    if (actualNetworks.length !== expectedNetworks.length || actualNetworks.some((network, index) => network !== expectedNetworks[index])) {
      fail("network_policy_mismatch", name);
    }
    const publicPorts = (service.ports ?? []).map(port => Number(port.target ?? port.split(":").at(-1))).sort((a, b) => a - b);
    const expectedPorts = [...(rule.publicPorts ?? [])].sort((a, b) => a - b);
    if (publicPorts.length !== expectedPorts.length || publicPorts.some((port, index) => port !== expectedPorts[index])) fail("public_port_policy_mismatch", name);
    if (name === "mysql" && (!rule.exception?.reason || rule.readOnly !== false)) fail("database_exception_not_explained", name);
    if (name !== "mysql" && rule.readOnly === false) fail("unexpected_read_only_exception", name);
    if ((service.volumes ?? []).some(entry => mountTarget(entry) === "/var/run/docker.sock")) fail("docker_socket_mounted", name);
  }
  return { format: "subject-agent.container-security-policy-verification.v1", passed: true, services: expected.length };
}

async function main(args) {
  const policyPath = args[0] ? path.resolve(args[0]) : path.join(root, "deploy/container-security-policy.json");
  let input = "";
  for await (const chunk of process.stdin) input += chunk.toString();
  const result = verifyComposeSecurity(JSON.parse(input), JSON.parse(await readFile(policyPath, "utf8")));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.code || "compose_security_failed"}\n`); process.exitCode = 1; }
}
