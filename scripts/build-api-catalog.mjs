import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootSourcePath = path.join(root, "backend/src/api/root.ts");
const outputPaths = [
  path.join(root, "docs/投标准备/响应证明材料/technical/api-catalog.csv"),
  path.join(root, "docs/投标准备/第五部分响应证明材料_逐项文件夹版_0915/2.25_SW-25_运行过程数据导出与系统对接/technical/api-catalog.csv")
];

function csv(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function lineNumber(text, property) {
  const escapedProperty = property.replace(/[.*+?^${}()|[\[\]\\]/gu, "\\$&");
  const expression = new RegExp(`\\b${escapedProperty}\\s*:`, "u");
  const lines = text.split(/\r?\n/u);
  const index = lines.findIndex((line) => expression.test(line));
  return index >= 0 ? index + 1 : 1;
}

function routerSources(rootText) {
  const imports = new Map();
  for (const match of rootText.matchAll(/import\s*\{\s*(\w+)\s*\}\s*from\s*["']\.\/([^"']+?)(?:\.js)?["']/gu)) {
    imports.set(match[1], `backend/src/api/${match[2]}.ts`);
  }
  const mounts = new Map();
  for (const match of rootText.matchAll(/^\s*(\w+)\s*:\s*(\w+)\s*,?\s*$/gmu)) mounts.set(match[1], match[2]);
  return new Map([...mounts.entries()].map(([name, variable]) => [name, imports.get(variable) ?? "backend/src/api/root.ts"]));
}

async function main() {
  const rootText = fs.readFileSync(rootSourcePath, "utf8");
  const sources = routerSources(rootText);
  const { appRouter } = await import(pathToFileURL(rootSourcePath).href);
  const rows = Object.entries(appRouter._def.procedures).map(([procedure, definition]) => {
    const [routerName, ...pathParts] = procedure.split(".");
    const source = sources.get(routerName) ?? "backend/src/api/root.ts";
    const sourceText = fs.existsSync(path.join(root, source)) ? fs.readFileSync(path.join(root, source), "utf8") : "";
    const leaf = pathParts.at(-1) ?? routerName;
    const access = definition._def.meta?.access ?? "unknown";
    const guard = access === "public" ? "publicProcedure" : `${access}Procedure`;
    return [procedure, definition._def.type, guard, source, lineNumber(sourceText, leaf),
      "当前冻结源码运行时叶接口清单；对象级权限仍需结合实现，不代表学校联调完成"];
  }).sort(([left], [right]) => left.localeCompare(right, "en"));
  const output = [
    "\uFEFF" + ["tRPC过程", "方式", "访问控制起点", "源码", "行号", "范围说明"].map(csv).join(","),
    ...rows.map((row) => row.map(csv).join(","))
  ].join("\n") + "\n";
  for (const outputPath of outputPaths) fs.writeFileSync(outputPath, output, "utf8");
  console.log(JSON.stringify({ procedureCount: rows.length, outputs: outputPaths.map((file) => path.relative(root, file)) }, null, 2));
}

function pathToFileURL(file) {
  return new URL(`file://${file.split(path.sep).map(encodeURIComponent).join("/")}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
