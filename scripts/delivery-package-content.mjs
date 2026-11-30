import fs from "node:fs";
import path from "node:path";

const rootFiles = new Set([
  ".dockerignore",
  ".gitignore",
  ".npmrc",
  "DEVELOPMENT.md",
  "README.md",
  "package.json",
  "package-lock.json",
  "学科学术资源引擎需求0915.docx"
]);

const sourcePrefixes = [
  ".github/",
  "backend/",
  "deploy/",
  "frontend/",
  "launchers/",
  "scripts/",
  "tests/"
];

const omittedScriptFiles = new Set([
  "frontend/scripts/verify-project.mjs",
  "scripts/build-delivery-package.mjs",
  "scripts/delivery-package-content.mjs",
  "scripts/build-tender-materials-package.mjs",
  "scripts/build-api-catalog.mjs",
  "scripts/prepare-tender-recipient.py",
  "scripts/tender-recipient-notes.json",
  "scripts/update-tender-response-docx.py",
  "scripts/scan-secrets.mjs",
  "scripts/verify-tender-materials.mjs",
  "scripts/verify-tender-materials.test.mjs",
  "scripts/verify-conventions.mjs",
  "scripts/verify-test-structure.mjs",
  "scripts/verify-sw11-candidate.mjs"
]);

const retainedTechnicalFiles = new Set([
  "api-catalog.csv",
  "dependency-licenses.csv",
  "journal-import-template.csv",
  "schema-fields.csv",
  "统计指标口径.csv",
  "角色权限矩阵.csv",
  "导出格式与范围.csv"
]);

export const recipientRelocations = Object.freeze([
  ["学科学术资源引擎需求0915.docx", "docs/reference/学科学术资源引擎需求0915.docx"],
  ["backend/tests/d02-source-ingestion-acceptance.integration.test.ts", "backend/tests/source-ingestion-acceptance.integration.test.ts"],
  ["backend/tests/d04-container-build-contract.test.ts", "backend/tests/container-build-contract.test.ts"],
  ...[...retainedTechnicalFiles].map((name) => [
    `docs/投标准备/响应证明材料/technical/${name}`,
    name === "api-catalog.csv" ? "docs/technical/api-catalog.csv" : `docs/technical/reference/${name}`
  ])
]);

