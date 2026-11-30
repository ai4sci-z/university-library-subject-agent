import { build } from "esbuild";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = path.join(backendRoot, "dist", "tools");

const entries = {
  migrate: path.join(backendRoot, "scripts", "migrate-runtime.ts"),
  seed: path.join(backendRoot, "src", "db", "seed.ts"),
  "journal-import": path.join(backendRoot, "scripts", "journal-import.ts"),
  "build-graph": path.join(backendRoot, "scripts", "build-graph.ts"),
  "llm-switch": path.join(backendRoot, "scripts", "llm-switch.ts"),
  "create-admin": path.join(backendRoot, "scripts", "create-admin.ts"),
  "cleanup-test-data": path.join(backendRoot, "scripts", "cleanup-test-data.ts"),
  "kb-import": path.join(backendRoot, "scripts", "kb-import.ts"),
  "model-acceptance": path.join(backendRoot, "scripts", "model-acceptance.ts"),
  "repair-local-acceptance-fixtures": path.join(backendRoot, "scripts", "repair-local-acceptance-fixtures.ts")
};

await rm(outputDirectory, { recursive: true, force: true });
await mkdir(outputDirectory, { recursive: true });

await build({
  absWorkingDir: path.resolve(backendRoot, ".."),
  entryPoints: entries,
  outdir: outputDirectory,
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  sourcemap: false,
  logLevel: "warning"
});

console.log(`Built ${Object.keys(entries).length} production tool entrypoints in ${outputDirectory}`);
