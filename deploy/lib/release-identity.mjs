import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, readFile, readdir, readlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requiredImageServices } from "./resolve-compose-images.mjs";

export const RELEASE_MANIFEST_FORMAT = "subject-agent.release-manifest.v1";
export const SOURCE_COMMIT_PATTERN = /^[0-9a-f]{40}$/;
export const IMAGE_ID_PATTERN = /^sha256:[a-f0-9]{64}$/;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const contextExcluded = [
  /^\.git(?:\/|$)/,
  /^\.runtime(?:\/|$)/,
  /(?:^|\/)node_modules(?:\/|$)/,
  /(?:^|\/)dist(?:\/|$)/,
  /^qa\/evidence(?:\/|$)/,
  /^deploy\/\.release-state(?:\/|$)/,
  /^deploy\/import(?:\/|$)/,
  /^backend\/data\/research-objects(?:\/|$)/,
  /^preview(?:\/|$)/,
  /^release(?:\/|$)/,
  /^\.tmp_five_sites(?:\/|$)/,
  /^scripts\/(?:add_verified_missing_records|audit_excluded_candidates|audit_five_sites_dates|dedupe_same_source_title|package_five_sites_delivery|rebuild_five_sites_after_date_audit|repair_five_sites_workbook|repair_images_by_url)\.py$/,
  /^学科智能体项目-全岗位联合Review与改进路线图\.md$/,
  /^学科智能体项目\.zip$/,
  /(?:^|\/)\.DS_Store$/,
  /(?:^|\/)[^/]*\.log$/,
  /(?:^|\/)(?:\.env|\.env\.[^/]+)$/,
];

function fail(code, detail = "") {
  const error = new Error(detail ? `${code}:${detail}` : code);
  error.code = code;
  throw error;
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function relativePath(sourceRoot, value, composeSourceRoot = sourceRoot) {
  if (typeof value !== "string" || !value) fail("invalid_build_path");
  let absolute = path.resolve(sourceRoot, value);
  if (path.isAbsolute(value) && path.resolve(composeSourceRoot) !== path.resolve(sourceRoot)) {
    const externalRelative = path.relative(path.resolve(composeSourceRoot), value);
    if (externalRelative === ".." || externalRelative.startsWith(`..${path.sep}`) || path.isAbsolute(externalRelative)) fail("build_path_outside_source");
    absolute = path.resolve(sourceRoot, externalRelative);
  }
  const relative = path.relative(sourceRoot, absolute).replaceAll(path.sep, "/") || ".";
  if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) fail("build_path_outside_source");
  return relative;
}

function buildArgumentSummary(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  return Object.entries(args).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => ({
    name,
    // Store a value digest rather than a build-arg value. This keeps registry
    // tokens and operator supplied values out of release evidence while still
    // making every build input change detectable.
    valueSha256: sha256(String(value ?? "")),
  }));
}

export function normalizeBuildParameters(composeConfig, sourceRoot, composeSourceRoot = sourceRoot) {
  const services = composeConfig?.services;
  if (!services || typeof services !== "object" || Array.isArray(services)) fail("invalid_compose_services");
  const normalized = {};
  for (const service of [...requiredImageServices].sort()) {
    const definition = services[service];
    if (!definition || typeof definition !== "object") fail("incomplete_compose_services", service);
    const build = definition.build;
    let normalizedBuild = null;
    if (build !== undefined && build !== null) {
      if (typeof build !== "object" || Array.isArray(build)) fail("invalid_build_definition", service);
      const context = relativePath(sourceRoot, build.context ?? ".", composeSourceRoot);
      const dockerfile = typeof build.dockerfile === "string"
        ? relativePath(path.resolve(sourceRoot, context), build.dockerfile, path.resolve(composeSourceRoot, context))
        : "Dockerfile";
      normalizedBuild = {
        context,
        dockerfile,
        target: typeof build.target === "string" ? build.target : null,
        args: buildArgumentSummary(build.args),
      };
    }
    normalized[service] = {
      image: typeof definition.image === "string" ? definition.image : null,
      build: normalizedBuild,
    };
  }
  return normalized;
}

function excluded(relative) {
  if (relative === ".") return false;
  return contextExcluded.some(pattern => pattern.test(relative));
}

