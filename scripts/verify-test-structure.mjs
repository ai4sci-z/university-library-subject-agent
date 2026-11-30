import { execSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const requiredFiles = [
  "tests/README.md",
  "tests/测试策略与质量门禁.md",
  "tests/需求测试追踪矩阵.md",
  "tests/cases/test-cases.csv",
  "tests/templates/测试用例模板.md",
  "tests/unit/README.md",
  "tests/integration/README.md",
  "tests/e2e/README.md",
  "tests/acceptance/README.md",
  "tests/security/README.md",
  "tests/performance/README.md",
  "tests/ai-evaluation/README.md",
];

const missing = requiredFiles.filter((file) => !existsSync(resolve(root, file)));
if (missing.length > 0) {
  throw new Error(`测试体系缺少文件：\n${missing.join("\n")}`);
}

const csv = readFileSync(resolve(root, "tests/cases/test-cases.csv"), "utf8")
  .trim()
  .split(/\r?\n/);
const expectedHeader =
  "id,module,role,level,priority,requirement,automation,status,evidence";
if (csv[0] !== expectedHeader) {
  throw new Error("测试用例台账表头不符合项目规范");
}

const ids = csv.slice(1).map((line) => line.split(",", 1)[0]);
const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
if (duplicates.length > 0) {
  throw new Error(`测试用例 ID 重复：${[...new Set(duplicates)].join(", ")}`);
}

if (ids.length < 12) {
  throw new Error("核心测试用例少于 12 条，无法覆盖主要角色和模块");
}


// ── 真实测试资产核查：只查文档存在会形成假绿——测试全删了门禁照样过 ──
import { readdirSync } from "node:fs";
function listFiles(dir, suffix) {
  try { return readdirSync(resolve(root, dir)).filter((n) => n.endsWith(suffix)).map((n) => `${dir}/${n}`); }
  catch { return []; }
}
const unitTests = listFiles("backend/tests", ".test.ts");
if (unitTests.length < 3) throw new Error(`后端单元测试应至少 3 组，现有 ${unitTests.length}`);
const isolatedDatabaseUrl = "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test";
const databaseTestFiles = unitTests.filter((file) => readFileSync(resolve(root, file), "utf8").includes("subject_agent_test"));
const driftingDatabaseTests = databaseTestFiles.filter((file) => !readFileSync(resolve(root, file), "utf8").includes(isolatedDatabaseUrl));
if (driftingDatabaseTests.length > 0) {
  throw new Error(`数据库集成测试未绑定独立的 3307 测试实例：\n${driftingDatabaseTests.join("\n")}`);
}
const rootPackage = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
if (!String(rootPackage.scripts?.check ?? "").includes("test:backend:isolated")) {
  throw new Error("根质量门禁未执行独立 MySQL 集成测试");
}
// tmp- 与 _ 开头的是临时诊断用例（跑完即弃、允许含本机路径），不算正式套件；
// 但它们绝不允许进版本库——真正的规则是"临时文件不入库"，见下方 git 检查。
const isTemp = (f) => { const n = f.split("/").pop(); return n.startsWith("_") || n.startsWith("tmp-"); };
const e2eSpecs = listFiles("frontend/e2e", ".spec.ts").filter((f) => !isTemp(f));
if (e2eSpecs.length < 2) throw new Error(`正式 E2E 套件应至少 2 个，现有 ${e2eSpecs.length}`);
// 临时诊断用例不得被提交：它们含本机绝对路径、依赖临时环境，进了库就是给后来人埋雷
const trackedTemp = execSync("git ls-files frontend/e2e", { cwd: root, encoding: "utf8" })
  .split("\n").filter((f) => f && isTemp(f));
if (trackedTemp.length > 0) {
  throw new Error(`临时诊断用例被提交进版本库，请 git rm --cached 摘除：\n${trackedTemp.join("\n")}`);
}

for (const file of e2eSpecs) {
  const body = readFileSync(resolve(root, file), "utf8");
  if (body.includes("/private/tmp/")) throw new Error(`${file} 含本机临时路径，不可进正式套件`);
  if (!body.includes("expect(")) throw new Error(`${file} 没有任何断言，只打日志不算测试`);
}

console.log(`测试结构检查通过：${requiredFiles.length} 个规范文件，${ids.length} 条核心用例，${unitTests.length} 组单测，${e2eSpecs.length} 个正式 E2E。`);
