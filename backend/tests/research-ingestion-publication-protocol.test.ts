import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const backend = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const writerPath = join(backend, "scripts/write-publication-protocol-manifest.mjs");
const probePath = join(backend, "scripts/probe-publication-protocol.mjs");
const manifestName = "publication-protocol.json";
const bundleNames = ["boot.js", "ingest-worker.js"] as const;
const probeFailure = "Publication protocol probe failed.\n";
type ManifestFixture = {
  schemaVersion: number;
  publicationProtocolVersion: number;
  artifacts: Record<string, { sha256: string }>;
};

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "publication-protocol-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // Executing either file would fail and print a private sentinel; hashing must not.
  for (const name of bundleNames) {
    await writeFile(join(directory, name), `throw new Error("PRIVATE_ENTRYPOINT_${name}");\n`);
  }
  return directory;
}

function writeManifest(directory: string, ...extra: string[]) {
  return spawnSync(process.execPath, [writerPath, ...extra, directory], {
    cwd: backend, encoding: "utf8", env: {}, timeout: 10_000
  });
}

async function probe(directory: string, options: { nodeArgs?: string[]; sourcePrefix?: string } = {}) {
  const source = await readFile(probePath, "utf8");
  return spawnSync(process.execPath, [...(options.nodeArgs ?? []), "--input-type=module", "-", directory], {
    cwd: directory, encoding: "utf8", env: {}, timeout: 10_000,
    input: (options.sourcePrefix ?? "") + source
  });
}

function assertFailure(result: ReturnType<typeof spawnSync>) {
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, probeFailure, "Errors must not echo paths, file contents or raw exceptions");
}

test("publication manifest binds both real bundle hashes and the standalone stdin probe returns V1", async (t) => {
  const directory = await fixture(t);
  const written = writeManifest(directory);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(written.stdout, "");
  assert.equal(written.stderr, "");
  const artifacts: Record<string, { sha256: string }> = {};
  for (const name of bundleNames) {
    artifacts[name] = { sha256: createHash("sha256").update(await readFile(join(directory, name))).digest("hex") };
  }
  const manifest = JSON.parse(await readFile(join(directory, manifestName), "utf8"));
  assert.deepEqual(manifest, { schemaVersion: 1, publicationProtocolVersion: 1, artifacts });
  const before = await readdir(directory);
  const result = await probe(directory);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "V1\n");
  assert.equal(result.stderr, "");
  assert.deepEqual(await readdir(directory), before, "Probe must not write artifact files");
});

test("only a missing manifest with both readable actual bundles is LEGACY", async (t) => {
  const directory = await fixture(t);
  const result = await probe(directory);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "LEGACY\n");
  assert.equal(result.stderr, "");
  for (const name of bundleNames) await t.test(`missing ${name}`, async (child) => {
    const missing = await fixture(child);
    await rm(join(missing, name));
    assertFailure(await probe(missing));
  });
});

test("V1 rejects each missing or changed bundle", async (t) => {
  for (const name of bundleNames) for (const change of ["missing", "changed"] as const) {
    await t.test(`${name}: ${change}`, async (child) => {
      const directory = await fixture(child);
      assert.equal(writeManifest(directory).status, 0);
      if (change === "missing") await rm(join(directory, name));
      else await writeFile(join(directory, name), "PRIVATE_CHANGED_BUNDLE\n");
      assertFailure(await probe(directory));
    });
  }
});

test("malformed, unknown and incomplete manifests never downgrade to LEGACY", async (t) => {
  const invalid: Array<[string, (value: ManifestFixture) => string]> = [
    ["invalid JSON", () => "PRIVATE_MALFORMED_MANIFEST{"],
    ["null", () => "null"],
    ["unknown schema", (value) => JSON.stringify({ ...value, schemaVersion: 2 })],
    ["unknown protocol", (value) => JSON.stringify({ ...value, publicationProtocolVersion: 2 })],
    ["string protocol", (value) => JSON.stringify({ ...value, publicationProtocolVersion: "1" })],
    ["missing digest", (value) => JSON.stringify({ ...value, artifacts: { "boot.js": value.artifacts["boot.js"] } })],
    ["invalid digest", (value) => JSON.stringify({ ...value, artifacts: { ...value.artifacts, "boot.js": { sha256: "not-a-hash" } } })],
    ["unexpected artifact", (value) => JSON.stringify({ ...value, artifacts: { ...value.artifacts, "../other.js": value.artifacts["boot.js"] } })]
  ];
  for (const [name, corrupt] of invalid) await t.test(name, async (child) => {
    const directory = await fixture(child);
    assert.equal(writeManifest(directory).status, 0);
    const value = JSON.parse(await readFile(join(directory, manifestName), "utf8"));
    await writeFile(join(directory, manifestName), corrupt(value));
    assertFailure(await probe(directory));
  });
});

test("manifest I/O errors and dangling symlinks do not become a legacy declaration", async (t) => {
  for (const kind of ["directory", "dangling symlink"] as const) await t.test(kind, async (child) => {
    const directory = await fixture(child);
    const manifest = join(directory, manifestName);
    if (kind === "directory") await mkdir(manifest);
    else await symlink(join(directory, "PRIVATE_MISSING_TARGET"), manifest);
    assertFailure(await probe(directory));
  });
});