async function collectContextFiles(sourceRoot, current = "") {
  const absolute = path.join(sourceRoot, current);
  const entries = await readdir(absolute, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = path.posix.join(current.replaceAll(path.sep, "/"), entry.name).replace(/^\//, "");
    if (excluded(relative)) continue;
    const full = path.join(sourceRoot, relative);
    if (entry.isDirectory()) {
      files.push(...await collectContextFiles(sourceRoot, relative));
      continue;
    }
    const metadata = await lstat(full);
    if (entry.isSymbolicLink()) {
      const target = await readlink(full);
      files.push({ path: relative, type: "symlink", mode: metadata.mode & 0o777, target });
      continue;
    }
    if (!entry.isFile()) continue;
    const bytes = await readFile(full);
    files.push({ path: relative, type: "file", mode: metadata.mode & 0o777, size: bytes.length, sha256: sha256(bytes) });
  }
  return files;
}

export async function computeBuildContextSummary(sourceRoot) {
  const absoluteRoot = path.resolve(sourceRoot);
  const files = (await collectContextFiles(absoluteRoot)).sort((a, b) => a.path.localeCompare(b.path));
  const digest = sha256(canonicalJson(files));
  return { sha256: digest, fileCount: files.length };
}

export async function migrationSummary(sourceRoot) {
  const directory = path.join(sourceRoot, "backend/drizzle");
  let entries;
  try { entries = await readdir(directory); } catch { fail("migration_directory_missing"); }
  const migrations = entries.filter(name => /^\d{4}_[A-Za-z0-9_]+\.sql$/.test(name)).sort();
  if (migrations.length === 0) fail("migration_head_missing");
  const head = migrations.at(-1);
  const bytes = await readFile(path.join(directory, head));
  return { head: head.slice(0, -4), sha256: sha256(bytes), count: migrations.length };
}

export function sourceCommitFromGit(sourceRoot) {
  try {
    const value = execFileSync("git", ["-C", sourceRoot, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (SOURCE_COMMIT_PATTERN.test(value)) return value;
  } catch {}
  return "";
}

export function requireSourceCommit(value) {
  if (!SOURCE_COMMIT_PATTERN.test(value ?? "")) fail("invalid_source_commit");
  return value;
}

export function parseInventory(inventory) {
  if (typeof inventory !== "string" || inventory.length > 32 * 1024) fail("invalid_inventory");
  const lines = inventory.trim().split("\n").filter(Boolean);
  const services = new Map();
  for (const line of lines) {
    const match = /^([a-z][a-z0-9-]*) (sha256:[a-f0-9]{64}) (linux) ([a-z0-9_]+)$/.exec(line.trim());
    if (!match || !requiredImageServices.includes(match[1]) || services.has(match[1])) fail("invalid_inventory");
    services.set(match[1], { service: match[1], imageId: match[2], os: match[3], architecture: match[4] });
  }
  if (services.size !== requiredImageServices.length) fail("incomplete_service_inventory");
  const rows = [...services.values()].sort((a, b) => a.service.localeCompare(b.service));
  const architectures = new Set(rows.map(row => `${row.os}/${row.architecture}`));
  if (architectures.size !== 1) fail("mixed_platform_inventory");
  return rows;
}

function immutableReference(imageId) {
  if (!IMAGE_ID_PATTERN.test(imageId)) fail("invalid_image_id");
  // Docker accepts an image ID as a local immutable reference. It avoids
  // pretending that a locally built image has a registry RepoDigest.
  return imageId;
}

export function normalizedIdentity({ sourceCommit, migration, buildParameters, context, inventory, architecture }) {
  requireSourceCommit(sourceCommit);
  if (!migration?.head || !/^[0-9]{4}_[A-Za-z0-9_]+$/.test(migration.head) || !/^[a-f0-9]{64}$/.test(migration.sha256 ?? "")
    || !Number.isSafeInteger(migration.count) || migration.count < 1) fail("invalid_migration_identity");
  if (!buildParameters || !/^[a-f0-9]{64}$/.test(buildParameters.sha256 ?? "")) fail("invalid_build_parameters");
  if (!context || !/^[a-f0-9]{64}$/.test(context.sha256 ?? "")) fail("invalid_build_context");
  if (!/^[a-z0-9_]+$/.test(architecture ?? "")) fail("invalid_architecture");
  const rows = parseInventory(inventory);
  if (rows.some(row => row.architecture !== architecture)) fail("platform_mismatch");
  const services = rows.map(row => ({ service: row.service, imageId: row.imageId, immutableReference: immutableReference(row.imageId) }));
  const uniqueImageIds = [...new Set(services.map(row => row.imageId))].sort();
  return {
    sourceCommit,
    migration: { head: migration.head, sha256: migration.sha256, count: migration.count },
    build: { parametersSha256: buildParameters.sha256 },
    context: { sha256: context.sha256, fileCount: context.fileCount },
    platform: { os: "linux", architecture },
    images: { services, uniqueImageIds },
  };
}

export function identityDigest(identity) {
  return sha256(canonicalJson(identity));
}

export async function buildReleaseManifest({ sourceRoot, composeSourceRoot = sourceRoot, composeConfig, inventory, architecture, sourceCommit, createdAt = new Date().toISOString() }) {
  const commit = sourceCommit || sourceCommitFromGit(sourceRoot);
  const normalizedBuild = normalizeBuildParameters(composeConfig, path.resolve(sourceRoot), path.resolve(composeSourceRoot));
  const buildParameters = { sha256: sha256(canonicalJson(normalizedBuild)), services: normalizedBuild };
  const context = await computeBuildContextSummary(sourceRoot);
  const migration = await migrationSummary(sourceRoot);
  const identity = normalizedIdentity({ sourceCommit: commit, migration, buildParameters, context, inventory, architecture });
  return {
    format: RELEASE_MANIFEST_FORMAT,
    createdAt,
    identityDigest: identityDigest(identity),
    identity,
    buildParameters,
  };
}

export function verifyFrozenReleaseCompose(value, identity) {
  const services = value?.services;
  if (!services || typeof services !== "object" || Array.isArray(services)) fail("invalid_release_compose");
  const names = Object.keys(services).sort();
  const expectedNames = [...requiredImageServices].sort();
  if (names.length !== expectedNames.length || names.some((name, index) => name !== expectedNames[index])) fail("release_compose_service_mismatch");
  const identities = new Map(identity?.images?.services?.map(row => [row.service, row.imageId]) ?? []);
  for (const service of expectedNames) {
    const definition = services[service];
    if (!definition || Object.keys(definition).length !== 1 || definition.image !== identities.get(service)
      || !IMAGE_ID_PATTERN.test(definition.image ?? "")) fail("non_immutable_release_reference", service);
  }
  return true;
}

export function parseFlags(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!key?.startsWith("--") || !args[index + 1] || args[index + 1].startsWith("--")) fail("invalid_arguments");
    if (Object.hasOwn(values, key.slice(2))) fail("duplicate_argument");
    values[key.slice(2)] = args[index + 1];
    index += 1;
  }
  return values;
}

async function readJsonFile(filename) {
  try { return JSON.parse(await readFile(filename, "utf8")); } catch { fail("invalid_json_file"); }
}

async function writePrivateJson(filename, value) {
  await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  await writeFile(filename, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(filename, 0o600);
}

async function createManifest(flags) {
  const sourceRoot = path.resolve(flags["source-root"] ?? root);
  const composeConfig = await readJsonFile(path.resolve(flags.compose));
  const inventory = await readFile(path.resolve(flags.inventory), "utf8");
  const manifest = await buildReleaseManifest({
    sourceRoot,
    composeSourceRoot: flags["compose-root"] || sourceRoot,
    composeConfig,
    inventory,
    architecture: flags.architecture,
    sourceCommit: flags["source-commit"] || sourceCommitFromGit(sourceRoot),
  });
  await writePrivateJson(path.resolve(flags.output), manifest);
  process.stdout.write(`${manifest.identityDigest}\n`);
}

async function verifyManifest(flags) {
  const sourceRoot = path.resolve(flags["source-root"] ?? root);
  const manifest = await readJsonFile(path.resolve(flags.manifest));
  if (manifest?.format !== RELEASE_MANIFEST_FORMAT) fail("invalid_release_manifest");
  const inventory = await readFile(path.resolve(flags.inventory), "utf8");
  const currentCommit = flags["current-source-commit"] || sourceCommitFromGit(sourceRoot) || manifest.identity?.sourceCommit;
  if (currentCommit !== manifest.identity?.sourceCommit) fail("source_commit_mismatch");
  const current = await buildReleaseManifest({
    sourceRoot,
    composeSourceRoot: flags["compose-root"] || sourceRoot,
    composeConfig: await readJsonFile(path.resolve(flags.compose)),
    inventory,
    architecture: flags.architecture,
    sourceCommit: manifest.identity.sourceCommit,
  });
  if (current.identityDigest !== manifest.identityDigest) fail("release_identity_mismatch");
  if (manifest.identityDigest !== identityDigest(manifest.identity)) fail("release_manifest_tampered");
  const rawBuild = manifest.buildParameters;
  if (rawBuild?.sha256 !== current.buildParameters.sha256 || !rawBuild.services) fail("build_parameters_mismatch");
  verifyFrozenReleaseCompose(await readJsonFile(path.resolve(flags["release-compose"])), current.identity);
  process.stdout.write(`${JSON.stringify({ format: "subject-agent.release-verification.v1", passed: true, identityDigest: current.identityDigest })}\n`);
}

async function freezeCompose(flags) {
  const config = await readJsonFile(path.resolve(flags.compose));
  const inventory = parseInventory(await readFile(path.resolve(flags.inventory), "utf8"));
  const rows = Object.fromEntries(inventory.map(row => [row.service, row.imageId]));
  const frozen = { services: {} };
  for (const service of [...requiredImageServices].sort()) {
    const imageId = rows[service];
    if (!imageId) fail("incomplete_service_inventory", service);
    if (!config.services?.[service]) fail("incomplete_compose_services", service);
    frozen.services[service] = { image: immutableReference(imageId) };
  }
  await writeFile(path.resolve(flags.output), `${JSON.stringify(frozen, null, 2)}\n`, { mode: 0o600 });
  await chmod(path.resolve(flags.output), 0o600);
}

async function main(args) {
  const [command, ...rest] = args;
  const flags = parseFlags(rest);
  if (command === "create") return createManifest(flags);
  if (command === "verify") return verifyManifest(flags);
  if (command === "freeze-compose") return freezeCompose(flags);
  fail("invalid_command");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.code || "release_identity_failed"}\n`); process.exitCode = 1; }
}