function normalize(relativePath) {
  return relativePath.split(path.sep).join("/").replace(/^\.\//u, "");
}

export function isRecipientSourcePath(relativePath) {
  const normalized = normalize(relativePath);
  const parts = normalized.split("/");
  if (normalized === ".DS_Store" || normalized.endsWith("/.DS_Store")) return false;
  if (parts.some((part) => [".git", "node_modules", "dist", "coverage", "playwright-report", "test-results", ".runtime", ".release-state", "backups"].includes(part))) return false;
  if (/^\.env(?:\..+)?$/u.test(parts.at(-1) ?? "") && !/^\.env(?:\..+)?\.example$/u.test(parts.at(-1) ?? "")) return false;
  if (normalized.startsWith("qa/") || normalized === "qa") return false;
  if (normalized.startsWith("skills/") || normalized === "skills") return false;
  if (normalized.startsWith(".claude/") || normalized === ".claude") return false;
  if (normalized.startsWith("preview/") || normalized === "preview") return false;
  if (normalized === "tests/需求测试追踪矩阵.md") return false;
  if (normalized.startsWith("docs/")) return recipientRelocations.some(([source]) => source === normalized);
  if (omittedScriptFiles.has(normalized)) return false;
  if (normalized.startsWith("frontend/diagnostics/")) return false;
  if (normalized.startsWith("tests/reports/") && normalized !== "tests/reports/.gitkeep") return false;
  if (rootFiles.has(normalized)) return true;
  return sourcePrefixes.some((prefix) => normalized.startsWith(prefix));
}

function writeText(root, relativePath, content) {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${content.trimEnd()}\n`, "utf8");
}

export function relocateRecipientFiles(packageRoot) {
  for (const [sourcePath, destinationPath] of recipientRelocations) {
    const source = path.join(packageRoot, sourcePath);
    if (!fs.existsSync(source)) throw new Error(`接收方参考文件缺失：${sourcePath}`);
    const destination = path.join(packageRoot, destinationPath);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.renameSync(source, destination);
  }
}

const privateEndpointReplacements = [
  ["https://main.weiye.xyz/v1", "https://claude.example.invalid/v1"],
  ["https://aixlau.me/v1", "https://openai.example.invalid/v1"]
];

const recipientWordingReplacements = [
  ["主线程独占排期后设置", "在隔离测试环境设置"],
  ["D-01", "Integration"],
  ["D-02", "Source ingestion"],
  ["D-03", "Model acceptance"],
  ["D-04", "Container security"],
  ["甲方", "部署方"]
];

const recipientTextExtensions = new Set([
  "", ".cjs", ".conf", ".css", ".csv", ".html", ".js", ".json", ".jsx", ".mjs", ".md",
  ".py", ".sh", ".sql", ".svg", ".toml", ".ts", ".tsx", ".txt", ".xml", ".yaml", ".yml"
]);

function sanitizeRecipientPrivateDefaults(packageRoot) {
  const transformations = [];
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name).toLowerCase();
      const isEnvTemplate = entry.name.startsWith(".env") && entry.name.endsWith(".example");
      if (!recipientTextExtensions.has(extension) && entry.name !== "Dockerfile" && !isEnvTemplate) continue;
      const content = fs.readFileSync(absolute, "utf8");
      let sanitized = content;
      for (const [privateEndpoint, placeholder] of privateEndpointReplacements) {
        const occurrences = sanitized.split(privateEndpoint).length - 1;
        if (!occurrences) continue;
        sanitized = sanitized.replaceAll(privateEndpoint, placeholder);
        transformations.push({
          path: normalize(path.relative(packageRoot, absolute)),
          kind: "private-endpoint-placeholder",
          replacement: placeholder,
          occurrences
        });
      }
      for (const [internalWording, recipientWording] of recipientWordingReplacements) {
        const occurrences = sanitized.split(internalWording).length - 1;
        if (!occurrences) continue;
        sanitized = sanitized.replaceAll(internalWording, recipientWording);
        transformations.push({
          path: normalize(path.relative(packageRoot, absolute)),
          kind: "recipient-wording",
          replacement: recipientWording,
          occurrences
        });
      }
      if (sanitized !== content) fs.writeFileSync(absolute, sanitized, "utf8");
    }
  };
  visit(packageRoot);
  return transformations.sort((left, right) => left.path.localeCompare(right.path, "en")
    || left.replacement.localeCompare(right.replacement, "en"));
}

function normalizeRecipientDocumentation(packageRoot) {
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== ".md") continue;
      const content = fs.readFileSync(absolute, "utf8");
      const normalized = content
        .replaceAll("甲方", "部署方")
        .replaceAll("负责人", "维护人员")
        .replaceAll("当前自有 ECS", "目标服务器")
        .replaceAll("自有 ECS", "目标服务器")
        .replaceAll("../qa/QA-REPORT.md", "docs/delivery/acceptance.md")
        .replaceAll("qa/QA-REPORT.md", "docs/delivery/acceptance.md")
        .replaceAll("qa/evidence/", "目标环境验收证据目录/")
        .replaceAll("docs/03-开发与架构/课堂并发本地验收.md", "docs/delivery/acceptance.md")
        .replaceAll("docs/03-开发与架构/备份恢复与隔离演练.md", "docs/delivery/deployment.md");
      if (normalized !== content) fs.writeFileSync(absolute, normalized, "utf8");
    }
  };
  visit(packageRoot);
}

export function normalizeRecipientConfiguration(packageRoot) {
  const packageJsonPath = path.join(packageRoot, "package.json");
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  const codeCheck = "npm run test:secret-scan && npm run verify:conventions && npm run verify:tests && npm run check --workspace library-subject-agent-api && npm run build --workspace library-subject-agent && npm run verify:secrets";
  packageJson.scripts = {
    ...packageJson.scripts,
    "check:code": codeCheck,
    "verify:secrets": "node scripts/recipient-check.mjs --secrets",
    "verify:tests": "node scripts/recipient-check.mjs --tests",
    "verify:conventions": "node scripts/recipient-check.mjs --structure",
    check: "npm run check:code"
  };
  for (const scriptName of [
    "delivery:build",
    "tender:build",
    "materials:api-catalog",
    "verify:sw11-candidate",
    "verify:tender-materials"
  ]) delete packageJson.scripts[scriptName];
  packageJson.scripts["test:source-ingestion:local"] = "node scripts/run-isolated-backend-tests.mjs source-ingestion-acceptance.integration.test.ts";
  delete packageJson.scripts["test:d02:local"];
  packageJson.description = "高校图书馆学科智能体平台的可部署、可维护源码工程";
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, "utf8");

  const frontendPackagePath = path.join(packageRoot, "frontend/package.json");
  const frontendPackage = JSON.parse(fs.readFileSync(frontendPackagePath, "utf8"));
  frontendPackage.scripts.verify = "node ../scripts/recipient-check.mjs --structure";
  fs.writeFileSync(frontendPackagePath, `${JSON.stringify(frontendPackage, null, 2)}\n`, "utf8");

  const workflow = path.join(packageRoot, ".github/workflows/ci.yml");
  if (fs.existsSync(workflow)) {
    fs.writeFileSync(workflow, fs.readFileSync(workflow, "utf8").replaceAll("npm run check\n", "npm run check:code\n"), "utf8");
  }
  const transformations = sanitizeRecipientPrivateDefaults(packageRoot);
  normalizeRecipientDocumentation(packageRoot);
  return transformations;
}

function rootReadme({ shortCommit, migrationCount }) {
  return `# 高校图书馆学科智能体平台

这是一个可独立安装、部署、运行、维护和二次开发的高校图书馆学科智能体平台工程。系统由 React 前端、Hono/tRPC 后端、MySQL 数据库、Docker Compose 部署配置和后台任务 worker 组成。

本包的源码版本标识为 \`${shortCommit}\`，完整提交号和文件校验值见 \`MANIFEST.json\` 与 \`SHA256SUMS\`。

## 快速开始

### 环境要求

- Node.js \`>=24.0.0\`（与根目录 \`package.json\` 的 engines 一致）
- npm \`>=11.0.0\`，建议使用声明的 \`npm@11.16.0\`
- Docker Engine 与 Docker Compose 插件
- 本地开发使用 MySQL 8.0；也可以使用部署编排提供的 MySQL 容器

### 安装与初始化

\`\`\`bash
npm ci
cp backend/.env.example backend/.env
npm run db:up
npm run db:migrate
\`\`\`

以下为可选的本地开发演示数据与测试账号初始化；共享或生产数据库禁止执行：

\`\`\`bash
npm run db:seed
npm --workspace library-subject-agent-api run test-accounts:bootstrap
\`\`\`

需要完整演示数据时，可执行：

\`\`\`bash
npm run demo:seed-local
\`\`\`

演示数据为可重复生成的本地数据，不包含生产凭据或个人隐私数据。

### 启动开发服务

分别启动后端和前端：

\`\`\`bash
npm run dev:backend
npm run dev:frontend
\`\`\`

- 前端：\`http://127.0.0.1:5173\`
- 后端健康检查：\`http://127.0.0.1:8787/health\`
- 数据库健康检查：\`http://127.0.0.1:8787/health/database\`

图谱更新和科研索引任务可按需启动：

\`\`\`bash
npm run worker:graph-updates:dev
npm run worker:research-index:dev
\`\`\`

## 本地演示账号

| 身份 | 用户名 | 密码 |
| --- | --- | --- |
| 普通用户 | \`user\` | \`121212\` |
| 专家 | \`expert\` | \`121212\` |
| 管理员 | \`admin\` | \`121212\` |

以上账号仅在显式执行本地测试账号初始化后可用。生产环境不执行 seed、demo:seed-local 或 test-accounts:bootstrap；正式管理员使用独立账号和强密码创建，不保留演示账号。

## 构建与检查

\`\`\`bash
npm run build
npm run check
\`\`\`

\`npm run check\` 是源码包中的代码检查入口，包含密钥扫描、交付包结构检查、后端构建与数据库结构检查、前端构建。需要 Docker、MySQL 或浏览器的集成测试与 E2E 测试单独执行。

完整测试命令：

\`\`\`bash
npm run verify:tests
npm run test:backend:isolated
npm run test:e2e
\`\`\`

\`npm run test:compatibility\` 的完整运行依赖 Git、有效 HEAD 和干净工作区；无 \`.git\` 的源码 ZIP 需先初始化并提交接收方基线，具体命令及隔离环境要求见 [测试说明](tests/README.md)。

## 生产部署

部署所需的 Dockerfile、Compose、Nginx、迁移、备份和回滚脚本位于 \`deploy/\`。先准备目标环境配置：

\`\`\`bash
cp deploy/.env.production.example deploy/.env.production
chmod 600 deploy/.env.production
# 按 docs/delivery/configuration.md 填写目标环境配置
\`\`\`

按 [部署说明](docs/delivery/deployment.md) 执行正式部署、独立管理员创建和发布校验。一键部署不创建演示账号或演示内容；模型配置使用内置默认值，并由管理端保存或模型切换按需写入。

真实密钥、数据库密码、证书和目标域名只写入目标环境的受控配置，不进入源码包，也不注入前端构建产物。

## 文档入口

- [交付清单与签收项](交付清单.md)
- [接收方文档总览](docs/delivery/README.md)
- [安装与运行](docs/delivery/installation.md)
- [配置说明](docs/delivery/configuration.md)
- [部署、备份与回滚](docs/delivery/deployment.md)
- [开发指南](docs/delivery/development.md)
- [接口集成](docs/delivery/integration.md)
- [验收清单](docs/delivery/acceptance.md)
- [已验证测试摘要](docs/delivery/test-summary.md)
- [系统架构](docs/technical/architecture.md)
- [数据库与迁移](docs/technical/database.md)
- [环境变量](docs/technical/configuration-reference.md)
- [API 目录](docs/technical/api-catalog.csv)
- [采购技术要求参考文件](docs/reference/学科学术资源引擎需求0915.docx)

## 交付边界

本包包含运行所需的源码、锁定依赖、数据库迁移、部署文件、测试代码、配置模板和维护文档。安装依赖、目标环境密钥、域名证书、学校认证参数、外部模型服务和业务数据由部署环境分别配置。

源码包不包含 \`.env\`、数据库运行卷、\`node_modules\`、构建产物、登录态、日志、私有测试证据或 Git 历史。`;
}

function developmentGuide({ migrationCount }) {
  return `# 开发指南

## 工程分层

| 目录 | 用途 |
| --- | --- |
| \`frontend/\` | React 用户端、专家端和管理端 |
| \`backend/\` | Hono、tRPC、Drizzle、认证、业务 API 和 worker |
| \`backend/drizzle/\` | 按顺序执行的 MySQL 迁移脚本 |
| \`deploy/\` | 生产 Dockerfile、Compose、Nginx、备份和发布脚本 |
| \`scripts/\` | 工程检查、密钥扫描和隔离测试工具 |
| \`tests/\` | 需求追踪、测试策略和测试模板 |
| \`docs/\` | 接收方运行文档、技术参考和需求参考文件 |

## 日常开发

1. 使用功能分支进行修改。
2. 先补充或更新对应测试，再修改实现。
3. 数据库结构变化必须修改 \`backend/src/db/schema.ts\`，然后生成新的 Drizzle 迁移；不要在部署环境使用 \`db:push\`。
4. 前端和后端接口变更同时更新接口目录或集成说明。
5. 提交前运行 \`npm run check\`，并确认工作区没有真实环境文件、日志和数据库文件。

## 数据库迁移

当前源码包含 ${migrationCount} 个顺序迁移文件。标准流程：

\`\`\`bash
cd backend
npm run db:generate
npm run db:check
cd ..
npm run db:migrate
\`\`\`

生产迁移由部署编排中的迁移服务执行。每次迁移前先按 [部署文档](deployment.md) 创建备份，并保存发布标识。

## 模型与外部服务

模型服务通过服务端环境变量和固定模型注册表接入，前端不能提交任意 URL 或密钥。支持 OpenAI 兼容的聊天接口；模型、嵌入、联网检索、OAuth/OIDC 和运行数据对接均可在目标环境配置。密钥只在服务端运行时读取。

## 测试分层

- 后端单元和集成测试：\`npm --workspace library-subject-agent-api test\`
- 前端工程检查：\`npm --workspace library-subject-agent run check\`
- 代码包总检查：\`npm run check\`
- 浏览器 E2E：\`npm run test:e2e\`
- 移动端检查：\`npm run test:mobile\`

需要数据库的测试使用隔离数据库配置，不要清空共享开发库。

## 版本与发布

发布必须绑定一个完整 40 位 Git commit。源码包中的 \`MANIFEST.json\` 保存构建所依据的提交号；目标服务器发布时通过 \`DEPLOY_SOURCE_COMMIT\` 传入该值。应用镜像、worker、迁移和回滚证据必须属于同一版本。`;
}

function deliveryIndex() {
  return `# 接收方文档总览

本目录面向部署人员、维护人员、开发人员和验收人员。文档描述可执行步骤，不包含开发过程记录或内部任务讨论。

## 建议阅读顺序

1. [交付清单](../../交付清单.md)：核对版本、内容、排除项和签收字段。
2. [安装与运行](installation.md)：在本地或测试环境启动系统。
3. [配置说明](configuration.md)：填写数据库、认证、模型和外部服务配置。
4. [部署、备份与回滚](deployment.md)：执行正式部署和版本回退。
5. [开发指南](development.md)：修改业务代码、迁移和测试。
6. [接口集成](integration.md)：对接认证、模型和其他校内系统。
7. [验收清单](acceptance.md)：按功能、数据、部署和安全维度验收。
8. [已验证测试摘要](test-summary.md)：核对已验证版本、检查结果和测试边界。

## 文档与源码对应关系

- 系统架构：\`docs/technical/architecture.md\`
- 数据库与迁移：\`docs/technical/database.md\`
- 配置项参考：\`docs/technical/configuration-reference.md\`
- API 过程目录：\`docs/technical/api-catalog.csv\`
- 数据字段与导出格式：\`docs/technical/reference/\`
- 采购技术要求参考：\`docs/reference/学科学术资源引擎需求0915.docx\`

## 安全原则

真实密钥和生产数据只存在于目标环境的受控存储中。不要把环境文件、数据库备份、用户数据、证书私钥或日志上传到代码仓库或前端静态目录。`;
}

function installationGuide() {
  return `# 安装与运行

## 1. 准备运行环境

安装 Node.js \`>=24.0.0\`、npm \`>=11.0.0\`、Docker Engine 和 Docker Compose。生产服务器只需要 Docker 及 Compose；本地开发还需要 Node.js。

生产镜像已声明 Python 3、LibreOffice Writer、Poppler、fontconfig 和 Noto CJK 中文字体。若不使用容器而直接运行 Word、PDF 或代码检查 worker，宿主机也必须提供这些命令；浏览器 E2E 另需执行 \'npx playwright install\' 安装目标浏览器。

## 2. 安装依赖

在项目根目录执行：

\`\`\`bash
npm ci
\`\`\`

锁定文件是根目录的 \`package-lock.json\`，不要在没有评估的情况下删除或重新生成。

## 3. 初始化本地数据库

\`\`\`bash
cp backend/.env.example backend/.env
npm run db:up
npm run db:migrate
\`\`\`

仅本地开发需要演示数据或测试账号时，才执行以下可选步骤；生产环境禁止执行：

\`\`\`bash
npm run db:seed
npm --workspace library-subject-agent-api run test-accounts:bootstrap
\`\`\`

大规模本地演示数据使用：

\`\`\`bash
npm run demo:seed-local
\`\`\`

数据库结构由 Drizzle 迁移管理，数据卷位于 Docker 管理范围内。删除数据卷会丢失本地数据库，操作前应先备份。

## 4. 启动服务

\`\`\`bash
npm run dev:backend
npm run dev:frontend
\`\`\`

后端默认监听 8787，前端默认监听 5173。浏览器打开前端地址即可使用。

## 5. 停止服务

开发数据库：

\`\`\`bash
npm run mysql:down --workspace=library-subject-agent-api
\`\`\`

生产环境使用部署文档中的 Compose 命令，不要直接删除带有业务数据的卷。

## 6. 常见问题

- 数据库连接失败：确认 Docker MySQL 已健康运行，并检查 \`backend/.env\` 的连接串。
- 页面无法调用 API：确认后端健康检查通过，并核对 \`VITE_API_URL\`。
- 模型不可用：检查服务端模型变量和管理端模型配置，不要把密钥写入前端变量。
- 迁移失败：保留日志和备份标识，先停止发布，再按回滚文档处理。`;
}

function configurationGuide() {
  return `# 配置说明

## 配置文件

| 文件 | 用途 |
| --- | --- |
| \`backend/.env\` | 本地后端和 worker 配置 |
| \`frontend/.env.example\` | 前端构建配置模板 |
| \`deploy/.env.production\` | 生产 Compose 配置 |
| \`deploy/.env.production.example\` | 生产配置模板 |

真实配置文件不应提交到 Git，生产配置文件权限建议为 600。

## 必要配置

生产环境至少需要填写：

- \`PUBLIC_ORIGIN\`：对外访问地址；
- \`MYSQL_ROOT_PASSWORD\` 和 \`MYSQL_APP_PASSWORD\`：数据库密码；
- \`JWT_SECRET\`：登录令牌签名密钥；
- 模型服务所需的服务端地址、模型名和 API key（使用 AI 功能时）。

部署脚本会为部分随机密钥生成安全初值；变更配置后必须按部署文档重建相应容器。

## 模型服务

系统使用服务端模型注册表对接模型服务。可配置 OpenAI 兼容的聊天服务、嵌入服务和联网搜索服务。下列配置只注入后端或指定 worker：

\`\`\`dotenv
CUSTOM_LLM_BASE_URL=https://api.example.invalid/v1
CUSTOM_LLM_MODEL=your-model-id
CUSTOM_LLM_API_KEY=<server-only-secret>
\`\`\`

示例值不可直接用于生产。前端构建产物不应包含任何 API key、数据库连接串或私有端点。

Claude/OpenAI 通道中的 \`*.example.invalid\` 是不可访问的端点占位值，必须显式配置服务地址后才能使用。模型标识保留源码原值，是否支持该模型由目标服务决定；端点替换文件和次数见 \`MANIFEST.json\` 的 \`recipientTransformations\`。

## 认证与对接

OAuth/OIDC 由 \`OAUTH_*\` 变量配置；运行过程数据对接由 \`RUNTIME_INTEGRATION_*\` 变量配置；目标地址和认证令牌只由服务端读取。详细字段见 \`backend/.env.example\` 和 [接口集成](integration.md)。

## 生效方式

- 修改本地后端变量：重启后端进程。
- 修改生产后端变量：使用 Compose \`up -d\` 重建相关服务。
- 修改 \`VITE_*\`：重新构建前端镜像，单纯重启容器不会更新静态文件。`;
}

function deploymentGuide() {
  return `# 部署、备份与回滚

## 首次生产部署

\`deploy/一键部署.sh\` 在 \`production-real\` 和 \`customer\` 档位均不运行开发种子或测试账号初始化，不创建默认账号。\`production-real\` 按现有流程导入可核验期刊，\`customer\` 使用 \`deploy/import\` 中的授权清单；正式管理员通过显式凭据单独创建。

1. 将项目目录放到目标服务器。
2. 复制 \`deploy/.env.production.example\` 为 \`deploy/.env.production\`，填写目标环境值并设置权限 600。
3. 确认 Docker 与 Compose 可用。
4. 从 \`MANIFEST.json\` 读取 40 位 \`sourceCommit\`，传给发布脚本。
5. 执行部署和独立发布校验：

\`\`\`bash
SOURCE_COMMIT="$(sed -n 's/.*\"sourceCommit\": \"\\([0-9a-f]\\{40\\}\\)\".*/\\1/p' MANIFEST.json)"
DEPLOY_SOURCE_COMMIT="$SOURCE_COMMIT" bash deploy/一键部署.sh
DEPLOY_SOURCE_COMMIT="$SOURCE_COMMIT" bash deploy/verify-release.sh
\`\`\`

部署脚本负责构建镜像、重建迁移服务、执行迁移、导入期刊、初始化图谱、备份、启动应用和检查健康状态。服务端口、域名和密钥均由环境文件决定。模型配置读取有内置默认值，模型切换或管理端保存会按需写入配置，不需要运行开发种子。

## 创建正式管理员

部署成功后，在项目根目录的 Bash 中执行。使用独立账号和密码管理器生成的强密码（建议至少 20 位）；密码通过隐藏输入和临时子 shell 环境传递，不写入命令字面量或环境文件。工具会创建账号或重设同名账号，已有正式管理员时无需重复执行。

\`\`\`bash
(
  set +x
  set -e
  read -r -p '正式管理员账号: ' ADMIN_USER
  read -r -s -p '正式管理员强密码: ' ADMIN_PASSWORD
  printf '\\n'
  export ADMIN_USER ADMIN_PASSWORD
  docker compose -f deploy/docker-compose.production.yml \\
    -f deploy/.release-state/container-security/release-images.json \\
    --env-file deploy/.env.production run --rm --no-deps \\
    -e ADMIN_USER -e ADMIN_PASSWORD --entrypoint node ops \\
    backend/dist/tools/create-admin.js
)
\`\`\`

使用与部署相同的 Compose 项目名和环境文件；若发布状态目录自定义，调整 \`release-images.json\` 路径。该文件由镜像安全门生成，使管理员工具使用已验证的发布镜像。登录确认角色正确后再开放业务入口。

升级不自动删除既有账号。旧环境曾运行开发种子时，先备份并使用 \`cleanup-test-data.js\` 预览清理范围；核对正式账号不在范围内，再人工确认清理，不能把本次不创建默认账号视为旧账号已清除。

## 更新发布

1. 备份数据库和对象存储。
2. 固定待发布版本，并核对源码、迁移头和镜像构建参数。
3. 使用同一 \`DEPLOY_SOURCE_COMMIT\` 执行经审定的发布流程，不在生产库运行 seed 或测试账号 bootstrap。
4. 检查入口页面、数据库健康、登录、核心读写流程和 worker 状态。
5. 保存发布标识、备份标识和校验结果。

## 状态、日志与启停

以下命令在项目根目录的 Bash 中执行，沿用部署时的 Compose 项目名、环境文件和镜像配置；自定义路径或项目名时相应调整函数。\`stop\` 保留容器和数据卷，\`start\` 恢复已有容器；\`restart\` 只重启进程，不加载新环境变量。

\`\`\`bash
compose() {
  docker compose -f deploy/docker-compose.production.yml \\
    --env-file deploy/.env.production "$@"
}
compose ps -a
compose logs --tail 100 backend frontend
compose logs --tail 100 ingestion-worker index-worker
compose stop
compose start
compose restart backend frontend
\`\`\`

上述启停命令按需单独使用。若启用了定时备份，整套停启使用 \`compose --profile backup stop\` / \`compose --profile backup start\`。配置或镜像变更需按发布流程重建并校验，勿用重启代替发布；不要执行 \`down -v\` 删除业务卷。

## 备份与恢复

沿用上面的 \`compose\` 函数，手动创建完整备份、检查状态并校验最近成功批次：

\`\`\`bash
compose --profile backup run --rm --no-deps --entrypoint sh backup /usr/local/bin/backup.sh
compose --profile backup run --rm --no-deps --entrypoint sh backup /usr/local/bin/backup-status.sh --check
BACKUP_MANIFEST="$(compose --profile backup run --rm --no-deps --entrypoint sh backup /usr/local/bin/backup-status.sh | sed -n 's/^last_success_manifest_file=//p')"
compose --profile backup run --rm --no-deps --entrypoint sh backup \\
  /usr/local/bin/restore.sh "/backups/$BACKUP_MANIFEST" --verify-only
# 可选：启用定时备份
compose --profile backup up -d --no-deps backup
\`\`\`

MySQL 必须已健康运行。备份位于 Compose 的 \`backup-data\` 卷，完整批次包含 manifest、SQL、对象、配置和引用清单；其中包含敏感配置，应受控保存并复制到独立存储。状态检查不替代恢复验证。

恢复时先将同批文件完整复制到隔离 Linux 主机，保留同目录相对文件名。主机需要 MySQL 客户端、\`sha256sum\`、GNU tar/gzip 及本项目完整 \`deploy/\` 脚本目录。提前创建空数据库；目标 MySQL 管理账号需有导入权限。下面的恢复只写入所指定的空库和新建目录：

\`\`\`bash
read -r -p '备份 manifest 绝对路径: ' BACKUP_MANIFEST_PATH
read -r -p '隔离 MySQL 地址: ' MYSQL_HOST
read -r -p '隔离空数据库名称: ' MYSQL_DATABASE
read -r -s -p '隔离 MySQL 管理密码: ' MYSQL_ROOT_PASSWORD
printf '\\n'
export MYSQL_HOST MYSQL_DATABASE MYSQL_ROOT_PASSWORD
export MYSQL_PORT=3306 MYSQL_USER=root
RESTORE_ROOT="$(mktemp -d /tmp/subject-agent-recovery.XXXXXXXX)"
mkdir "$RESTORE_ROOT/objects" "$RESTORE_ROOT/config"
export RESTORE_OBJECT_DIR="$RESTORE_ROOT/objects"
export RESTORE_CONFIG_DIR="$RESTORE_ROOT/config"
export RESTORE_CONFIRM_DATABASE="$MYSQL_DATABASE"
export RESTORE_OBJECT_UID="$(id -u)" RESTORE_OBJECT_GID="$(id -g)"
sh deploy/restore.sh "$BACKUP_MANIFEST_PATH" --verify-only && \\
  sh deploy/restore.sh "$BACKUP_MANIFEST_PATH" --restore
unset MYSQL_ROOT_PASSWORD
\`\`\`

按实际连接调整端口或管理账号。成功结果在 \`$RESTORE_CONFIG_DIR/restore-result.manifest\`；核对对象引用、迁移账本和业务冒烟后，再审定切换方案。恢复配置可能指向原环境，不直接加载启动；对象目录投入容器前按运行 UID/GID 设置属主。失败时保留隔离目标及结果用于诊断，不手工删除恢复保护标记继续导入。


## 回滚

应用镜像回滚和数据库恢复是两个不同动作。发布失败时先按照脚本输出保留失败现场和备份，再使用受控的旧版本镜像或备份恢复；如果迁移已改变数据库结构，不要只回退应用镜像。回滚后重新运行 \`verify-release.sh\`。

## 暴露面

只对外暴露 Nginx 入口。MySQL、Redis、检索服务和后端内部端口应保持在 Compose 私有网络中。正式环境建议使用 HTTPS，并配置域名、证书、日志、监控和备份告警。`;
}

function developmentDeliveryGuide() {
  return `# 接手开发说明

## 修改业务功能

前端页面和组件在 \`frontend/src\`；API 路由在 \`backend/src/api\`；共享业务逻辑在 \`backend/src/lib\`；数据库定义在 \`backend/src/db/schema.ts\`。前端不得直接访问数据库，后端输入应经过 Zod 校验，权限判断以服务端为准。

## 增加数据库字段或表

1. 修改 Schema。
2. 运行 \`npm --workspace library-subject-agent-api run db:generate\`。
3. 检查生成 SQL 和迁移快照。
4. 在隔离数据库执行迁移并补充测试。
5. 将迁移、代码和文档放在同一提交中。

生产环境禁止使用 \`db:push\` 替代迁移。

## 增加 API

在对应的 router 文件增加过程，补齐输入校验、认证级别、对象归属校验、错误码和测试。同步更新 \`docs/technical/api-catalog.csv\`，并在接口集成文档中记录外部调用约束。

## 前端改动

先在目标桌面和移动视口检查布局，再运行前端构建和相关 Playwright 用例。涉及登录、权限、上传、导出、模型调用或管理端的改动，应同时运行对应后端测试。

## 提交前检查

\`\`\`bash
npm run check
npm run build
\`\`\`

不要提交环境文件、密钥、个人数据、数据库文件、日志、构建目录或浏览器登录态。\`git diff --stat\` 和 \`git status --short\` 是提交前的最低检查。`;
}

function integrationGuide() {
  return `# 接口集成说明

## 基础地址

- tRPC：部署后由同域 Nginx 暴露在 \`/trpc\`。
- 健康检查：\`/health\`、\`/health/database\` 和 \`/api-health/ready\`。
- 文件接口：科研文献、Word 和图片接口由 Nginx 转发到后端并执行服务端鉴权。

完整的 tRPC 过程目录见 [api-catalog.csv](../technical/api-catalog.csv)。具体输入输出以 \`backend/src/api/\` 和 Zod schema 为准。

## 请求与响应示例

查询公开帮助列表（单次 GET，不使用 batch；本地后端示例）。当前 tRPC 未配置自定义 transformer，\`input\` 直接传 JSON 对象，不包裹 \`json\` 或批次编号：

\`\`\`bash
curl --fail-with-body --get 'http://127.0.0.1:8787/trpc/faqs.list' \\
  --data-urlencode 'input={"page":1,"pageSize":10}'
\`\`\`

数据库尚无已发布帮助条目时，HTTP 200 响应为：

\`\`\`json
{"result":{"data":{"items":[],"page":1,"pageSize":10,"total":0}}}
\`\`\`

已有条目时 \`items\` 和 \`total\` 按实际数据返回；分页参数由 \`backend/src/api/shared.ts\` 校验。生产调用替换为目标 HTTPS 同域地址。公开过程无需登录；受保护过程使用本地登录返回的令牌（\`Authorization: Bearer <token>\`）或同域 OAuth 会话 cookie，并仍受角色与对象归属校验。参数或鉴权错误返回 tRPC 的 \`error\` 信封，不按成功结果处理。

## OpenAI 兼容模型

模型服务至少需要提供兼容的聊天接口。地址、模型名和密钥写入服务端配置；浏览器不能传入任意外部地址。流式响应必须保持 SSE 数据格式和连接超时约束。

## OAuth/OIDC

配置授权地址、令牌地址、用户信息地址、客户端标识、客户端密钥和回调地址。系统使用 state、PKCE 和 HttpOnly 会话；回调地址必须与认证服务登记值完全一致。

## 运行数据导出

运行过程数据通过服务端导出接口生成标准 JSON/CSV 数据，目标系统地址和字段映射由 \`RUNTIME_INTEGRATION_*\` 配置。未配置目标地址时可以使用 dry-run 查看请求信封，不会向外部系统发送数据。目标系统联调时应先确认字段字典、认证方式、超时、重试和幂等键。

## 数据导入

公开期刊和资源可以通过 CSV 模板或受支持的元数据导入脚本接入。导入前应确认来源授权、字段映射、重复记录策略和错误报告格式；导入脚本应在隔离数据库先运行。`;
}

function acceptanceGuide() {
  return `# 验收清单

## 环境与版本

- [ ] 记录完整源码提交号、镜像标识和迁移头。
- [ ] 目标域名、HTTPS、端口和 DNS 已确认。
- [ ] 生产环境密钥不在代码、镜像层、浏览器资源或日志中。
- [ ] 未向生产库运行开发 seed、演示数据或测试账号 bootstrap；正式管理员使用独立强密码，未保留默认账号。

## 数据库

- [ ] 全新数据卷可以完成迁移。
- [ ] 迁移账本与源码 SQL 文件数量及哈希一致。
- [ ] 备份可以在隔离环境恢复。
- [ ] 应用运行账号只拥有运行所需权限。

## 功能

- [ ] 游客可以访问公开页面和公开资源。
- [ ] 普通用户可以注册、登录、收藏、报名、反馈和查看个人数据。
- [ ] 专家只能处理归属于本人的咨询和资料。
- [ ] 管理员可以完成内容、用户、权限、统计和配置管理。
- [ ] 资源检索、期刊导航、活动、前沿、知识图谱和科研工作区页面可用。
- [ ] 导出接口输出格式、权限和字段映射符合约定。

## 部署与运行

- [ ] Nginx、后端、数据库、缓存和 worker 状态健康。
- [ ] 首页及版本化静态资源可访问。
- [ ] SSE、文件上传和下载经过入口代理测试。
- [ ] 备份、日志、监控和回滚流程已演练。
- [ ] 模型、认证和外部系统接口完成目标环境联调。

每一项验收记录应保存版本号、环境、执行时间、用例、结果和必要的脱敏证据。`;
}

function testSummary() {
  return `# 已验证测试摘要

验证日期：2026-10-08。应用源码基准：\`3a34848ae79dfc88e21fe17029347287d4f464bb\`。以下是该版本的已完成验证记录，不表示接收方环境或后续版本已自动通过。

| 项目 | 已验证结果 |
| --- | --- |
| 工程检查 | \`npm run check\` 退出码 0 |
| 后端测试 | 共 2386 项，2385 通过、0 失败、1 项可选 Redis 测试跳过 |
| 静态与结构检查 | 后端 139、前端 206、工程约定 71、材料检查 11 项通过 |
| 浏览器 | 5 种引擎/通道，共 10/10 通过；运行标识 \`run-ylaIww\` |
| 全新数据库 | 62 个迁移通过；旧库升级限制见 [数据库与迁移](../technical/database.md) |

浏览器记录不构成正式 Safari 验收证明；Safari 仍需在指定 macOS/iOS 与真实 Safari 环境单独验收。可选 Redis 跳过项不计为通过。

代码覆盖率未测量，不提供行、分支或函数覆盖率百分比；测试通过数量不等同于覆盖率。

源码包的根目录与前端检查入口已适配接收方目录结构，历史检查数量不等同于本包检查数量。交付包版本以 \`MANIFEST.json\` 为准；接收方按 [验收清单](acceptance.md) 复核安装、迁移、模型及外部系统配置，并保存自己的验证结果。`;
}

function architectureGuide() {
  return `# 系统架构

\`\`\`text
浏览器
  │ HTTPS / 同域请求
  ▼
Nginx 静态资源与反向代理
  ▼
Hono + tRPC API ── worker 进程
  │
  ├── Drizzle ORM ── MySQL 8.0
  ├── Redis（可选的跨实例限流与租约）
  ├── OpenAI 兼容模型服务
  ├── 向量服务或 MySQL 向量数据
  └── SearXNG 兼容联网检索
\`\`\`

前端只调用后端接口。后端统一执行输入校验、认证、角色权限、数据访问和外部服务调用。worker 负责图谱更新、科研摄取、索引、摘要、Word、图片和评测等异步任务。

生产编排将数据库、缓存、检索、应用和 worker 放在私有网络；只有 Nginx 对外提供入口。每个服务的镜像、环境变量和持久卷定义见 \`deploy/docker-compose.production.yml\`。

主要代码入口：

- API：\`backend/src/index.ts\`、\`backend/src/api/root.ts\`
- 数据库：\`backend/src/db/schema.ts\`、\`backend/drizzle/\`
- 前端路由：\`frontend/src/app/router.tsx\`
- 认证：\`backend/src/api/auth.ts\`、\`backend/src/api/local-auth.ts\`、\`backend/src/oauth.ts\`
- 模型适配：\`backend/src/lib/llm.ts\`、\`backend/src/lib/model-registry.ts\`
`;
}

function databaseGuide({ migrationCount }) {
  return `# 数据库与迁移

数据库使用 MySQL 8.0，访问层使用 Drizzle ORM。Schema 位于 \`backend/src/db/schema.ts\`，SQL 迁移位于 \`backend/drizzle/\`，迁移快照和账本位于 \`backend/drizzle/meta/\`。当前源码包含 ${migrationCount} 个顺序迁移。

## 字符集、排序规则与时区

生产 Compose、\`deploy/mysql.Dockerfile\` 和初始迁移未显式覆盖服务器字符集/排序规则；MySQL 8.0 上游默认值为 \`utf8mb4\` / \`utf8mb4_0900_ai_ci\`，新建库表继承服务器/数据库默认值。既有数据卷或自定义镜像可能不同，不能据此宣称目标库已核验。mysql2 连接未显式设置 charset 时使用其 \`utf8mb4_unicode_ci\` 默认连接排序规则；连接设置不会修改已有库表排序规则。

\`backend/src/db/client.ts\` 固定 \`timezone: "Z"\`，按 UTC 编解码时间；这不是 \`SET time_zone\`。Compose 未设置 \`TZ\` 或 \`--default-time-zone\`，MySQL 的 \`time_zone\` 默认为 \`SYSTEM\`，实际偏移取决于容器系统时区。生产需核对数据库会话与 UTC 一致；展示和自然日统计再按业务显式转换为 \`Asia/Shanghai\`。

在目标 \`subject_agent\` 数据库会话中执行以下只读查询，记录实际值：

\`\`\`sql
SELECT @@character_set_server, @@collation_server,
       @@character_set_connection, @@collation_connection,
       @@global.time_zone, @@session.time_zone, @@system_time_zone,
       NOW() AS session_now, UTC_TIMESTAMP() AS utc_now;
SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME
FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE();
SELECT DISTINCT TABLE_COLLATION FROM information_schema.TABLES
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE';
\`\`\`

## 核心实体关系概览

下表用于快速定位业务边界；完整字段、索引、枚举、检查约束和迁移顺序以 \`backend/src/db/schema.ts\` 与 \`backend/drizzle/\` 为准。

| 业务域 | 核心实体 | 主要关系 |
| --- | --- | --- |
| 身份与权限 | \`users\`、\`local_users\`、\`user_profiles\`、\`audit_logs\` | 本地账号和统一身份归属于用户；资料、审计和安全事件按用户或操作者记录。 |
| 学科内容 | \`resources\`、\`experts\`、\`events\`、\`frontier_news\` | 资源、专家、活动和前沿内容按学科、发布状态和来源管理。 |
| 期刊与互动 | \`subject_databases\`、\`journal_reviews\`、\`registrations\`、\`resource_favorites\` | 期刊导航承载数据库/期刊条目；用户可提交评价、活动报名和资源收藏。 |
| 问答与知识库 | \`chat_messages\`、\`llm_call_logs\`、\`knowledge_documents\`、\`knowledge_chunks\` | 会话消息对应模型调用记录；知识文档拆分为可检索分块。 |
| 知识图谱 | \`graph_nodes\`、\`graph_edges\`、\`graph_builds\`、\`graph_update_tasks\` | 图谱构建任务生成节点、边和版本化构建记录。 |
| 科研项目 | \`research_projects\`、\`project_members\`、\`research_sources\`、\`research_corpora\` | 项目拥有成员和来源；语料库及来源快照组成项目级研究数据范围。 |
| 检索与生成 | \`research_source_objects\`、\`research_source_chunks\`、\`research_chunk_embeddings\`、\`research_context_packets\` | 原始对象经解析形成区块和向量，并按项目权限组成上下文包。 |
| 论文与交付 | \`research_manuscripts\`、\`manuscript_revisions\`、\`research_word_artifacts\`、\`research_code_artifacts\` | 论文、修订版本、Word 产物和代码产物按项目及版本血缘保存。 |
| Agent 运行 | \`agent_runs\`、\`agent_run_steps\`、\`agent_run_events\`、\`research_plans\` | 任务运行、步骤、事件和计划版本共同记录可恢复执行过程。 |
| 评测与运维 | \`research_eval_datasets\`、\`research_eval_runs\`、\`llm_circuit_events\`、\`notifications\` | 评测、模型调用保护、通知和审计数据独立保存。 |

项目级科研表使用 \`project_id\` 作为隔离边界；涉及来源快照、解析、摘要、向量和上下文包的表通过组合字段保持血缘一致。删除或撤销前应遵循服务端权限和迁移定义，不直接删除数据库卷或手工改表。

以下为主要逻辑关系，使用实际表名；不替代 Schema 中的复合外键、唯一约束和删除策略：

\`\`\`mermaid
erDiagram
  users ||--o{ research_projects : owner_id
  users ||--o{ project_members : user_id
  research_projects ||--o{ project_members : project_id
  research_projects ||--o{ research_sources : project_id
  research_projects ||--o{ research_corpora : project_id
  research_projects ||--o{ research_manuscripts : project_id
  research_manuscripts ||--o{ manuscript_revisions : project_id_manuscript_id
\`\`\`

## 本地结构初始化

\`\`\`bash
npm run db:up
npm run db:migrate
\`\`\`

演示数据为本地开发可选项，见 [安装与运行](../delivery/installation.md)。生产环境仅执行审定迁移与授权数据导入，不运行开发种子或测试账号初始化。

## 迁移规则

- 结构变更先改 Schema，再生成迁移。
- 迁移文件按四位序号递增，不修改已执行的历史迁移。
- 生产环境使用 \`db:migrate\` 和部署脚本，不使用 \`db:push\`。
- DDL 迁移使用独立凭证；常驻应用使用最小 DML 权限。
- 执行迁移前创建备份，失败时保留日志和数据库状态。
- 项目不提供自动执行破坏性 down migration 的流程；镜像回退不会撤销已执行的 DDL。优先验证前向修复，确需回退数据时使用迁移前同批数据库、对象和配置备份，在隔离空目标恢复并核验后切换，详见 [备份与恢复](../delivery/deployment.md)。

## 旧库升级注意事项

\`0007_knowledge_graph_tables\` 与 \`0008_concurrency_hardening\` 在 \`meta/_journal.json\` 中具有相同时间戳 \`1785571200000\`。2026-10-08 的全新库验证已通过全部 62 个迁移，但从 0008 之前的既有库升级仍须先检查实际对象，不能仅凭迁移序号或账本数量判断成功。

备份后，核查 \`0008_concurrency_hardening.sql\` 定义的 \`llm_daily_quota\` 表（含联合主键）和 \`experts.experts_user_uidx\` 唯一约束是否存在且结构一致。缺失或部分存在时停止自动升级，在隔离副本验证补充迁移方案后再发布；不要修改历史 SQL、时间戳或手工重写迁移账本。

## 数据导入与导出

可通过种子脚本生成本地演示数据，也可使用 \`backend/scripts/\` 下的资源、期刊、知识库和科研数据导入工具。导入前确认数据授权、字符集、时区、唯一键和重复策略。运行过程数据导出接口的字段样例位于 \`docs/technical/reference/\`。

## 备份

生产备份由 \`deploy/backup.sh\` 和对应 Compose profile 管理。备份文件应保存到独立、受控的存储位置，并定期在隔离环境恢复验证。`;
}

function deliveryChecklist({ shortCommit, migrationCount }) {
  return `# 交付清单

本清单面向接收方的部署、维护、开发和验收人员，用于确认本源码交付包的内容、使用边界和签收事项。版本标识：\`${shortCommit}\`；完整提交号、文件数量和校验值见 \`MANIFEST.json\` 与 \`SHA256SUMS\`。

## 一、交付内容

| 类别 | 包内位置 | 交付说明 |
| --- | --- | --- |
| 完整源码 | 根目录、\`frontend/\`、\`backend/\`、\`scripts/\`、\`launchers/\` | 前端、后端、后台任务、工程脚本和必要测试源码。解压后即为可安装的项目根目录。 |
| 依赖与运行时 | \`package.json\`、\`package-lock.json\`、各 workspace 清单 | Node.js/npm 版本要求和锁定依赖；系统依赖见安装文档。 |
| 数据库 | \`backend/src/db/schema.ts\`、\`backend/drizzle/\`、种子脚本 | ${migrationCount} 个顺序迁移、迁移元数据、初始化和演示数据入口。 |
| 部署运维 | \`deploy/\` | Dockerfile、Compose、入口代理、启动、健康检查、备份、恢复和发布校验脚本。 |
| 配置模板 | \`backend/.env.example\`、\`deploy/.env.production.example\`、\`frontend/.env.example\` | 配置项名称、作用域和示例占位值；不含真实密钥。 |
| 技术文档 | \`docs/delivery/\`、\`docs/technical/\` | 安装、配置、部署、回滚、开发、接口、架构、数据库、运维和验收说明。 |
| 测试资产 | \`backend/tests/\`、\`frontend/e2e/\`、\`tests/\` | 单元、集成、浏览器、质量门禁和测试用例台账。 |
| 需求与材料参考 | \`docs/reference/\` | 0915 技术要求参考文件及整理后的接口、字段、导出和许可清单。 |

## 二、接收后首次操作

1. 解压后核对目录根部是否直接包含 \`README.md\`、\`MANIFEST.json\` 和 \`package.json\`。
2. 阅读 [安装与运行](docs/delivery/installation.md)、[配置说明](docs/delivery/configuration.md) 和 [部署、备份与回滚](docs/delivery/deployment.md)。
3. 使用 \`SHA256SUMS\` 校验文件完整性，再执行 \`npm ci\` 和 \`npm run check\`。
4. 在隔离环境创建目标数据库，按迁移顺序初始化，不使用 \`db:push\` 代替生产迁移。
5. 使用目标环境独立配置替换示例值，创建独立强密码的正式管理员；生产库不运行开发种子或测试账号初始化，也不保留默认账号。

## 三、配置与密钥边界

- 本包不包含真实数据库密码、模型 API key、JWT secret、OAuth secret、证书私钥、对象存储凭据或生产数据。
- 真实配置只写入目标环境受控存储，权限建议为仅运行账号可读；不得写入前端构建参数、镜像层、Git、工单附件或日志。
- 模型服务按 OpenAI 兼容接口配置，具体服务地址、模型名、密钥和配额由部署方在服务端填写。
- 学校统一认证、实验教学系统、设备管理系统和其他外部系统按 [接口集成](docs/delivery/integration.md) 配置；目标系统联调参数由接收方提供并受控保存。

## 四、数据库、备份与回滚

- 迁移必须绑定本包的完整源码提交号，并在执行前备份数据库及文件/对象存储。
- 备份应在独立环境恢复抽查；恢复后执行健康检查、迁移账本核对和关键业务冒烟。
- 发布失败时先停止继续迁移，依据部署文档选择应用回滚或备份恢复；不得直接删除生产数据卷。
- 发布记录至少保存版本号、迁移头、执行时间、操作者、备份标识和结果。

## 五、验收与维护

- 功能验收：公开页面、登录、角色权限、资源/期刊/活动、问答、科研项目、导出和管理端流程。
- 工程验收：全新环境安装、数据库迁移、前后端构建、健康检查、日志查看、备份恢复和回滚。
- 集成验收：模型、统一认证和校内系统接口在目标环境完成配置后，按接口文档进行字段、认证、超时、重试和幂等验证。
- 安全验收：检查密钥不进入前端资源和日志，确认管理员、数据库和入口代理使用正式策略。

## 六、明确不随包交付的内容

生产密钥、证书私钥、真实用户数据、数据库运行卷、对象存储数据、依赖目录、构建缓存、运行日志、登录态和临时验收记录不属于源码包。构建产物可以由接收方按文档生成；若合同另有部署介质要求，应由双方按正式清单单独确认。

## 七、签收栏

| 项目 | 填写内容 |
| --- | --- |
| 接收方 |  |
| 交付版本/完整提交号 |  |
| 包文件 SHA256 |  |
| 接收日期 |  |
| 交付方 |  |
| 接收方确认 |  |
| 备注 |  |
`;
}

function configurationReference() {
  return `# 环境变量参考

完整模板在 \`backend/.env.example\` 和 \`deploy/.env.production.example\`。下面列出部署时最重要的变量。

| 变量 | 用途 | 作用域 |
| --- | --- | --- |
| \`DATABASE_URL\` | 应用数据库连接 | 后端与 worker |
| \`MIGRATION_DATABASE_URL\` | 迁移专用数据库连接 | 迁移服务 |
| \`JWT_SECRET\` | 登录令牌签名 | 后端 |
| \`PUBLIC_ORIGIN\` | 对外访问地址 | 生产 Compose |
| \`MYSQL_ROOT_PASSWORD\` | 数据库管理密码 | 数据库与迁移服务 |
| \`MYSQL_APP_PASSWORD\` | 应用运行账号密码 | 后端与 worker |
| \`CUSTOM_LLM_BASE_URL\` | OpenAI 兼容模型地址 | 后端/指定 worker |
| \`CUSTOM_LLM_MODEL\` | 模型标识 | 后端/指定 worker |
| \`CUSTOM_LLM_API_KEY\` | 模型服务密钥 | 后端/指定 worker |
| \`OAUTH_*\` | OAuth/OIDC 登录参数 | 后端 |
| \`WEB_SEARCH_*\` | 联网检索服务参数 | 后端 |
| \`RUNTIME_INTEGRATION_*\` | 运行数据对接参数 | 后端 |
| \`VITE_*\` | 前端构建参数 | 前端构建阶段 |

所有密钥只放在服务端运行环境。修改 \`VITE_*\` 后需要重建前端；修改后端运行变量后需要重建或重启对应服务。`;
}

function operationsGuide() {
  return `# 运维说明

## 健康检查

- \`/health\`：进程健康。
- \`/health/database\`：数据库连接健康。
- \`/api-health/ready\`：经入口代理检查应用就绪状态。

## 日志

应用日志输出到容器标准输出，在项目根目录执行：

\`\`\`bash
docker compose -f deploy/docker-compose.production.yml --env-file deploy/.env.production ps -a
docker compose -f deploy/docker-compose.production.yml --env-file deploy/.env.production logs --tail 100 backend frontend
\`\`\`

日志平台应配置脱敏和保留周期，不对外发送用户输入、令牌或外部服务原始响应。完整启停、备份和恢复命令见 [部署、备份与回滚](deployment.md)。

## 服务

生产服务和 worker 定义在 \`deploy/docker-compose.production.yml\`。应用、数据库、缓存和检索服务使用私有网络；对外入口由 Nginx 提供。

## 变更与故障

所有生产变更绑定源码版本并先备份。发现迁移、模型、上传、SSE 或认证异常时，记录服务名、版本、时间和脱敏错误类别，避免直接删除容器或数据卷。按照 [部署、备份与回滚](deployment.md) 处理恢复。`;
}

function integrationTechnicalGuide() {
  return `# 技术接口参考

## tRPC

过程清单见 \`api-catalog.csv\`。查询过程通常通过 GET，变更过程通常通过 POST，输入和响应由后端 Zod schema 定义。调用方应使用同一版本的客户端协议，不要绕过权限过程直接访问数据库。

## 文件接口

科研文件、Word 和图片接口由 Nginx 转发，大小、内容类型、来源归属和访问权限均在服务端检查。生产环境应测试大文件超时、断点/恢复策略和下载权限。

## 导出接口

导出结果应包含版本标识、生成时间、数据范围、字段名和必要的来源信息。对外系统接入前先使用 dry-run 检查字段映射，再在隔离环境验证认证、超时、错误重试和幂等行为。`;
}

function backendReadme() {
  return `# 后端

后端使用 Hono、tRPC、Drizzle ORM 和 MySQL 8.0。入口为 \`src/index.ts\`，路由聚合在 \`src/api/root.ts\`，数据库结构在 \`src/db/schema.ts\`。

## 本地运行

\`\`\`bash
npm install
cp .env.example .env
npm run mysql:up
npm run db:migrate
npm run dev
\`\`\`

## 构建

\`\`\`bash
npm run build
npm start
\`\`\`

构建输出写入 \`dist/\`，该目录由构建过程生成，不纳入源码版本。

## 约定

所有外部输入经过 Zod 校验；数据库访问使用 Drizzle 参数化查询；角色和对象归属在服务端校验；模型和外部系统密钥只从服务端环境变量读取。`;
}

function frontendReadme() {
  return `# 前端

前端使用 React、TypeScript、Vite、TanStack Query、React Router 和 Tailwind CSS。用户端、专家端和管理端路由统一位于 \`src/app/router.tsx\`。

## 本地运行

\`\`\`bash
npm install
npm run dev
\`\`\`

## 构建与预览

\`\`\`bash
npm run build
npm run preview
\`\`\`

生产环境通过 Nginx 提供构建后的静态资源，并将 API 请求转发到后端。前端不保存数据库凭据或模型 API key。

## 目录

- \`src/pages/\`：页面
- \`src/components/\`：复用组件
- \`src/lib/\`：API、认证和业务辅助函数
- \`src/mock/\`：后端不可用时的演示降级数据
- \`e2e/\`：Playwright 浏览器测试
`;
}

function deploymentReadme() {
  return `# 部署目录

本目录提供生产 Dockerfile、Compose、Nginx、迁移、备份、恢复、镜像安全检查和发布校验脚本。

在项目根目录查看部署状态：

\`\`\`bash
docker compose -f deploy/docker-compose.production.yml --env-file deploy/.env.production ps -a
\`\`\`

使用前先阅读 [配置说明](../docs/delivery/configuration.md) 和 [部署、备份与回滚](../docs/delivery/deployment.md)，其中给出正式部署、独立管理员创建及带完整参数的备份、校验与恢复命令。一键部署不创建默认账号，生产环境不执行开发种子或测试账号初始化。生产环境的 \`.env.production\`、备份和发布状态目录不应提交到版本库。`;
}

function testReadme() {
  return `# 测试

测试资产按单元、集成、浏览器、性能、安全和 AI 评测分层。结构化用例位于 \`tests/cases/\`，测试数据和模板位于对应子目录。

常用命令：

\`\`\`bash
npm run check
npm --workspace library-subject-agent-api test
npm run test:e2e
npm run test:mobile
\`\`\`

需要数据库、浏览器或外部模型的测试应在隔离环境运行，并记录版本、配置类别和结果摘要。不要把真实用户数据或服务端密钥放进测试夹具。

## 浏览器兼容性测试

完整兼容性 runner 调用 \`git status\` 和 \`git rev-parse HEAD\`，源码 ZIP 不含 Git 历史，不能直接运行完整测试。先校验 \`SHA256SUMS\`，安装依赖并核对没有真实配置或运行数据进入暂存区，再建立接收方基线（已有 Git 仓库则不重复初始化）：

\`\`\`bash
git init
git status --short
git add .
git diff --cached --stat
git commit -m "Import recipient source baseline"
git status --porcelain=v1 --untracked-files=all
\`\`\`

配置好本地 Git 作者身份；末条命令应无输出。runner 报告的 baseline 是接收方新提交，原交付源码身份仍以 \`MANIFEST.json\` 的 \`sourceCommit\` 为准，不将二者混同。

隔离机器需提供 Docker 和所需浏览器，且本地端口 3307、5192、8792 全部空闲。确认允许 runner 创建并清理临时测试数据库容器后执行：

\`\`\`bash
npm run test:compatibility -- --mysql-3307-handed-over
\`\`\`

浏览器库存检查 \`npm run test:compatibility -- --inventory\` 不需要 Git 基线，但不代替完整测试。测试结果与实际可用浏览器有关，WebKit 结果不等同于正式 Safari 验收。`;
}

function testCaseCatalog() {
  return `id,module,scope,automation,evidence,status,boundary
AUTH-001,认证与会话,登录失败/会话撤销/退出后旧会话拒绝,automated,backend/tests/auth-security.test.ts + frontend/e2e/auth-session-consistency.spec.ts,passing,使用隔离测试账号
RBAC-001,权限治理,游客/用户/专家/管理员及科研对象权限,automated,backend/tests/access-control-runtime-matrix.test.ts + backend/tests/consultation-idor.integration.test.ts,passing,管理员不绕过科研项目成员权限
SRC-001,多源接入,标准API与结构化文件映射入库检索导出审计,automated,backend/tests/source-ingestion-acceptance.integration.test.ts,passing,合成fixture不替代目标数据源授权
META-001,元数据治理,预处理/校验/修正/回溯/导出,automated,backend/tests/metadata-imports.integration.test.ts + frontend/e2e/metadata-imports.spec.ts,passing,当前规则覆盖已实现的期刊CSV模型
SEARCH-001,统一检索,关键词/学科/类型/年份/排序/分页/导出,automated,backend/tests/resource-search-sort.integration.test.ts + frontend/e2e/resources-unified-filters.spec.ts,passing,检索对象为已接入业务元数据
GRAPH-001,知识图谱,构建/增量更新/来源/查询/导出审计,automated,backend/tests/graph-build.integration.test.ts + frontend/e2e/graph-export-audit.spec.ts,passing,字段规则关系不等于全文模型抽取
RESEARCH-001,科研工作区,摄取/分块/索引/项目成员隔离,automated,backend/tests/research-index.integration.test.ts + frontend/e2e/research-agent-controls.spec.ts,passing,实际语义质量需配置embedding模型后另验
EXPORT-001,运行数据对接,四类对象导出/dry-run/认证/字段映射,automated,backend/tests/runtime-export.integration.test.ts + frontend/e2e/runtime-export-graph-loop.spec.ts,passing,真实目标系统联调在其测试环境执行
BACKUP-001,备份恢复,manifest/校验/空目标恢复/业务核验,automated,backend/tests/backup-restore.integration.test.ts + frontend/e2e/backup-restore.spec.ts,passing,目标环境仍需保存独立恢复演练记录
PERF-001,课堂并发,80独立会话业务负载与跨用户拒绝,automated,backend/tests/classroom-scenario.test.ts + backend/scripts/classroom-test.ts,available,性能结论取决于约定服务器网络和数据规模
BROWSER-001,浏览器兼容,Chromium/Firefox/WebKit/Chrome/Edge双窗口流程,automated,frontend/e2e/browser-compatibility-real.spec.ts,passing,2026-10-08记录为各一版且WebKit不等于正式Safari
SEC-001,容器与密钥,镜像策略/运行身份/构建上下文/密钥扫描,automated,backend/tests/container-security-policy.test.ts + scripts/secret-scan.test.mjs,passing,正式镜像仍按实际发布摘要扫描
`;
}

function performanceTestGuide() {
  return `# 性能测试

系统提供两类本地性能入口：\`npm run perf:baseline\` 用于只读 HTTP 容量基线，\`npm run perf:classroom\` 用于 80 个独立登录会话的检索、筛选、标注和统计流程。两者均应在隔离数据库和回环地址运行。

\`requests\` 表示请求总量，\`concurrency\` 表示并行虚拟客户端，不能直接等同于并发用户。报告应同时保存源码版本、服务器配置、数据规模、持续时间、成功率、p50/p95/p99、错误分类和 CPU/内存/连接使用情况。

采购或验收性能结论只能依据约定服务器、网络、数据和脚本版本的实测记录；本地合成数据结果用于验证流程和测试器，不替代目标环境结论。`;
}

function aiEvaluationGuide() {
  return `# AI 与检索评测

\`backend/samples/eval/golden-set.jsonl\` 用于聊天与检索增强生成回归；\`backend/samples/eval/research-agent/\` 用于科研智能体的计划、证据、长语料、产物、恢复和权限契约检查。

包内研究评测数据均为合成样例，适合验证结构、追踪和评分程序。正式模型质量验收应使用经授权的问题集和语料，并固定模型、提示词、工具、解析器和数据集版本。建议记录 Recall@k、MRR、引用覆盖、无依据陈述率、延迟、token、费用和恢复成功率；模型或检索配置变化后重新执行同一版本评测。

本地静态检查：

\`\`\`bash
npm run eval:research:validate --workspace=library-subject-agent-api
node --import tsx --test backend/tests/research-eval-contract.test.ts
\`\`\`

评测数据不得包含真实密钥、生产用户数据或可识别个人信息。`;
}

function recipientCheckScript() {
  return `import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applySecretAllowlist, loadSecretAllowlist, scanText } from "./secret-scan-lib.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv[2] ?? "all";
const textExtensions = new Set([
  "", ".cjs", ".conf", ".css", ".csv", ".html", ".js", ".json", ".jsx", ".md", ".mjs",
  ".py", ".sh", ".sql", ".svg", ".toml", ".ts", ".tsx", ".txt", ".xml", ".yaml", ".yml"
]);
const generatedDirectories = new Set([
  ".git", ".runtime", "coverage", "dist", "node_modules", "preview", "release", "test-results", "playwright-report"
]);
const requiredFiles = [
  "README.md", "CHANGELOG.md", "DEVELOPMENT.md", "LICENSE", "THIRD-PARTY-NOTICES.md",
  "交付清单.md", "MANIFEST.json", "package.json", "package-lock.json",
  "backend/package.json", "backend/src/index.ts", "backend/src/db/schema.ts",
  "backend/drizzle/0000_initial_schema.sql", "backend/drizzle/meta/_journal.json",
  "frontend/package.json", "frontend/src/app/router.tsx",
  "deploy/docker-compose.production.yml", "deploy/一键部署.sh", "deploy/verify-release.sh",
  "docs/delivery/README.md", "docs/delivery/installation.md", "docs/delivery/configuration.md",
  "docs/delivery/deployment.md", "docs/delivery/development.md", "docs/delivery/integration.md",
  "docs/delivery/acceptance.md", "docs/delivery/operations.md", "docs/delivery/test-summary.md",
  "docs/technical/README.md", "docs/technical/architecture.md", "docs/technical/database.md",
  "docs/technical/configuration-reference.md", "docs/technical/integration-reference.md",
  "docs/technical/api-catalog.csv", "docs/reference/学科学术资源引擎需求0915.docx"
];

function fail(message) {
  throw new Error("接收方源码包检查失败：" + message);
}

function walk(directory, relativeDirectory = "") {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const relative = relativeDirectory ? relativeDirectory + "/" + entry.name : entry.name;
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) fail("不允许符号链接：" + relative);
    if (entry.isDirectory()) {
      if (!generatedDirectories.has(entry.name)) files.push(...walk(absolute, relative));
    } else if (entry.isFile()) files.push(relative);
  }
  return files;
}

function isPrivateEnv(relative) {
  const name = path.posix.basename(relative);
  return /^\\.env(?:\\..+)?$/u.test(name) && !/^\\.env(?:\\..+)?\\.example$/u.test(name);
}

function checkSecrets(files) {
  const findings = [];
  for (const relative of files) {
    // Runtime environment files are intentionally outside source control and can contain
    // deployment secrets. The release builder rejects them before packaging; this local
    // check scans source and generated assets without reading operator-owned configuration.
    if (isPrivateEnv(relative)) continue;
    const extension = path.extname(relative).toLowerCase();
    if (!textExtensions.has(extension)) continue;
    const content = fs.readFileSync(path.join(root, relative));
    if (content.includes(0)) continue;
    findings.push(...scanText(relative, content.toString("utf8")));
  }
  const remaining = applySecretAllowlist(findings, loadSecretAllowlist(root));
  if (remaining.length) fail("文本密钥扫描未通过：" + remaining.map((item) => item.path + "[" + item.rule + "]").join(", "));
}

function checkStructure(files) {
  const missing = requiredFiles.filter((relative) => !fs.existsSync(path.join(root, relative)));
  if (missing.length) fail("缺少交付必需文件：" + missing.join(", "));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "MANIFEST.json"), "utf8"));
  if (!/^[a-f0-9]{40}$/u.test(manifest.sourceCommit ?? "")) fail("MANIFEST.json 缺少完整源码提交号");
  const rootPackage = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  if (!Array.isArray(rootPackage.workspaces) || !rootPackage.workspaces.includes("backend") || !rootPackage.workspaces.includes("frontend")) {
    fail("根 package.json 未声明 backend/frontend workspace");
  }
  const migrations = files.filter((relative) => /^backend\\/drizzle\\/\\d{4}_.+\\.sql$/u.test(relative));
  if (migrations.length < 1) fail("未找到数据库迁移文件");
  const forbiddenParts = new Set(["qa", "skills", ".claude", ".release-state"]);
  const forbidden = files.filter((relative) => relative.split("/").some((part) => forbiddenParts.has(part)));
  if (forbidden.length) fail("包含不应交付的内部目录：" + forbidden.slice(0, 5).join(", "));
}

const files = walk(root);
if (!["all", "--secrets", "--tests", "--structure"].includes(mode)) fail("不支持的检查模式：" + mode);
if (mode === "all" || mode === "--secrets") checkSecrets(files);
if (mode === "all" || mode === "--tests") {
  const testFiles = files.filter((relative) => relative.startsWith("backend/tests/") && relative.endsWith(".test.ts"));
  const e2eFiles = files.filter((relative) => relative.startsWith("frontend/e2e/") && relative.endsWith(".spec.ts") && !relative.split("/").at(-1).startsWith("_"));
  if (testFiles.length < 3) fail("后端正式单元测试少于 3 个文件");
  if (e2eFiles.length < 2) fail("前端正式 E2E 测试少于 2 个文件");
  if (!fs.existsSync(path.join(root, "tests/cases/test-cases.csv"))) fail("缺少测试用例台账");
}
if (mode === "all" || mode === "--structure") checkStructure(files);
console.log("接收方源码包检查通过：" + mode);
`;
}

function writeTechnicalReferenceFiles(packageRoot, migrationCount) {
  writeText(packageRoot, "docs/technical/README.md", `# 技术参考\n\n本目录保存面向维护和集成的技术资料。源码是接口和数据结构的最终事实来源，文档用于快速定位入口。\n\n- [系统架构](architecture.md)\n- [数据库与迁移](database.md)\n- [环境变量](configuration-reference.md)\n- [接口集成](integration-reference.md)\n- [API 目录](api-catalog.csv)\n- [字段与导出参考](reference/)`);
  writeText(packageRoot, "docs/technical/architecture.md", architectureGuide());
  writeText(packageRoot, "docs/technical/database.md", databaseGuide({ migrationCount }));
  writeText(packageRoot, "docs/technical/configuration-reference.md", configurationReference());
  writeText(packageRoot, "docs/technical/integration-reference.md", integrationTechnicalGuide());
}

export function writeRecipientDocuments(packageRoot, context) {
  const { shortCommit, migrationCount } = context;
  writeText(packageRoot, "README.md", rootReadme({ shortCommit, migrationCount }));
  writeText(packageRoot, "交付清单.md", deliveryChecklist({ shortCommit, migrationCount }));
  writeText(packageRoot, "DEVELOPMENT.md", developmentGuide({ migrationCount }));
  writeText(packageRoot, "CHANGELOG.md", `# 变更记录\n\n## ${shortCommit}\n\n- 提供前端、后端、数据库迁移、部署配置、测试和接收方文档。\n- 版本内容以 \`MANIFEST.json\` 中的完整源码提交号为准。`);
  writeText(packageRoot, "LICENSE", "# 许可说明\n\n本工程不以开源许可证发布。使用、复制、修改、部署和再分发权利以双方正式合同或授权协议为准。\n\n本工程使用的第三方组件按 `docs/technical/reference/dependency-licenses.csv` 及其各自随附许可证执行。\n");
  writeText(packageRoot, "THIRD-PARTY-NOTICES.md", `# 第三方组件与素材说明

依赖版本和许可证参考见 \`docs/technical/reference/dependency-licenses.csv\`。该清单依据锁定依赖生成，用于交付核对；发布方仍应在目标环境构建后按实际镜像和安装结果复核。

## 机构标识

首页使用以下六个随源码提供的机构标识：

| 机构 | 文件 |
| --- | --- |
| 北京大学 | \`frontend/public/partners/pku.svg\` |
| 清华大学 | \`frontend/public/partners/tsinghua.svg\` |
| 复旦大学 | \`frontend/public/partners/fudan.svg\` |
| 浙江大学 | \`frontend/public/partners/zju.png\` |
| 国家图书馆 | \`frontend/public/partners/nlc.svg\` |
| CALIS | \`frontend/public/partners/calis.jpg\` |

## 首页远程图片

\`frontend/src/pages/Home.tsx\` 引用以下 Unsplash 远程图片，图片文件未随源码打包：

- [photo-1531482615713-2afd69097998](https://images.unsplash.com/photo-1531482615713-2afd69097998?auto=format&fit=crop&w=1400&q=84)
- [photo-1451187580459-43490279c0fa](https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&w=1400&q=84)
- [photo-1504384308090-c894fdcc538d](https://images.unsplash.com/photo-1504384308090-c894fdcc538d?auto=format&fit=crop&w=1400&q=84)
- [photo-1526374965328-7f61d4dc18c5](https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?auto=format&fit=crop&w=1400&q=84)

## 发布前确认

仓库未提供上述机构标识及远程图片的商业使用授权证明，本说明不表示授权已经核验，也不证明机构合作或背书关系。发布负责人应在以正式品牌对外发布前，取得并留存适用于实际用途的授权依据，或替换为已获授权的标识和图片。依赖许可证清单不代替素材授权。

前端源码未捆绑字体文件；部署镜像安装的系统字体由其各自许可证约束。业务数据、厂家资料及后续新增素材同样由发布负责人确认来源与授权。`);
  writeText(packageRoot, "scripts/recipient-check.mjs", recipientCheckScript());
  writeText(packageRoot, "docs/delivery/README.md", deliveryIndex());
  writeText(packageRoot, "docs/delivery/installation.md", installationGuide());
  writeText(packageRoot, "docs/delivery/configuration.md", configurationGuide());
  writeText(packageRoot, "docs/delivery/deployment.md", deploymentGuide());
  writeText(packageRoot, "docs/delivery/development.md", developmentDeliveryGuide());
  writeText(packageRoot, "docs/delivery/integration.md", integrationGuide());
  writeText(packageRoot, "docs/delivery/acceptance.md", acceptanceGuide());
  writeText(packageRoot, "docs/delivery/test-summary.md", testSummary());
  writeText(packageRoot, "docs/delivery/operations.md", operationsGuide());
  writeText(packageRoot, "backend/README.md", backendReadme());
  writeText(packageRoot, "backend/src/db/README.md", "# 数据库代码\n\nSchema、连接池和种子脚本位于本目录。迁移文件位于 `backend/drizzle/`，请使用根目录文档中的迁移流程管理结构变更。\n");
  writeText(packageRoot, "frontend/README.md", frontendReadme());
  writeText(packageRoot, "deploy/README.md", deploymentReadme());
  writeText(packageRoot, "deploy/上线准备清单.md", "# 上线准备清单\n\n请按 [接收方验收清单](../docs/delivery/acceptance.md) 核对上线条件，并按 [部署、管理员创建与恢复说明](../docs/delivery/deployment.md) 执行操作。已验证版本及边界见 [测试摘要](../docs/delivery/test-summary.md)。\n");
  writeText(packageRoot, "deploy/目标环境适配契约.md", "# 目标环境配置\n\n目标数据库、模型、域名、认证和授权数据按 [配置说明](../docs/delivery/configuration.md)、[接口集成](../docs/delivery/integration.md) 和 [部署说明](../docs/delivery/deployment.md) 配置与验收。真实配置和数据只保存在目标环境受控存储中。\n");
  writeText(packageRoot, "deploy/import/README.md", "# 数据导入目录\n\n将经过授权的数据文件放入目标环境的导入目录，并在服务端配置文件中指定路径。导入前确认字段映射、来源授权、重复策略和备份状态。该目录默认不提交业务数据。\n");
  writeText(packageRoot, "tests/README.md", testReadme());
  writeText(packageRoot, "tests/acceptance/README.md", "# 验收测试\n\n验收记录应包含源码版本、执行环境、页面尺寸、用例编号、结果、差异和脱敏证据。功能、权限、数据导出、模型、外部接口和部署恢复分别记录。\n");
  writeText(packageRoot, "tests/cases/test-cases.csv", testCaseCatalog());
  writeText(packageRoot, "tests/performance/README.md", performanceTestGuide());
  writeText(packageRoot, "tests/ai-evaluation/README.md", aiEvaluationGuide());
  writeTechnicalReferenceFiles(packageRoot, migrationCount);
}

export function assertRecipientSurface(packageRoot) {
  const forbiddenFragments = [
    "source-code/",
    "skills/",
    "qa/",
    "docs/01-交付说明/",
    "docs/投标准备/",
    "当前工作树",
    "主线程",
    "子任务",
    "未完成任务总队列",
    "内部收口"
  ];
  const files = [];
  const walk = (directory, prefix = "") => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git") throw new Error("交付归档不应包含 Git 历史");
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute, relative);
      else if (entry.isFile()) files.push(relative);
    }
  };
  walk(packageRoot);
  for (const fragment of ["source-code", "skills", "qa", "release", ".runtime"]) {
    if (files.some((file) => file.split("/").includes(fragment))) throw new Error(`接收方源码包仍包含内部目录：${fragment}`);
  }
  const documentationFiles = files.filter((file) => /(?:^README\.md$|^DEVELOPMENT\.md$|^CHANGELOG\.md$|^docs\/delivery\/|^docs\/technical\/|^deploy\/.*\.md$|^backend\/README\.md$|^frontend\/README\.md$|^tests\/.*README\.md$)/u.test(file));
  for (const relative of documentationFiles) {
    const content = fs.readFileSync(path.join(packageRoot, relative), "utf8");
    for (const fragment of forbiddenFragments) {
      if (content.includes(fragment)) throw new Error(`接收方文档仍包含内部表述：${relative} -> ${fragment}`);
    }
  }
  const residualInternalWording = [];
  for (const relative of files) {
    const extension = path.extname(relative).toLowerCase();
    const basename = path.basename(relative);
    if (!recipientTextExtensions.has(extension) && basename !== "Dockerfile") continue;
    const content = fs.readFileSync(path.join(packageRoot, relative), "utf8");
    if (content.includes("甲方") || content.includes("主线程") || /\bD-0[1-6]\b/u.test(content)) residualInternalWording.push(relative);
  }
  if (residualInternalWording.length) throw new Error(`接收方源码包仍包含内部称谓：${residualInternalWording.slice(0, 5).join(", ")}`);
  for (const privateEndpoint of ["main.weiye.xyz", "aixlau.me"]) {
    if (files.some((file) => fs.readFileSync(path.join(packageRoot, file)).toString("utf8").includes(privateEndpoint))) {
      throw new Error(`接收方包仍包含未抽象的服务端点：${privateEndpoint}`);
    }
  }
}
