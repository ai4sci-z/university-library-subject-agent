import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Supply this trusted source via stdin. Never import code from the target image.
const manifestName = "publication-protocol.json";
const bundleNames = ["boot.js", "ingest-worker.js"];

function readRegularFile(path, maximumBytes = Infinity) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > maximumBytes) throw new Error("Invalid artifact");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function hasExactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function probe(directory) {
  let manifestBytes;
  try {
    manifestBytes = readRegularFile(join(directory, manifestName), 65_536);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    for (const name of bundleNames) readRegularFile(join(directory, name));
    return "LEGACY";
  }
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (!hasExactKeys(manifest, ["schemaVersion", "publicationProtocolVersion", "artifacts"])
    || manifest.schemaVersion !== 1 || manifest.publicationProtocolVersion !== 1
    || !hasExactKeys(manifest.artifacts, bundleNames)) throw new Error("Invalid manifest");
  for (const name of bundleNames) {
    const artifact = manifest.artifacts[name];
    if (!hasExactKeys(artifact, ["sha256"]) || typeof artifact.sha256 !== "string"
      || !/^[0-9a-f]{64}$/.test(artifact.sha256)) throw new Error("Invalid digest");
    const actual = createHash("sha256").update(readRegularFile(join(directory, name))).digest("hex");
    if (actual !== artifact.sha256) throw new Error("Bundle mismatch");
  }
  return "V1";
}

try {
  if (process.argv.length !== 3 || !process.argv[2]) throw new Error("Missing artifact directory");
  process.stdout.write(`${probe(process.argv[2])}\n`);
} catch {
  process.stderr.write("Publication protocol probe failed.\n");
  process.exitCode = 1;
}
