# Web 安全与供应链加固任务队列

更新时间：2026-08-22。适用范围为临时公网测试环境、阿里云 Ubuntu/Docker Compose 部署、React 前端、Hono/tRPC 后端、MySQL、Redis、SearXNG、科研对象存储与 LLM 供应商通道。

## 参考与取舍

- 参考仓库：[killvxk/cybersecurity-skills-zh](https://github.com/killvxk/cybersecurity-skills-zh)，审查基线提交 `8f1a18087b8c1b3889da2d3437592a5d84d878db`，Apache-2.0。
- 重点对照其 API 安全、BOLA、JWT、响应头、Gitleaks、Trivy、Docker 加固和 CI/CD 供应链技能；没有复制整套 734+ 技能，也没有安装红队、口令破解、漏洞利用、拒绝服务或未授权扫描流程。
- 本项目 Skill 是面向现有架构重写的防御性交付流程，仓库内 `skills/` 为版本化真源，本机目录只作为可发现的安装副本。

## 已形成的 Skills

| Skill | 作用 | 安全边界 |
|---|---|---|
| `audit-subject-agent-security` | 多角色权限矩阵、BOLA/BFLA、会话、SSE 幂等、上传、限流、安全响应头与副作用断言 | 生产只读/可回收；写测试用隔离库；禁止撞库、DoS 和跨范围扫描 |
| `prevent-subject-agent-secret-leaks` | 源码/历史/镜像/部署/前端资产/日志/测试产物密钥扫描与轮换闭环 | 不打印命中正文；不把报告中的密钥入库；不擅自重写共享历史 |
| `harden-subject-agent-containers` | Dockerfile/Compose 最小权限、镜像扫描、SBOM、依赖/Action 固定、备份与回滚证据 | 不盲目升级；不删除卷/备份；先识别写路径再启用只读根文件系统 |

## 任务队列

| ID | 优先级 | 状态 | 工作与验收 |
|---|---|---|---|
| SEC-01 | P0 | 进行中：199 个 tRPC 全局角色矩阵、9 个 Hono 清单及 fail-closed 科研/Agent 对象 manifest 已上线 | 非公开接口验证实际具名守卫；新增/删除/改级别、绕开注册器或只写标签不挂守卫都会阻断。199×匿名/用户/专家/管理员共 796 个组合已执行真实全局门禁且不进入 resolver；60 个科研/Agent 叶对象入口已进入 fail-closed manifest。该证据不等于所有入口的 user A/user B 对象授权与拒绝副作用均已逐项核销，跨用户 2xx 仍直接按 P0 处理。 |
| SEC-02 | P0 | 进行中：60 个科研/Agent 叶对象 fail-closed manifest 与核心动态撤权主链已上线 | 项目/成员、文稿/revision/draft、proposal、claim/evidence、来源/语料/上传、咨询、计划及绑定 Agent 已有真实隔离库对象授权覆盖。科研 Agent 只能从当前精确批准计划启动；降权、移除成员或归档项目会在同一事务取消在途任务，旧 Worker 的 CAS 不能回写，移除后 status/events/list 立即隐藏绑定任务。manifest 负责阻断清单漂移，不能替代每个 path/query/body ID 的 user A/user B 置换和拒绝副作用证据；SEC-02 整项仍未核销。 |
| SEC-03 | P0 | 核心会话闭环已上线；HTTPS 属性待 SEC-15 | JWT/本地令牌签名、过期、篡改、认证通道绑定、显式登出吊销、改密与单设备 session version 已有隔离库和公网旧令牌重放回归。HTTP 现状不伪装 `Secure`；备案并切换 HTTPS 后补 HSTS/Secure Cookie 门禁。 |
| SEC-04 | P0 | 进行中：可信代理地址与三类限流桶隔离已上线 | 应用只信任受控 Nginx 覆盖的规范地址头，浏览器伪造 CF/XFF/X-Real-IP 无法轮换桶；tRPC、AI、上传已拆成独立额度。仍需补账户/IP 登录窗口边界、LLM 队列/配额、幂等重放与并发专项；测试不得形成生产压测或 DoS。 |
| SEC-05 | P0 | DS-13 已覆盖主链，待权限扩散 | `/api/chat/stream` 未登录/被顶下线/非法模型/非法 session/同 requestId 换载荷/断流恢复；一次落库、一次配额、错误脱敏。 |
| SEC-06 | P0 | 上传主链已有大小与对象隔离，待恶意夹具 | 研究文件扩展名/MIME/魔数、路径穿越、压缩炸弹、HTML/SVG 活性内容、解析器超时与撤销后不可读；只用无害夹具。 |
| SEC-07 | P0 | 有效 Docker build context 去假绿切片已完成本地门禁，历史与镜像深扫仍待补 | tracked、staged、frontend dist/preview、Playwright test-results/report，以及 `.dockerignore` 过滤后的实际 build context 文本均由同一门禁扫描；未跟踪 backend/frontend 源码和 `.py/.pyi` 不能再旁路。真实 `.env*` 只按路径阻断且绝不读取；超大或二进制伪文本候选按路径 fail-closed；命中只输出路径、规则名和 16 位脱敏指纹。当前切片不冒充完整 Git 历史、最终镜像和持续生产日志扫描；发现真实密钥仍须先轮换。 |
| SEC-08 | P1 | 待实施 | HTTP 安全头基线：CSP、frame、nosniff、Referrer-Policy、Permissions-Policy、缓存；拿到域名和 HTTPS 后再启用 HSTS 与 Secure Cookie。 |
| SEC-09 | P1 | 待实施 | Trivy 扫 Dockerfile/Compose/依赖/最终镜像，生成 CycloneDX/SPDX SBOM；按可达性分诊 critical/high，发布记录镜像/SBOM 摘要。 |
| SEC-10 | P1 | 待实施 | backend/worker 非 root、`no-new-privileges`、cap drop、只读根文件系统、tmpfs、CPU/内存/PID/日志轮转；逐服务验证写路径和健康检查。 |
| SEC-11 | P1 | 待实施 | 固定基础镜像 digest 和第三方 GitHub Action 完整 SHA；工作流默认只读权限，禁止把 PR/event 表达式直接插入 shell。 |
| SEC-12 | P1 | 已有私网和回滚，待主机加固 | MySQL/Redis/backend/worker 私网保持；只暴露 80/未来 443；收紧 SSH 安全组来源、禁密码登录、配置 fail2ban/审计与安全更新窗口。 |
| SEC-13 | P1 | 已有迁移前备份，待恢复演练 | 备份加密、保留期、异机恢复和研究对象卷一致性演练；记录 RPO/RTO，不把备份挂到公网。 |
| SEC-14 | P1 | 待实施 | 依赖漏洞/SBOM/密钥/权限/公网 Playwright 纳入统一发布门禁；失败阻断部署并保留可回滚证据。 |
| SEC-15 | P2 | 待域名 | 域名、TLS 自动续期、80→443 跳转、HSTS 分阶段启用、证书到期告警和外部可用性监控。 |

## 2026-08-08 SEC-01/02 只读审计增量

- 审计时源码曾枚举到 185 个 tRPC 叶过程和 9 个原生 Hono 路由；当前实际根路由随成员 API 增至 196 个叶过程。提交 `4b2d051` 已新增权威逐接口清单、tRPC 权限 metadata 和 `requireAuthenticated/requireAdmin/requireExpert` 具名守卫验证；`verify-conventions` 原先只搜索全局是否出现 `adminProcedure` 的假绿检查已删除。新增/删除接口、修改层级或只改标签不挂守卫都会使根级门禁失败。
- 提交 `bd2b37e` 已把隔离库固化为根级默认门禁：`npm run check` 自动启动仅监听 `127.0.0.1:3307`、使用 tmpfs 的 `subject_agent_test` MySQL，执行 0000→0021 全迁移，运行全部后端测试并在结束后清理测试 Compose 项目；TAP 结果若出现任何 MySQL skip 会直接失败。连续冷启动与完整门禁均为 233 tests（232 pass / 0 fail / 1 个允许的独立 Redis semaphore skip），MySQL skip 为 0。
- SEC-02 已补齐 manuscript/revision/claim/evidence/proposal/draft 的双用户双项目专项：12 组 path/body/nested ID 置换覆盖读取、提交 revision、建主张、挂证据、创建/读取/接受/拒绝/恢复 proposal 和保存 draft；拒绝前后文稿、revision、章节、proposal、proposal sections、主张、证据、draft 与审计快照严格一致。下一步是把 project/source/corpus/upload/plan/Agent 等既有用例汇总到权威逐接口运行时矩阵，而不是继续依赖分散测试名称推断覆盖。
- `project_members` 的邀请、改角色、移除和所有者转移 API 已上线；迁移 0021 将项目所有者/成员用户 ID 扩为与 `users.id` 一致的 `BIGINT UNSIGNED`，并补齐 member→project、member→user、project owner→user 三条外键。所有者转移以事务、版本 CAS 和审计记录完成，确保精确一个 owner。
- 已知成员能力不足现统一为 403，outsider object 保持 404；跨项目 memberId 置换返回 404 且前后成员列表不变。咨询列表已改为 SQL 层按当前用户筛选，其他专家的已存在会话与不存在会话统一 404。corpus ingestion list/byId 也已改成显式客户端白名单，requestKey/inputHash/checkpoint/leaseOwner/内部错误码与正文等控制字段不再出站，只按受控分类生成用户可读提示。公开 health 已去除精确框架/数据库版本和内部模型名，但更细的运维信息分级仍待完成。
- 发布前 `npm audit` 实际发现 5 个直接依赖高危告警。已逐项升级到公告修复版：`@hono/node-server 2.1.0`、`Hono 4.13.1`、`Drizzle ORM 0.45.2`、`PDF.js 6.2.108`、`React Router 7.18.2`，迁移工具同步到兼容的 `drizzle-kit 0.31.10`。其中 Node 适配器在 `1.19.17` 仍有 Windows 编码反斜杠路径穿越中危告警，因而在完整回归保护下单独跨主版本升级到 `2.1.0`；没有执行 `npm audit fix --force`。公开 `/health` 同批移除框架/数据库精确版本，`/health/ready` 只保留粗粒度可用性状态。升级后 `npm audit --omit=dev --audit-level=moderate` 为 0 漏洞；待全量门禁与生产验收通过后再把 SEC-09 状态更新为已缓解；Trivy/SBOM 仍未实施。

## 当前生产安全证据

- 2026-08-06 新版六服务健康；公网首页、登录、数据、SSE、路由、健康与模型选择器 8/8。
- DeepSeek-V4-Flash-0731 快速/思考真实流 2/2；生产台账为 provider usage，思考 token 独立记录。
- 用户、专家、管理员三类账号登录和管理端 LLM 指标 2/2。
- 最近 20 分钟后端日志对项目密钥、Authorization、`reasoning_content`、provider user ID、prompt/answer 模式匹配为 0；该结果只是本轮窗口证据，不替代持续扫描。
- 2026-08-08 提交 `09f08fe` 完成二次生产部署：同步排除全部 `.env*` 与持久数据，生产环境文件保持 `0600`，发布前 staged 密钥/私钥模式命中 0；一键部署迁移前备份和失败自动回滚门禁通过，回滚版本为 `20260808T121341Z`。
- 二次部署后公网专项 5/5、完整生产套件 20/20 均零重试通过，覆盖三角色登录、SSE、DeepSeek 快速/思考、管理端安全元数据和检索纠偏；六服务及 database/model/search ready 全部正常。
- 2026-08-09 提交 `4b2d051` 上线逐接口权限清单。根级全量门禁为 219 tests（199 pass / 20 个需隔离 MySQL 的条件 skip）、129 项后端验证、200 项前端验证、56 项工程规范、54 组单测结构，全部零失败；部署后六服务健康，公网用户登录、管理员真实数据页、用户/专家/管理员独立登录 3/3 零重试通过。该证据只核销 SEC-01 的 tRPC 静态门禁，运行时全角色/对象副作用矩阵和 Hono 清单仍未完成。
- 2026-08-09 提交 `3d002d4` 将 9 个原生 Hono 接口的方法、路径和 public/authed 层级固化为同一份运行时清单；路由只能经 `registerHonoRoute` 注册，SSE 与研究上传在业务处理器执行前统一经过 `requireHonoAuthenticated`，处理器复用同一次会话解析并保留纵深校验。全量门禁为 223 tests（203 pass / 20 个隔离 MySQL 条件 skip）、129 项后端验证、200 项前端验证、57 项工程规范、55 组单测结构，零失败。云端重建后六服务健康、67 张表、21 条迁移、963 种期刊不变；公网登录、真实 SSE、ready、三角色和匿名 SSE/上传拒绝 5/5 零重试通过。SEC-01 剩余项仍是禁止 skip 的全角色运行时矩阵与拒绝副作用证明，不冒充整体核销。
- 2026-08-09 提交 `18e0a6f` 上线 SEC-02 科研成员生命周期首切片。新建隔离库完整迁移 0000→0021，231 项测试为 230 pass / 0 fail / 1 Redis 条件 skip，130/130 后端、200/200 前端、57/57 工程规范及迁移一致性门禁全部通过。生产迁移前 orphan/owner-role mismatch 均为 0；迁移后字段类型和三条外键只读复核通过，六服务健康、67 张表、22 条迁移、963 种期刊不变。运行镜像 backend/frontend 为 `sha256:376c4790...` / `sha256:60a66bfcb...`，回滚点 `20260808T164433Z`；公网登录、真实 SSE、ready、三角色和匿名 SSE/上传拒绝 5/5 零重试，登录用户对自有项目成员列表的只读真实调用确认 22 个项目、1 个成员、精确 1 个 owner。该证据仅核销成员生命周期首切片，不替代剩余文稿/咨询等对象的全矩阵。
- 2026-08-09 提交 `c601cb4` 上线咨询 BOLA 切片：`listMine` 在 SQL 层按 userId 过滤，不再把全站咨询正文读入进程；专家回复先在自己的专家对象空间查询，访问其他专家的真实会话和虚构会话统一返回 404。隔离 MySQL 用两个真实用户、两个真实专家和两条真实会话验证双方列表互不可见，跨专家回复后消息、审计、通知三类快照零变化，合法回复只通知正确用户且审计只保存长度。完整根门禁零失败（232 tests：231 pass / 1 Redis skip；130 后端、200 前端、57 工程规范、57 组单测、19 E2E）。生产回滚点 `20260808T170427Z`，运行镜像 backend/frontend 为 `sha256:dc94372166...` / `sha256:18ae8c6df9...`；六服务、67 表、22 迁移、963 期刊与 ready 正常，公网 5/5，用户/专家咨询列表只读真实调用均成功。近 20 分钟敏感日志模式命中 0，生产密钥仅以容器内非空布尔值核验。
- 2026-08-09 提交 `3e214e9` 上线论文核心对象 IDOR 切片。父项目可访问但 manuscriptId 被换成其他项目对象时，revision/proposal 写入口现统一 404，不再以“版本冲突”掩盖错误语义；真正同文稿的 stale version 仍保持 409。双用户双项目专项覆盖 12 组 ID 置换与八类业务/审计快照零变化；完整隔离库门禁为 233 tests（232 pass / 1 Redis skip）、130 后端、200 前端、57 工程规范、58 组单测和 19 E2E，零失败。生产回滚点 `20260808T171723Z`，运行镜像 backend/frontend 为 `sha256:d8895ea18d...` / `sha256:8a7975795d...`；六服务、67 表、22 迁移、963 期刊及 ready 正常，公网 5/5。普通用户只读真实调用确认 22 个项目、找到 2 个含文稿项目，跨项目 child manuscript 返回隐藏结果；近 20 分钟敏感日志模式命中 0。
- 2026-08-09 提交 `93bc88b` 上线摄取 DTO 最小暴露切片。ingestion list/byId 仅返回任务身份、状态、阶段、版本、处理进度和时间；17 类幂等/哈希/parser/checkpoint/worker 租约/内部错误/操作者字段由测试逐项断言不存在。原始 worker 错误正文不再出站，已知格式/安全/服务错误映射为受控用户提示。完整隔离库门禁仍为 233 tests（232 pass / 1 Redis skip），130 后端、200 前端、57 工程规范、58 组单测和 19 E2E 零失败。生产回滚点 `20260808T172939Z`，运行镜像 backend/frontend 为 `sha256:e0c26578bb...` / `sha256:ed5f9124d4...`；六服务、67 表、22 迁移、963 期刊、ready 与公网 5/5 正常。生产真实只读 DTO 找到 1 个摄取任务，禁止字段可见列表为空；近 20 分钟敏感日志模式命中 0。
- 2026-08-09 提交 `bd2b37e` 关闭默认测试门禁的数据库假绿；公网失败样例又驱动 `27e7f84`、`334539b` 修复模型二级菜单 DOM 重建竞态。最终 Pro 快速/深度思考 2/2、基础公网 5/5 零重试通过；回滚点 `20260808T181859Z`，backend/frontend 镜像为 `sha256:f7205bdc03...` / `sha256:a64e7728ce...`，六服务、67 表、22 迁移、963 期刊正常。DeepSeek 官方模型目录仍无 `deepseek-v4-pro-0807`，稳定 `deepseek-v4-pro` 实调 HTTP 200；最新后端敏感日志模式命中 0。
- 2026-08-09 提交 `27fb5ae` 上线 tRPC 全局角色运行时矩阵：196 个叶接口 × 匿名/用户/专家/管理员共 784 个组合直接执行实际登录、专家、管理员中间件，逐项验证 401/403/放行契约；矩阵在输入解析和 resolver 前停止，避免批量触发写副作用。完整根门禁为 234 tests（233 pass / 0 fail / 1 Redis skip、MySQL skip 0）、130 后端、200 前端、57 工程规范、59 组单测和 19 E2E。生产回滚点 `20260808T183632Z`，backend/frontend 镜像 `sha256:26c2064247...` / `sha256:10c5763299...`，六服务、67 表、22 迁移、963 期刊及公网 5/5 正常，最近 15 分钟敏感日志模式命中 0。SEC-01 的全局角色层已有实质运行时证据；SEC-02 的剩余对象级 user A/B 与通用拒绝副作用仍继续推进。
- 2026-08-09 提交 `91ffccd` 上线研究计划双用户/双项目隔离：跨项目 child manuscript 从 409 修正为不暴露对象的 404，同一文稿真实 stale version 仍为 409；create/list/byId/revise/decide/startRun 的 8 类 ID 置换全部拒绝，计划/版本/Agent run/绑定/来源/命令/节点/审计快照零变化。完整门禁仍为 234 tests（233 pass / 0 fail / 1 Redis skip、MySQL skip 0）。生产回滚点 `20260808T184732Z`，backend/frontend 镜像 `sha256:84fc8e3cb8...` / `sha256:c1cb3f3168...`，六服务、67 表、22 迁移、963 期刊及公网 5/5 正常，最近 15 分钟敏感日志模式命中 0。
- 2026-08-09 提交 `a3e87b5` 上线 SEC-03 核心闭环：token 内 `am` 必须与 local header/OAuth Cookie 载体一致，本地 token 必须带正整数 session version 且账号仍存在；算法降级、缺失时效、跨通道搬运和旧版本均拒绝。显式 logout 用 CAS 只推进一次版本，慢旧请求不能踢掉后续新登录。固定 IP 公网最终 24/24 零重试，退出前复制 JWT 后重放为 401；六服务、67 表、22 迁移、963 期刊正常，近 30 分钟敏感日志模式命中 0。
- 同批 `a37c5a6` 将 SearXNG 调试端口从生产 Compose 移除。真实部署首次因宝塔占用 8888 触发自动回滚，源码修复后二次发布确认 SearXNG 宿主发布端口为 0、宝塔继续占用 8888、联网搜索非空。运行服务现在只对外暴露站点端口，避免面板端口冲突和检索服务意外暴露；域名/IP 继续由目标环境注入。
- 2026-08-09 提交 `2b30a21` 上线绑定科研 Agent 动态撤权：通用 `agentRuns.start` 使用 strict 输入且只创建无项目绑定任务，携带 `researchContext` 的审批旁路真实 tRPC 返回 400；绑定任务唯一从 `researchPlans.startRun` 建立，事务内按 project→member→plan→run 重验 active/write 权限与当前批准 hash。status/events/list 每次按当前成员关系读取，cancel/lease/recover/worker 还要求 active owner/editor。
- 降为 reviewer/viewer、移除成员或归档项目会在成员/项目变更的同一事务把在途绑定 run、running step 和计划节点置为 `cancelled/access_revoked`，清租约并写可重放 status+done 终态。隔离 MySQL 用真实阻塞工具制造 Worker 与 remove 竞态，证明撤权后的工具结果、answer 和 replace event 均无法持久化；重复旧 requestKey 也不能绕过当前成员检查。完整门禁 239 tests（238 pass / 0 fail / 1 Redis skip、MySQL skip 0）、后端 131、前端 200、工程规范 60 全绿。
- 阿里云回滚点 `20260808T220018Z`，运行镜像 backend/frontend 为 `sha256:68e029b4849cc599d1a2ad991e25afd7fe90752723e348d3d8d1d7b7a4ae009c` / `sha256:c4a657fa0a5878e618f67faaca5aa19b35d86aec326510a3043db1d429bd183d`；六服务、68 表、23 迁移、963 期刊与独立发布复验全绿。公网真实双账号撤权专项 1/1、完整主套件最终 24/24 均为 `retries=0`；生产环境文件权限 600，近 30 分钟敏感日志模式命中 0。
- 2026-08-09 提交 `eccce6c` 上线 SEC-04 首切片：后端仅在 `TRUST_PROXY_CLIENT_IP=true` 时接受格式合法的 `X-Subject-Agent-Client-IP`，生产 Nginx 在四个代理入口用 TCP 对端 `$remote_addr` 覆盖该头并停止信任客户端传入的 Cloudflare/XFF/X-Real-IP；tRPC、AI、研究上传分别使用 `trpc/ai/research-upload` 键空间。完整隔离门禁 240 tests 为 239 pass / 0 fail / 1 Redis skip、MySQL skip 0，Nginx `-t` 与秘密扫描全绿。生产两次轮换全部伪造头后的 tRPC 余额连续为 599→598，没有重置；AI/上传首个最小匿名请求余额分别为 11/29，证明三桶互不干扰。回滚点 `20260808T222849Z`，运行镜像 backend/frontend 为 `sha256:e99a49bf93be37ebdf70ec98c390473ca6efd758e35ccad194e779ef069f0c22` / `sha256:15a46d02c9d2a25c26e3465b1d456cb792fa5d609e54af5a3bb0b8ab3009b075`；六服务、68 表、23 迁移、963 期刊和独立发布复验全绿，公网最终 24/24 零重试，近 15 分钟敏感日志模式命中 0。前置 Cloudflare/SLB 时仍须由甲方按官方 CIDR 配置 Nginx `real_ip`，否则按代理出口保守共享额度，不会信任任意外部头。

## 2026-08-10 安全门禁与 B3 交叉证据

- 源码证据基线为提交 `544c8b8`。SEC-01 的全局角色矩阵已随根路由增长为 199 个 tRPC 叶过程 × 匿名/用户/专家/管理员共 796 个组合；SEC-01/02 同批把 60 个科研与绑定 Agent 叶对象入口固化为 fail-closed manifest，清单遗漏或漂移会阻断门禁。全局角色矩阵只证明身份/角色中间件，manifest 只证明对象入口没有脱离覆盖清单；二者都不能替代剩余 user A/user B 对象 ID 置换、撤权竞态和拒绝副作用断言，因此 SEC-01/02 仍保持“进行中”。
- SEC-07 的可重复扫描器已覆盖 tracked、staged、frontend dist/preview、Docker build context 和 Playwright test-results/report，并进入根 `npm check`。扫描器默认不打开或打印真实 `.env` 内容，结果只给文件路径、规则名与脱敏指纹；本切片没有扫描全部 Git 历史或最终运行镜像，不把“当前门禁通过”写成密钥治理整项完成。
- 迁移 0024 为研究计划运行补齐数据库级强血缘：项目、Agent run、计划节点/命令以复合身份约束，阻断跨项目 run/node 直接 SQL 关联。生产迁移后为 25 条迁移、68 张表；这项数据库证据强化 SEC-02，但不替代 API 层授权和撤权后的不可见性测试。
- 本批生产仍为 MySQL、Redis、SearXNG、backend、ingestion-worker、frontend 六服务。backend 与 ingestion-worker 的受控异常分类计数为 0；SearXNG 有 2 条外部检索引擎 traceback，但双检索结果非空，属于外部引擎降级而非全站搜索失败。Nginx/Redis 被通用 `5xx` 正则命中的内容是日志/格式文本误命中，并非已确认 HTTP 5xx；台账保留这一区分，不用粗正则制造假故障或假绿。
- B3 模型 JSON Planner 的权限、严格输入、预算、人工终点和数据库落盘边界已进入同批生产验证，详见 DeepSeek 任务队列。该切片没有让模型决定项目、文稿、来源快照或 actor，也不代表 SEC 整项或完整工具型 Planner 已完成。

## 2026-08-22 SEC-07 有效 Docker context 防假绿增量

- 只读审计发现旧扫描器虽宣称覆盖 Docker build context，实际只枚举 tracked、staged、测试产物，以及未被忽略的私有 `.env*` 路径；普通未跟踪源码完全不进入目标，`.py/.pyi` 也不属于文本候选。当前实现直接复用既有目录 walker、Docker ignore 判定、文本候选、规则扫描、精确 allowlist 与脱敏 fingerprint，从 `.dockerignore` 过滤后的实际工作树枚举全部文本；目录规则作用于后代，最后一个匹配的 negation 决定结果。
- 真实 `.env*` 仍只做 path-only，正文不会进入读取回调、解码或正则；超过 5 MiB 的文本候选与含 NUL 的二进制伪扩展名同样不解码、不扫描正文，改以路径级规则 fail-closed。报告结构继续严格限定为 path、rule 和 16 位不可逆指纹，allowlist loader 对非数组、非法指纹、缺失/短理由 fail-closed，豁免必须精确绑定 path/rule/fingerprint 三元组；运行时变量引用和受审 `openssl rand` 生成式放行未改变。强签名不再因值中任意出现 `test/example` 等词而跳过，敏感赋值只接受完整结构占位值，credential URL 只接受运行时引用或“明确占位密码 + 回环/保留域名”；两个必须保留 Basic-Auth 形状的合成测试 URL 使用精确三元 allowlist，未增加通用 URL 例外。
- 本地临时 Git 仓库回归 12/12，覆盖未跟踪 backend/frontend/Python 凭据、tracked Python、working-tree 单读且 staged index 独立、ignore+negation、真实 env 不读取、超大/二进制伪文本、强签名子串绕过、allowlist loader 与输出脱敏；根目录 `verify:secrets` 为 0 未核销项。五站临时目录、8 个修复脚本、路线图和交付 ZIP 以精确 `.dockerignore` 路径排除，不读取内容，也未扩成 `scripts/*.py` 之类通用盲区。本切片未启动 Docker、数据库或生产连接；完整 Git 历史、最终 OCI 镜像与持续生产日志扫描继续留在 SEC-07/09/14。

## 2026-08-10 摘要/context 出站、撤权与容器证据

- 科研摘要的 create 和每次 retry 都严格要求 `confirmExternalProcessing=true`；事务内重验 active project 与 owner/editor，worker 在 claim/load/renew、每次 provider 外呼前和持久化前再验当前确认者权限。降权/移除/撤权会使旧 worker CAS 失败；不将创建时授权当成永久许可。
- disclosure audit 仅保存 action、项目角色、job 公开 ID、provider alias、policy/confirmation version 与 16 位 input fingerprint，不保存正文、prompt、API key、provider URL/raw body 或用户识别字段。生产真闭环的 create 披露审计恰好 1 条；同键重放不重复记账。
- 摘要/context 读取和 Agent 绑定同时检查 source object/corpus source/head/snapshot/ingestion 精确血缘。生产撤权后 summary nodes 全部 invalidated、锚点清理、packet 失效、Agent answer 不可读；不是只在 UI 隐藏。summary-worker 已启用 read-only root filesystem、`cap_drop=ALL`、`no-new-privileges`、PID 限制与 tmpfs；其他容器仍须按 SEC-10 继续完成最小权限，不据此整项核销。
- 发布后 7 服务健康，208 个 tRPC 叶接口 的 832 角色组合和 69 个科研对象 fail-closed manifest 已进入根门禁；`npm audit --omit=dev --audit-level=high` 为 0。近 30 分钟 backend/ingestion-worker/summary-worker/MySQL/Redis 异常模式计数为 0，前端精确 HTTP 5xx 为 0；SearXNG 的 2 条 traceback/3 次 timeout 来自外部引擎，发布门禁证明双检索均非空。这是本批窗口证据，不替代 SEC-07/09/14 的持续镜像、SBOM 和发布阻断工作。

## 2026-08-10 Word/图片/代码首片安全与发布证据

- 权限总账已随新能力增长到 224 个 tRPC 叶接口、13 个 Hono 入口和 85 个科研对象入口；全局四角色运行矩阵为 896 组合。Word/图片/代码新接口均进入 fail-closed manifest，owner/editor 写、reviewer/viewer 读、outsider 与非成员 admin 不绕过私有项目 ACL。
- 图片上传在读 body 前完成登录与项目/对象血缘校验，原图不入库；清洗服务只持有 HMAC，只连接 internal `image-sanitize` 网络，无 DB/provider 密钥与对象卷。create/retry 每次需明确出站确认，worker 在 claim/load/外呼前/落库前重验 ACL/hash/registry；配额、先 DB 绑定再 publish、同 hash 并发与撤销清正文契约阻断孤儿对象和逐步填盘。
- Word 下载在对象读取/hash 后、发送首字节前二次验证 ACL；导入/导出均使用先数据库绑定、再原子 publish 的状态机，中途失败只保留不可下载/不可 claim 的可恢复记录，不留不可管理文件。导入始终只建待审 proposal，不直改 current revision。
- 代码 Artifact 只接收服务端严格的人工输入 DTO，provenance/hash/校验状态均由服务端派生。AST/compile 校验改为异步受限队列，不再在 Node 事件循环中 `spawnSync`；输入不 import、不安装、不联网、不执行，高风险发现 fail-closed。
- 依赖安全收口后 `npm audit --audit-level=high` 为 0 high/critical，`npm audit --omit=dev` 为 0；保留的 4 个 moderate 仅开发可达，来自 drizzle-kit 0.31.10 的旧 esbuild 链，当前唯一自动建议是破坏性降级，因此未采纳。SEC-09/10/14 仍未整项核销：exact OCI SBOM、Trivy/IaC 扫描、基础镜像 digest 固定、全服务非 root/只读根与统一发布阻断证据仍需继续。

## 2026-08-11 Agent 控制命令与撤权竞态证据

- 权限清单更新为 227 个 tRPC 叶接口、13 个 Hono 入口、88 个科研对象入口；四角色运行时矩阵为 908 个组合。`pause/resume` 登记为 run write，`retryFromNode` 登记为 run+node write；新增、删除、改级别或漏登仍 fail-closed。
- 控制命令在事务内重验 active project、当前 owner/editor 成员、run 创建者和 node lineage，并使用 request key/hash、run/node version CAS。pause 与 worker finalize、成员移除、降权、项目归档竞态均有真实隔离 MySQL 回归；拒绝路径对 run/node/command/event/audit 做零副作用快照。控制 DTO 不返回 answer、prompt、checkpoint、lease、requestKey/hash 或 actor 内部字段，事件/审计仅记录 reason 是否存在及其 hash。
- 提交 `1887b3c` 的本地根门禁为 371/370/0/1、MySQL skip 0，密钥扫描与构建产物扫描无未核销项。生产 10 服务、28 迁移、84 总表（83 应用表）、963 期刊和独立发布复验全绿；固定公网公共+控制+撤权首跑 26/26、单 worker、`retries=0`。近 20 分钟敏感凭据模式全服务命中 0；SearXNG 的 2 条 traceback 属于外部引擎且无 fatal/panic，综合/学术检索仍非空。
- 该证据强化 SEC-01/02 的 Agent 对象授权和撤权闭环，但不代表所有对象级 user A/B、副作用与批处理矩阵已经完成；SEC-09/10/14 的 OCI SBOM、镜像漏洞/IaC 扫描、全服务最小权限及统一发布阻断仍未核销。

## 执行顺序

先完成 SEC-01/02/03/05/07，封住身份、对象与密钥风险；再推进 SEC-06/08/09/10/11；最后完成主机、恢复、CI 和 HTTPS。每批继续执行“源码落盘 → 自动测试 → 部署 → 公网/生产测试 → 证据二次落盘”。
