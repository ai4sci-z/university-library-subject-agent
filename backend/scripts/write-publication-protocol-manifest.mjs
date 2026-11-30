import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RESEARCH_INGESTION_PUBLICATION_PROTOCOL_VERSION } from "../src/lib/research-ingestion-publication-protocol.ts";

const manifestName = "publication-protocol.json";
const bundleNames = ["boot.js", "ingest-worker.js"];

function removeIfPresent(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function bundleSha256(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) throw new Error("Invalid bundle");
    return createHash("sha256").update(readFileSync(fd)).digest("hex");
  } finally {
    closeSync(fd);
  }
}

try {
  const invalidate = process.argv[2] === "--invalidate";
  if (process.argv.length !== (invalidate ? 4 : 3)) throw new Error("Invalid arguments");
  const directory = process.argv[invalidate ? 3 : 2];
  if (!directory) throw new Error("Missing artifact directory");
  const destination = join(directory, manifestName);
  // Both build start and a failed direct generation must invalidate stale proof.
  removeIfPresent(destination);
  if (!invalidate) {
    if (RESEARCH_INGESTION_PUBLICATION_PROTOCOL_VERSION !== 1) throw new Error("Unsupported protocol");
    const artifacts = Object.fromEntries(bundleNames.map((name) => [name, { sha256: bundleSha256(join(directory, name)) }]));
    const manifest = { schemaVersion: 1, publicationProtocolVersion: RESEARCH_INGESTION_PUBLICATION_PROTOCOL_VERSION, artifacts };
    const temporary = join(directory, `${manifestName}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o644 });
      renameSync(temporary, destination);
    } finally {
      removeIfPresent(temporary);
    }
  }
} catch {
  process.stderr.write("Publication protocol manifest generation failed.\n");
  process.exitCode = 1;
}
