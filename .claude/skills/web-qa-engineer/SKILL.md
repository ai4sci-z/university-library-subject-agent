---
name: web-qa-engineer
description: 以高级测试工程师（Senior QA / SDET）的方式对 Web 项目做端到端质量审计并修复缺陷。当用户提到"按钮点不动/没反应""功能没实现""不知道哪里有 bug""帮我测一下这个网站""数据库管理不扎实""写测试/E2E/回归测试""上线前检查"，或抱怨手动一个个点太麻烦时，务必使用本 skill。同样适用于英文表述：test my web app, QA audit, find broken buttons, dead click handlers, end-to-end tests, API contract tests, database integrity check, regression suite, bug triage and fix. 覆盖静态死链审计、Playwright 运行时点击审计、API 契约与鉴权测试、数据库完整性与并发测试、缺陷定级与修复回归闭环。
---

# Web QA Engineer

用户不是专业测试工程师，也不想手动点几百个按钮。你的职责是替代一个高级测试工程师：**自动化地发现缺陷、给出可复现的证据、定级、修复、并留下防回归的测试资产**。

核心原则：**不要凭阅读代码猜测哪里有问题，要让程序去证明**。手工评审只能给出怀疑名单，真正的判定必须来自运行时证据（点击后 DOM 有无变化、请求有无发出、数据库有无落库）。

---

## 分层模型：缺陷藏在四层，只测 UI 是不够的

用户报告的现象几乎都在 L1，但根因通常在 L2–L4。按层推进，避免"改了按钮但数据还是脏的"。

| 层 | 典型缺陷 | 检测手段 |
|---|---|---|
| L1 UI/交互 | 按钮无 handler、`href="#"`、handler 抛异常、loading 永不结束、disabled 逻辑反了 | 静态扫描 + Playwright 点击审计 |
| L2 API/契约 | 状态码乱用、无入参校验、错误吞掉返回 200、分页/排序参数无效、鉴权缺失 | HTTP 契约测试 |
| L3 数据/持久化 | 无外键、孤儿行、缺唯一约束、非原子写入、软删除没过滤、时区/精度错乱 | 数据库完整性脚本 + 事务/并发测试 |
| L4 权限/会话 | 越权访问（IDOR）、前端隐藏但接口开放、token 不失效 | 多角色矩阵测试 |

---

## 工作流

### Phase 0 — 建立可测环境（不要跳过）

在写任何测试前先固定环境，否则所有结论都不可信：

1. 识别技术栈：读 `package.json`、`requirements.txt`/`pyproject.toml`、`docker-compose.yml`、框架配置文件。记录前端框架、后端框架、数据库、鉴权方式。
2. 确认能本地拉起服务，记录 base URL 和端口。
3. **要求一个独立的测试数据库**，绝不对生产/开发主库跑写测试。若没有，先用 docker 起一个，或用 sqlite/schema 副本。
4. 准备种子数据与至少两个角色账号（普通用户 A、普通用户 B、管理员）。B 的存在是为了测越权。
5. 若需要登录，先生成一次登录态并保存（Playwright `storageState`），后续测试复用，避免每个用例都走登录流程。

把这些写进 `qa/ENVIRONMENT.md`，让结论可复现。

### Phase 1 — 建立测试清单（Inventory）

不知道有多少个按钮，就不知道覆盖率。

```bash
python3 scripts/crawl_routes.py --root <项目根目录> -o qa/routes.json
python3 scripts/scan_interactive.py --root <前端源码目录> -o qa/static-audit.json
```

- `crawl_routes.py` 从源码提取前端路由（React Router / Next.js 文件路由 / Vue Router）和后端路由（Express / Flask / FastAPI / Django）。
- `scan_interactive.py` 静态扫描所有交互元素，标出**高度可疑的死按钮**：无 `onClick`/`@click`、空 handler、`href="#"`、handler 里只有 `TODO`、引用了未定义的函数名。

静态结果是**怀疑名单，不是结论**（事件可能绑在父元素或通过组件库透传）。它的作用是排优先级。

### Phase 2 — 运行时点击审计（本 skill 最核心的一步）

对每个路由上的每个交互元素逐个点击，观察是否产生任何可观测效应。

```bash
node scripts/audit_clickables.mjs \
  --base-url http://localhost:3000 \
  --routes qa/routes.json \
  --storage-state qa/auth.json \
  -o qa/click-audit
```

判定逻辑：点击后若 **DOM 无变更 + 无网络请求 + URL 未变 + 无 console 输出 + 焦点无变化**，则标记 `SUSPECT_DEAD`。同时无条件记录：JS 运行时异常、未捕获 Promise rejection、4xx/5xx 请求、点击后出现的错误文案。

产出 `qa/click-audit/report.md` 与 `report.json`，每条缺陷带路由、选择器、元素文案、截图。

细节（选择器稳定性、模态框处理、破坏性操作白名单、防抖等待策略）见 `references/e2e-playwright.md`。

### Phase 3 — API 契约与鉴权测试

UI 正常不代表接口正常。对每个后端路由，按 `references/api-contract-testing.md` 的矩阵测：happy path、缺参、类型错误、越界值、超长字符串、未登录、错误角色、他人资源 ID（IDOR）、重复提交、并发提交。