test("empty, non-file and symlink bundles fail with or without a manifest", async (t) => {
  for (const hasManifest of [false, true]) for (const kind of ["empty", "directory", "symlink"] as const) {
    await t.test(`${hasManifest ? "V1" : "LEGACY"}: ${kind}`, async (child) => {
      const directory = await fixture(child);
      if (hasManifest) assert.equal(writeManifest(directory).status, 0);
      const artifact = join(directory, "ingest-worker.js");
      await rm(artifact);
      if (kind === "empty") await writeFile(artifact, "");
      else if (kind === "directory") await mkdir(artifact);
      else await symlink(join(directory, "boot.js"), artifact);
      assertFailure(await probe(directory));
    });
  }
});

test("read permission errors fail closed even when the manifest alone is unreadable", async (t) => {
  for (const unreadable of [manifestName, ...bundleNames]) await t.test(unreadable, async (child) => {
    const directory = await fixture(child);
    assert.equal(writeManifest(directory).status, 0);
    // Node's permission sandbox gives a real denied read even when tests run as root.
    const readable = [manifestName, ...bundleNames].filter((name) => name !== unreadable);
    const nodeArgs = ["--permission", ...readable.map((name) => `--allow-fs-read=${join(directory, name)}`)];
    assertFailure(await probe(directory, { nodeArgs }));
  });
  await t.test("legacy bundle unreadable", async (child) => {
    const directory = await fixture(child);
    assertFailure(await probe(directory, {
      nodeArgs: ["--permission", `--allow-fs-read=${join(directory, manifestName)}`, `--allow-fs-read=${join(directory, "boot.js")}`]
    }));
  });
});

test("stdin probe does not inspect env, import target modules or write files", async (t) => {
  const directory = await fixture(t);
  assert.equal(writeManifest(directory).status, 0);
  await writeFile(join(directory, "package.json"), "PRIVATE_INVALID_PACKAGE_JSON");
  const result = await probe(directory, {
    nodeArgs: ["--permission", `--allow-fs-read=${directory}`],
    sourcePrefix: `
const originalEnvironment = process.env;
process.env = new Proxy(originalEnvironment, {
  get(_target, name) {
    if (new Error().stack?.split("\\n")[2]?.includes("[eval1]")) throw new Error("PRIVATE_ENV_READ_" + String(name));
    return Reflect.get(originalEnvironment, name);
  }
});
`
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "V1\n");
  assert.equal(result.stderr, "");
});

test("writer rejects incomplete artifacts and removes stale attestation", async (t) => {
  const directory = await fixture(t);
  assert.equal(writeManifest(directory).status, 0);
  await rm(join(directory, "ingest-worker.js"));
  const result = writeManifest(directory);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "Publication protocol manifest generation failed.\n");
  await assert.rejects(readFile(join(directory, manifestName)), { code: "ENOENT" });
  assert.deepEqual(await readdir(directory), ["boot.js"]);
});

test("build invalidates stale proof and generates it only after every bundle succeeds", async (t) => {
  const directory = await fixture(t);
  const scripts = join(directory, "scripts");
  const library = join(directory, "src/lib");
  const bin = join(directory, "bin");
  const dist = join(directory, "dist");
  for (const path of [scripts, library, bin, dist]) await mkdir(path, { recursive: true });
  await copyFile(writerPath, join(scripts, "write-publication-protocol-manifest.mjs"));
  await copyFile(join(backend, "src/lib/research-ingestion-publication-protocol.ts"), join(library, "research-ingestion-publication-protocol.ts"));
  await symlink(process.execPath, join(bin, "node"));
  const compiler = join(bin, "tsc");
  const bundler = join(bin, "esbuild");
  await writeFile(compiler, "#!/bin/sh\nexit 0\n");
  await writeFile(bundler, `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --outfile=*)
      destination="\${arg#--outfile=}"
      if [ "$destination" = "$FAIL_BUNDLE" ]; then exit 42; fi
      printf 'throw new Error("BUNDLE_MUST_NOT_EXECUTE");\\n' > "$destination"
      ;;
  esac
done
`);
  await chmod(compiler, 0o755);
  await chmod(bundler, 0o755);
  const { scripts: packageScripts } = JSON.parse(await readFile(join(backend, "package.json"), "utf8"));
  const runBuild = (failBundle: string) => spawnSync("/bin/sh", ["-c", packageScripts.build], {
    cwd: directory, encoding: "utf8", timeout: 10_000,
    env: { PATH: bin, FAIL_BUNDLE: failBundle }
  });
  const successful = runBuild("");
  assert.equal(successful.status, 0, successful.stderr);
  assert.equal((await probe(dist)).stdout, "V1\n");
  const failed = runBuild("dist/configured-model-probe.js");
  assert.equal(failed.status, 42, failed.stderr);
  await assert.rejects(readFile(join(dist, manifestName)), { code: "ENOENT" });
  assert.equal((await probe(dist)).stdout, "LEGACY\n", "A failed rebuild must not retain its earlier V1 attestation");
});

test("probe requires exactly one artifact directory argument", async () => {
  const source = await readFile(probePath, "utf8");
  for (const args of [[], ["PRIVATE_PATH", "extra"]]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-", ...args], {
      input: source, encoding: "utf8", env: {}, timeout: 10_000
    });
    assertFailure(result);
  }
});
