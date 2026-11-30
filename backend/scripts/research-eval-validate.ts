import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateResearchEvalDataset } from "../src/lib/research-eval-contract.js";

function readJsonLines(file: string): unknown[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line) as unknown;
      } catch (error) {
        throw new Error(`${file}:${index + 1} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
      }
    });
}

const root = resolve(import.meta.dirname, "..");
const manifestFile = resolve(root, "samples/eval/research-agent/manifest.json");
const casesFile = resolve(root, "samples/eval/research-agent/cases.jsonl");
const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as unknown;
const result = validateResearchEvalDataset(manifest, readJsonLines(casesFile));

console.log(`科研智能体评测契约有效：${result.cases.length} 条（${result.manifest.maturity}）`);
console.log(`能力覆盖：${result.coveredCapabilities.join(", ")}`);
console.log(`语料规模：${result.coveredScaleTiers.join(", ")}`);
if (result.manifest.maturity === "seed") {
  console.log(`注意：当前是种子契约，金标目标仍为 ${result.manifest.targetGoldCases.min}–${result.manifest.targetGoldCases.max} 条。`);
}