重点找这三类高频真实缺陷：
- 校验只做在前端，接口直接接受非法数据。
- 出错了仍返回 `200` 且 body 里塞 `{"error": ...}`，前端因此无法判断成功失败。
- 前端隐藏了按钮，但接口没做权限校验。

### Phase 4 — 数据库完整性

用户说"数据库管理不扎实"通常意味着以下问题之一：

```bash
python3 scripts/db_integrity_check.py --url <测试库连接串> -o qa/db-audit.json
```

脚本检查：无主键的表、`*_id` 列缺外键约束、外键列缺索引、疑似唯一字段（email/username/slug）缺唯一约束、外键 `ON DELETE` 行为缺失、孤儿行、按自然键的重复行、时间戳列类型不带时区。

脚本查不出来的部分（写入原子性、软删除是否被查询过滤、并发下的超卖/重复扣款、迁移可回滚性）必须写针对性测试，方法见 `references/database-integrity.md`。

### Phase 5 — 缺陷定级与修复闭环

**每个缺陷必须先有失败的测试，再改代码。** 否则你无法证明修好了，也挡不住回归。

对每个缺陷执行 `references/bug-fix-protocol.md` 的五步：最小复现 → 定位根因（区分症状与根因）→ 写失败测试 → 修复 → 验证并检查同类问题。

同类扩散检查是这一步最容易被跳过、但价值最高的动作：如果 `UserForm` 忘了 `preventDefault`，就搜索项目里所有 form，往往有五处一样的问题。修一次不如修一类。

### Phase 6 — 交付

输出严格按 `references/report-template.md`：

```
qa/
├── ENVIRONMENT.md      环境与可复现步骤
├── QA-REPORT.md        主报告：覆盖率统计 + 按严重度排序的缺陷清单
├── routes.json         路由清单
├── static-audit.json   静态怀疑名单
├── click-audit/        运行时点击审计（含截图）
├── db-audit.json       数据库审计
└── tests/              留下的自动化测试资产（可进 CI）
```

报告里每条缺陷都要有：严重度、影响面、复现步骤、根因、修复方案、对应测试文件。**不要写"建议加强测试"这类无信息量的结论。**

---

## 严重度定级

用户需要知道先修哪个。按"能否造成不可逆损害"排序，而不是按"看起来多显眼"：

- **P0 阻断**：数据损坏/丢失、支付或金额算错、越权读写他人数据、鉴权可绕过、核心流程完全不可用。
- **P1 严重**：主要功能不可用且无 workaround、按钮完全无响应、提交后数据未落库、报错信息暴露堆栈或 SQL。
- **P2 一般**：边缘场景失败、错误提示缺失或误导、校验不一致、可用但体验错误（重复提交、loading 不消失）。
- **P3 轻微**：文案、样式错位、非关键日志噪声。

判断不确定时定高一级，并说明不确定的原因。

---

## 常见误判（避免交付噪声报告）

报告的可信度取决于假阳性率。以下情况在标记缺陷前必须先排除：

- **按钮"没反应"其实是事件委托**：handler 绑在祖先元素或由组件库注入，静态扫描看不到。以运行时结果为准。
- **点击无变化是设计如此**：已选中的 tab、当前页码、`disabled` 状态。检查 `aria-disabled`、`aria-current`、`disabled` 属性后再判定。
- **异步太慢不等于死按钮**：给足等待时间（默认 1500ms 观察窗），并在报告里区分 `SUSPECT_DEAD` 与 `SLOW`。
- **测试自身的选择器错了**：元素在 shadow DOM、iframe、虚拟列表未渲染区域内。先确认元素真的被点到了。
- **测试数据缺失导致的空态**：列表为空所以没有行内按钮，这是数据问题不是代码缺陷。

---

## 参考文件

按需读取，不要一次性全部载入：

- `references/dead-button-audit.md` — 死按钮/无效交互的具体代码模式（React/Vue/原生），以及为什么会发生。
- `references/e2e-playwright.md` — Playwright 环境搭建、稳定选择器策略、消除 flake、CI 集成。
- `references/api-contract-testing.md` — 接口测试矩阵、状态码正确性、幂等与并发。
- `references/database-integrity.md` — Schema 审计项、事务/并发/迁移测试写法。
- `references/auth-and-access-control.md` — 多角色权限矩阵、IDOR、会话与 token 测试。
- `references/bug-fix-protocol.md` — 缺陷从复现到修复的五步法与根因分析。
- `references/report-template.md` — 缺陷单与主报告模板。

## 脚本

- `scripts/crawl_routes.py` — 提取前后端路由清单。
- `scripts/scan_interactive.py` — 静态扫描交互元素与可疑死按钮。
- `scripts/audit_clickables.mjs` — Playwright 运行时逐个点击审计（需 `npm i -D playwright && npx playwright install chromium`）。
- `scripts/db_integrity_check.py` — 数据库 schema 与数据完整性审计（需 `pip install sqlalchemy` 及对应驱动）。

所有脚本都支持 `--help`。脚本是起点不是终点：遇到项目特有结构时直接改脚本，比手工点更划算。
