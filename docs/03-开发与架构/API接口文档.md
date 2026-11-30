# API 接口文档

> 本文档逐条枚举后端对外提供的全部接口，内容直接来自源码（每节标注出处文件）。
> 面向两类读者：需要联调或对接的工程师，以及想知道"系统能做什么"的项目负责人。
> 更新时间：2026-08-01。若接口有改动，请以 `backend/src/api/` 下的源码为准并同步本文档。

2026-09-17 定向更新：统计与收藏接口按Q47至50同步，个人标注及Word下载审计按Q51/52同步；其他节仍保留原日期快照。完整现行权限清单见 `backend/tests/access-control-manifest.test.ts`，Word升级和导出边界见《收藏权限与成果导出验收》，当前事件及下载失败语义见《Word审计与个人标注验收》。

2026-09-19科研执行补充：`researchPlans`返回的计划视图增加`execution`（available、mode、公开modelAlias、confirmationHash）；模型模式下`startRun`必须提供当前`executionConfirmation`，缺少或过期返回PRECONDITION_FAILED且事务零落盘。该确认与计划批准独立，模型配置变化须重新获取计划视图并确认。`agentRuns`视图增加`researchBudget`（模式、输入/输出token、costMicros、unknownCalls及原始限额），节点增加费用累计；这些数值包含未结算调用的保守预留，跨版本不重置。运行快照、模型地址/原始模型名/密钥、提示词与原始usage响应不返回前端；细节见《科研模型节点执行与预算验收》。

---

## 一、前端如何调用（先读这段）

本项目前后端之间用 **tRPC** 通信。前端已经有一个**类型安全的客户端**（见 `frontend/src/lib/api.ts`）：

```ts
import { api } from "@/lib/api";
const result = await api.experts.list.query({ subject: "物理学", page: 1 });
```

- 客户端从 `backend/src/api/root.ts` 导出的 `AppRouter` 类型自动推导所有接口的入参和返回值，写错字段名或类型在编辑器里就会报错。**所以前端开发一般不需要看这份文档**。
- 这份文档主要用于：**联调排查**（确认某个报错是不是权限/参数问题）、**第三方系统对接**（不用 TypeScript 的调用方）、**验收核对**（确认功能背后有真实接口）。

不经过 tRPC 客户端、直接用 HTTP 调用时的规则（tRPC v11 标准协议）：

| 操作类型 | HTTP 方法 | URL 形式 |
| --- | --- | --- |
| query（查询） | GET | `/trpc/experts.list?input={"page":1}`（input 为 URL 编码的 JSON） |
| mutation（写入） | POST | `/trpc/favorites.add`，请求体为 JSON `{"id":3}` |

服务地址：开发环境为 `http://127.0.0.1:8787`（`frontend/src/lib/api.ts` 中 `VITE_API_URL` 的默认值）。返回体外层是 tRPC 信封：成功为 `{"result":{"data":…}}`，失败为 `{"error":{…}}`。

非tRPC业务端点包括流式问答及研究上传、Word和图片等原生HTTP接口，现行清单以`backend/src/hono-access.ts`为准；下方第五、六节保留较早的问答、运维与OAuth说明。Word正文下载为`GET /api/research-word/versions/:versionPublicId/download?projectId=...`，要求有效成员权限并在返回正文前提交审计；HEAD不作为下载，返回405。详见《Word审计与个人标注验收》。

---

## 二、鉴权级别与令牌传递

四种鉴权级别定义在 `backend/src/trpc.ts`，下文表格中的「鉴权」列即指这里：

| 级别 | 谁能调 | 未达标时的报错 |
| --- | --- | --- |
| public | 任何人（含未登录游客） | — |
| authed | 已登录用户 | 401 UNAUTHORIZED「需要登录后访问」 |
| expert | 专家或管理员 | 403 FORBIDDEN「需要专家或管理员权限」 |
| admin | 仅管理员 | 403 FORBIDDEN「需要管理员权限」 |

令牌如何传（`backend/src/trpc.ts` 的 `createContext`，三种任一即可，按此顺序识别）：

1. 请求头 `x-local-auth-token: <JWT>`（本地账号，前端实际用法）；
2. 请求头 `authorization: Bearer <JWT>`（本地账号，等价写法）；
3. Cookie `subject_agent_oauth_session`（OAuth 登录后由服务端种下，httpOnly）。

JWT 由 `localAuth.login` / `localAuth.register` 返回，有效期 **7 天**（`backend/src/api/auth.ts` 的 `signToken`）。

两条与联调相关的特殊行为：

- **单设备登录（互踢）**：本地账号在新设备登录会使旧设备的令牌立即失效，旧设备下一个请求收到 401，message 为「你的账号已在其他设备登录，本设备已自动退出。」（`backend/src/lib/session-version.ts`）。前端靠这句话区分「未登录」和「被顶下线」。
- **生产环境错误脱敏**：数据库等内部错误一律返回「服务繁忙，请稍后重试。」，不含 SQL 与堆栈；业务上有意抛出的错误（如「用户名或密码错误」）原样返回（`backend/src/trpc.ts` 的 `errorFormatter`）。

---

## 三、通用输入与返回约定

`backend/src/api/shared.ts` 定义了两个被多处复用的输入：

- **idInput**：`{ id: 正整数 }`；
- **listInput**：`{ keyword?, subject?, type?, page（默认 1）, pageSize（1–100，默认 20） }`。学科传「全部学科」、类型传「全部类型」等于不过滤。

返回值的通用形态（下文不再逐条重复）：

- 分页列表：`{ items: 行数组, page, pageSize, total }`；
- 简单列表：`{ items }`（部分带 `total`）；
- 写入类：`{ ok: true, id }`（id 为受影响记录的编号）。

下面第四节按 `backend/src/api/root.ts` 的注册顺序，一个子路由一节。

---

## 四、tRPC 子路由明细

### 4.1 analytics — 管理端统计（`backend/src/api/analytics.ts`）

全部为管理员专用统计，服务于管理端各仪表盘页面；导出查询会额外写入操作审计。

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| analytics.trends | query | admin | `{ from?, to?, metric?: usage/tasks }`，整体可省略 | `{ window, metric, additions, days, bySubject, bySource, taskVolume }` | 默认近30天，上海自然日闭区间最长366天；现存浏览记录、提问、收藏、任务及新增账号/资源 |
| analytics.export | query | admin | `{ from?, to?, metric?: usage/tasks, format: json/csv }` | `{ filename, contentType, body, rowCount, exportedAt }` | 同统计口径、单次可重复读快照；CSV及JSON包含范围/来源/时间，生成后审计，不代表全库备份 |
| analytics.llmOps | query | admin | 无 | `{ overall, byFeature, byDay, recentFailures, slowest }` | 近 7 天模型调用监控：成败、平均延迟、首字耗时、召回来源、最慢与最近失败样本 |
| analytics.summary | query | admin | 无 | `{ users, resources, events, experts, pendingResources, database, status }` | 总量卡片；数据库版本与状态是真的执行 `SELECT version()` 得来 |
| analytics.overview | query | admin | 无 | `{ subjects（含真实占比）, subjectsTotal, othersCategories, othersValue, pending:[5 类待办] }` | 概览页学科资源分布 + 五类待审核事项（各带条数与最近一条时间） |
| analytics.userCenter | query | admin | 无 | `{ totalUsers, activeUsers, recentUsers, pendingItems, roles, researchFields, activity }` | 用户中心统计；活跃用户口径＝近 30 天有提问或浏览行为的去重用户 |

### 4.2 auth — 会话与 OAuth 状态（`backend/src/api/auth.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| auth.status | query | public | 无 | `{ enabled, provider, startPath:"/auth/oauth/start" }` | 前端据此决定是否显示"第三方登录"按钮 |
| auth.oauthMe | query | public | 无 | `{ user 或 null }` | 仅当当前请求走 OAuth Cookie 时返回用户，用于 OAuth 回跳后取身份 |
| auth.me | query | authed | 无 | `{ id, name, role }` | 取当前登录用户 |
| auth.logout | mutation | authed | 无 | `{ ok:true }` | 登出（本地令牌由前端自行丢弃；OAuth 登出走 `/auth/oauth/logout`） |

### 4.3 localAuth — 本地账号注册登录与用户管理（`backend/src/api/local-auth.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| localAuth.register | mutation | public | `{ username(2–80), password(8–128), email, displayName?, school?, college?, major?, year?, identity?(student/teacher/researcher/other), phone?(11 位手机号), researchField?, advisor?, bio? }` | `{ ok, user:{id,name,role}, token }` | 注册并直接登录；用户名重复报 409 CONFLICT「用户名已存在」 |
| localAuth.login | mutation | public | `{ username, password }` | `{ ok, user, token }` | 登录；同时把会话版本 +1，旧设备被踢下线；错误统一为「用户名或密码错误」 |
| localAuth.resetPassword | mutation | public | `{ username, email }` | `{ ok, message }` | 找回密码＝**登记申请**并通知所有管理员人工核实代重置（未接邮件服务前不允许凭邮箱直接改密）；无论账号是否存在都返回同样话术，防探测 |
| localAuth.adminResetPassword | mutation | admin | `{ userId }` | `{ ok, tempPassword }` | 管理员生成临时密码并把该用户所有设备踢下线，临时密码线下告知 |
| localAuth.currentUser | query | authed | 无 | `{ id, name, role }` | 同 auth.me |
| localAuth.profile | query | authed | 无 | `{ user, profile 或 null }` | 取本人资料（学校、院系、研究方向等） |
| localAuth.updateProfile | mutation | authed | 与 register 的资料字段相同（全部可选） | `{ ok, id }` | 修改本人资料，不存在则创建 |
| localAuth.listUsers | query | admin | 无 | `{ items:[{id,username,displayName,email,role,lastLoginAt,createdAt,source:"local"/"oauth"}], total }` | 用户管理列表；含 OAuth 用户，`source` 字段让前端对 OAuth 账号禁用改密等仅本地账号支持的操作 |
| localAuth.setRole | mutation | admin | `{ userId, role: user/admin/expert }` | `{ ok, userId, role }` | 改角色并立即踢下线强制重登（否则旧 JWT 里的角色还能用 7 天）；不允许取消自己的管理权限 |

### 4.4 publications — 用户学术成果（`backend/src/api/publications.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| publications.list | query | admin | 无 | `{ items }` | 全部成果（审核队列） |
| publications.listMine | query | authed | 无 | `{ items }` | 个人中心：本人提交的成果及审核状态 |
| publications.submit | mutation | authed | `{ title, publicationType, authors?, journal?, publicationYear?(1900–2200), url?, description? }` | `{ ok, id }` | 提交成果，初始状态 pending |
| publications.approve | mutation | admin | `{ id }` | `{ ok, id }` | 审核通过 |
| publications.reject | mutation | admin | `{ id }` | `{ ok, id }` | 驳回 |

### 4.5 resources — 学科资源（`backend/src/api/resources.ts`）

资源类型枚举：paper / textbook / reference / video / news / frontier。

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| resources.list | query | public | listInput | 分页列表 | 前台资源列表，只返回已发布（published）；关键词匹配标题/作者/简介 |
| resources.unifiedSearch | query | public | `listInput + { type?, fromYear?, toYear? }` | 跨源分页列表 | 统一检索已发布资源与期刊/数据库导航，返回来源类型、来源机构、详情路径；年份筛选按资源出版年或导航最新期次年份执行 |
| annotations.listMine / listAllMine | query | authed | `{ resourceId }` / `{ page?, pageSize? }` | 个人标注 | 仅返回本人标注；集中列表保留下架资源的笔记及总数，标题/学科置null并返回`availability=unavailable`；公开资源为`available` |
| annotations.create / update / remove | mutation | authed | 资源或标注标识、标注内容 | 个人标注写入 | 创建须事务内锁定已发布资源；本人更新和删除不受来源下架影响，均校验内容长度或对象归属，不修改公共资源 |
| stats.overview | query | authed | 无 | 个人统计 | 返回当前用户收藏、标注、浏览、成果、报名及反馈数量 |
| runtimeExport.dataDictionary | query | admin | 无 | 运行数据字典 | 返回安全元数据白名单、字段类型、来源和范围，不含正文、密钥、令牌或向量 |
| runtimeExport.export | query | admin | 导出对象、格式、筛选条件、分页 | 运行数据导出 | 导出资源检索、可见图谱、审计日志和科研文稿台账的安全元数据，并附 `exportedAt` |
| resources.adminList | query | admin | listInput + `status?(pending/published/rejected/draft/archived)` | 分页列表 | 管理端列表，可按状态过滤出「待审核」队列 |
| resources.byId | query | public | `{ id }` | 资源行 | 详情；未发布的按不存在处理（防猜 id 看草稿），404「资源不存在」 |
| resources.create | mutation | admin | `{ title, subject, resourceType, author?, description?, url?, coverImage?, tags?, sourceName?, doi?, publicationYear?, citations?, isFeatured? }` | `{ ok, id }` | 新建（直接置为已发布） |
| resources.update | mutation | admin | `{ id }` + 上述字段全部可选 | `{ ok, id }` | 编辑 |
| resources.approve | mutation | admin | `{ id }` | `{ ok, id }` | 审核通过（状态改 published） |
| resources.reject | mutation | admin | `{ id }` | `{ ok, id }` | 驳回（状态改 rejected，前台隐藏） |
| resources.remove | mutation | admin | `{ id }` | `{ ok, id }` | 物理删除 |

### 4.6 experts — 专家学者（`backend/src/api/experts.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| experts.list | query | public | listInput | 分页列表，每行附 `publicationsCount, projectsCount, consultationCount`（真实统计） | 专家列表，按影响力排序，只含在展示中（isActive）的专家 |
| experts.byId | query | public | `{ id }` | 专家行 | 详情；已停用的对外视同不存在（防 id 枚举） |
| experts.myProfile | query | expert | 无 | 专家行 | 专家工作台：取本人档案；未绑定档案报 404 |
| experts.updateMine | mutation | expert | `{ title?, institution?, bio?, phone?, office?, researchAreas? }` | `{ ok, id }` | 专家自改档案。**白名单字段**：verified、influenceScore、姓名、学科等不允许本人改（防"自我加冕"，源码注释有说明） |
| experts.create | mutation | admin | `{ name, title, institution, subject, bio?, researchAreas?, avatarUrl?, email?, phone?, office?, publications?, projects?, influenceScore?, verified?, isActive? }` | `{ ok, id }` | 管理员新建专家 |
| experts.update | mutation | admin | `{ id }` + 上述字段全部可选 | `{ ok, id }` | 管理员编辑（可改全部字段） |
| experts.consult | mutation | authed | `{ id, topic(5 选 1：研究方向指导/论文写作建议/课题申报咨询/实验设计讨论/学术合作洽谈), question, attachments?(≤5 个 {name,size,type}) }` | `{ ok, id, sessionId, expertId, userId }` | 向专家发起咨询；会话 id 固定为 `expert-<专家id>-user-<用户id>`，并站内通知该专家 |
| experts.remove | mutation | admin | `{ id }` | `{ ok, id }` | **软删除**：置 isActive=false，前台隐藏但数据保留 |

### 4.7 events — 学术活动（`backend/src/api/events.ts`）

活动类型枚举：conference / competition / salon / forum / seminar / workshop。

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| events.list | query | public | listInput（type 可传活动类型或「全部活动」） | 分页列表，每行附 `registrationCount`（pending+approved 的报名数） | 前台活动列表，只含已发布 |
| events.adminList | query | admin | 同上 | 同上 | 管理端列表，含草稿与已归档 |
| events.byId | query | public | `{ id }` | 活动行 + registrationCount | 详情，只放行已发布，404「活动不存在」 |
| events.calendar | query | public | `{ id }`，严格对象 | `{ filename, mimeType, content }` | 已发布活动RFC5545日历快照；稳定UID/审计序号，UTC准确时刻；下架404，不含报名人数据 |
| events.create | mutation | admin | `{ title, subject, eventType, location, startsAt, endsAt?, organizer, coOrganizer?, officialUrl, noticeUrl, registrationUrl, materialsUrl?, registrationDeadline, agenda[1..30], guests[1..30], participationNotes, feeInfo, contactInfo, changeNotice?, coverImage?, capacity?, description, status? }` | `{ ok, id }` | 新建（默认直接发布）；外链必须为 HTTPS，报名截止日不得晚于开始时间 |
| events.update | mutation | admin | `{ id }` + 上述字段全部可选 | `{ ok, id }` | 编辑；公开时间/地点/标题/说明变更、下架或恢复同事务通知待审核/已通过报名者；原值重放不重复通知 |
| events.remove | mutation | admin | `{ id }` | `{ ok, id }` | **软归档**：将活动置为 archived，公开页隐藏但保留报名和审计记录；补齐发布信息后可恢复 |

工作坊（`eventType=workshop`）发布/恢复时还必须完整提交：`workshopLearningObjectives[1..20]`、`workshopAudienceLevel(beginner/intermediate/advanced/mixed)`、`workshopPrerequisites`、含至少一名 `instructor` 的 `workshopInstructors[1..40]`、`workshopSetupItems[1..50]`、`workshopHandsOnTasks[1..40]`、`workshopMaterials[1..40]`、`workshopExpectedOutputs[1..20]`，以及 `sourceName/sourceUrl/rightsNote`。实际成果摘要与官方成果入口可在活动后补充。官方链接只接受不含用户凭据的 HTTPS；切换到竞赛、沙龙、论坛、研讨会或工作坊这五个深化类型时必须重新提交来源三项，其他类型的专属字段由服务端清空。会议沿用共用 `officialUrl/noticeUrl` 来源合同，不误用深化类型来源三项。0044 前已发布但不完整的工作坊可逐项修复，首次编辑会撤销旧核验时间；发布恢复和已符合当前合同的记录不得退化。

### 4.8 frontier — 前沿动态（`backend/src/api/frontier.ts`）

动态类型枚举：conference / report / news / standard / trend。

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| frontier.list | query | public | listInput | 分页列表 | 前沿动态列表，按发布时间倒序 |
| frontier.adminList | query | admin | listInput | 分页列表（含草稿/归档） | 管理端核验与归档状态总览 |
| frontier.byId | query | public | `{ id }` | 动态行 | 仅 published 详情，404「前沿动态不存在」 |
| frontier.create | mutation | admin | 共用必填 `{ title, subject, newsType, sourceName, sourceUrl(HTTPS), summary, body, highlights[1..30], rightsNote, publishedAt }`，再叠加类型专属字段 | `{ ok, id }` | 新建并核验来源；报告需作者/报告号/方法/文件入口，标准需标准号/发布机构/实施日期/文件入口，会议需关联会议官方入口，趋势需作者/方法/至少两条证据 |
| frontier.update | mutation | admin | `{ id }` + 上述字段全部可选 | `{ ok, id }` | 合并旧值后重新执行完整类型契约，不能借局部更新绕过必填来源 |
| frontier.remove | mutation | admin | `{ id }` | `{ ok, id }` | 软归档并从公开列表/详情隐藏，保留审计血缘 |

### 4.9 graph — 知识图谱（`backend/src/api/graph.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| graph.subjectMap | query | public | `{ subject?, depth?(1–4，默认 3), scale?(1–10，默认 3) }` | `{ nodes:[{id,label,kind,link,description}], edges:[{from,to}], scope }` | 图谱数据。不传学科＝全景图（中心＋各学科＋头部专家）；传学科＝该学科的专家/期刊/资源/前沿真实关联。depth 控制层级（1 核心，2 +资源与前沿，3 +研究方向，4 +资源关键词），scale 控制每类节点数量。节点自带前台详情页链接 |

### 4.10 databases — 期刊与数据库导航（`backend/src/api/databases.ts`）

条目类型枚举：database / journal / repository / platform；访问方式：campus / public / subscription。

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| databases.list | query | public | listInput | 分页列表 | 期刊/数据库列表。**同一接口分身份**：游客只见已发布，管理员登录调用则含未发布（源码注释：防草稿外泄） |
| databases.byId | query | public | `{ id }` | 条目行 | 详情，非管理员只放行已发布，404「期刊或数据库不存在」 |
| databases.create | mutation | admin | `{ name, subject, databaseType, englishName?, issn?, cn?, publisher?, publicationPeriod?, language?, description?, url?, submissionUrl?, logoUrl?, accessType?, isCore?, sortOrder? }` | `{ ok, id }` | 新建（直接发布） |
| databases.update | mutation | admin | `{ id }` + 上述字段全部可选 | `{ ok, id }` | 编辑 |
| databases.remove | mutation | admin | `{ id }` | `{ ok, id }` | 物理删除 |

### 4.11 faqs — 常见问题（`backend/src/api/faqs.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| faqs.list | query | public | listInput（type＝分类） | 分页列表 | 前台帮助中心，只含已发布 |
| faqs.adminList | query | admin | listInput | 分页列表 | 管理端，含草稿 |
| faqs.create | mutation | admin | `{ category, question, answer, subject?, sortOrder?, published? }` | `{ ok, id }` | 新建 |
| faqs.update | mutation | admin | `{ id }` + 上述字段全部可选 | `{ ok, id }` | 编辑 |
| faqs.remove | mutation | admin | `{ id }` | `{ ok, id }` | 删除 |

### 4.12 feedback — 用户反馈（`backend/src/api/feedback.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| feedback.list | query | admin | 无 | `{ items }` | 全部反馈（处理队列） |
| feedback.listMine | query | authed | 无 | `{ items }` | 个人中心：本人反馈及管理员回复 |
| feedback.submit | mutation | authed | `{ feedbackType(suggestion/bug/complaint/praise，默认 suggestion), title?, content }` | `{ ok, id }` | 提交反馈 |
| feedback.reply | mutation | admin | `{ id, adminReply }` | `{ ok, id }` | 回复并结单（状态改 resolved），同时给提交人发站内通知 |

### 4.13 browse — 浏览记录（`backend/src/api/browse.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| browse.record | mutation | authed | `{ module(5 选 1：学科资源/期刊导航/学术活动/专家学者/前沿动态), itemId, title, subject? }` | `{ ok }` | 前台详情页访问时打点；同一条目重复访问只刷新时间不重复记录 |
| browse.listMine | query | authed | 无 | `{ items }`（最近 30 条） | 个人中心浏览记录 |

### 4.14 favorites — 资源收藏（`backend/src/api/favorites.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| favorites.listMine | query | authed | 无 | `{ items }`（联查出资源标题、学科、类型、作者） | 本人且资源当前已发布的收藏；下架后不返回元数据或空壳，历史收藏记录保留 |
| favorites.add | mutation | authed | `{ id }`（资源 id） | `{ ok, id, alreadyExisted }` | 锁定已发布资源后幂等添加；同人重复收藏返回原ID；未发布与不存在均404 |
| favorites.remove | mutation | authed | `{ id }`（资源 id） | `{ ok, id }` | 取消收藏（只能删自己的，按 userId+resourceId 匹配） |

### 4.15 reviews — 平台用户评价（`backend/src/api/reviews.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| reviews.featured | query | public | 无 | `{ items }` | 首页精选评价，按点赞数排序 |
| reviews.list | query | admin | 无 | `{ items }` | 全部评价（管理） |
| reviews.submit | mutation | authed | `{ rating(1–5), content }` | `{ ok, id }` | 提交评价 |
| reviews.approve | mutation | admin | `{ id }` | `{ ok, id }` | 审核发布 |
| reviews.feature | mutation | admin | `{ id, featured }` | `{ ok, id }` | 设/撤精选 |
| reviews.like | mutation | authed | `{ id }` | `{ ok, id, likes }` | 点赞；数据库唯一键去重，重复点赞报 409「你已经赞过这条评价」 |
| reviews.remove | mutation | admin | `{ id }` | `{ ok, id }` | 删除评价及其点赞记录 |

### 4.16 journalReviews — 期刊投稿评价（`backend/src/api/journal-reviews.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| journalReviews.published | query | public | `{ databaseId?, journalName? }` | `{ items }` | 期刊详情页展示已过审的投稿评价 |
| journalReviews.list | query | admin | listInput + `status?(pending/approved/rejected)` | 分页列表 | 审核队列，关键词匹配期刊名/提交人 |
| journalReviews.submit | mutation | authed | `{ journalName, reviewCycle, acceptanceExperience(10–5000 字), pitfalls(5–3000 字), rating(1–5，默认 5), databaseId? }` | `{ ok, id }` | 提交投稿经验，初始 pending |
| journalReviews.listMine | query | authed | 无 | `{ items }` | 个人中心：本人投稿评价与审核状态、驳回原因 |
| journalReviews.approve | mutation | admin | `{ id, adminNotes? }` | `{ ok, id }` | 通过并站内通知提交人 |
| journalReviews.reject | mutation | admin | `{ id, adminNotes? }` | `{ ok, id }` | 驳回，意见随站内通知带给提交人 |

### 4.17 reports — 资源举报（`backend/src/api/reports.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| reports.list | query | admin | 无 | `{ items }` | 全部举报（处理队列） |
| reports.listMine | query | authed | 无 | `{ items }` | 个人中心：本人举报及处理结果，不暴露他人举报 |
| reports.submit | mutation | authed | `{ resourceId, reason, description? }` | `{ ok, id }` | 举报资源 |
| reports.resolve | mutation | admin | `{ id, adminReply? }` | `{ ok, id }` | 结单并站内通知举报人 |

### 4.18 partners — 合作伙伴（`backend/src/api/partners.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| partners.list | query | public | 无 | `{ items }` | 首页合作伙伴（仅 visible） |
| partners.adminList | query | admin | 无 | `{ items, total }` | 管理端全量（含已隐藏，便于恢复展示） |
| partners.create | mutation | admin | `{ name, partnerType?, description?, logoUrl?, websiteUrl?, subject?, address?, contact?, sortOrder?, visible? }` | `{ ok, id }` | 新建 |
| partners.update | mutation | admin | `{ id }` + 上述字段全部可选 | `{ ok, id }` | 编辑 |
| partners.remove | mutation | admin | `{ id }` | `{ ok, id }` | **软删除**：置 visible=false |

### 4.19 friendLinks — 友情链接（`backend/src/api/friend-links.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| friendLinks.list | query | public | 无 | `{ items }` | 页脚友链（仅 visible） |
| friendLinks.adminList | query | admin | 无 | `{ items, total }` | 管理端全量（含隐藏） |
| friendLinks.create | mutation | admin | `{ name, url, description?, sortOrder?, visible? }` | `{ ok, id }` | 新建 |
| friendLinks.update | mutation | admin | `{ id }` + 上述字段全部可选 | `{ ok, id }` | 编辑（隐藏＝update 里改 visible） |
| friendLinks.remove | mutation | admin | `{ id }` | `{ ok, id }` | **物理删除**（隐藏语义已由 update 承担，源码注释有说明） |

### 4.20 chat — 智能问答（非流式）（`backend/src/api/chat.ts`）

> 前端问答页实际使用的是第五节的流式端点 `POST /api/chat/stream`；`chat.ask` 是保留的非流式路径，两者共用同一套检索、护栏与落库逻辑。
> 注意：当前 `chat.ask` 源码中系统提示词引用了后面才声明的 `toolBlock` 变量（chat.ts 第 80 行引用、第 93 行声明），在模型已配置时会走进失败兜底文案，属于已知缺陷；联调一律以流式端点为准。

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| chat.models | query | public | 无 | `{ models:[{id,label,…}] }` | 可选模型列表；只含 id 与显示名，**不含接口地址与密钥** |
| chat.ask | mutation | authed | `{ question, sessionId(默认 "guest"，禁止 "expert-" 前缀), subject?, mode(general/subject), feature(6 选 1，默认综述辅助), webSearch(默认 false) }` | `{ answer, citations, input }` | 一次性返回完整回答；sessionId 禁用 expert- 前缀是为了防止把消息注入专家咨询线程（源码注释有说明） |
| chat.history | query | authed | `{ sessionId? }` | `{ userId, items }` | 本人问答历史，可按会话过滤 |

### 4.21 consultations — 专家咨询（`backend/src/api/consultations.ts`）

咨询消息与 AI 问答共用 chat_messages 表，靠会话 id 前缀 `expert-<专家id>-user-<用户id>` 区分域。

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| consultations.list | query | admin | 无 | `{ items }` | 全部咨询消息 |
| consultations.listMine | query | authed | 无 | `{ items }` | 本人参与的咨询 |
| consultations.listAssigned | query | expert | 无 | `{ items }` | 专家工作台：只看分配给本人的咨询（按会话前缀过滤）；管理员看全部；未绑定专家档案报 403 |
| consultations.reply | mutation | expert/admin | `{ sessionId, content }` | `{ ok, id }` | 专家或管理员代回复。收件人**只从真实会话解析**、不接受调用方指定（防止把回复指到无关用户名下）；消息写入共享咨询线程并通知提问用户，审计记录保留实际 `actorId/actorRole` |

### 4.22 registrations — 活动报名（`backend/src/api/registrations.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| registrations.list | query | admin | 无 | `{ items }`（联查活动标题） | 报名审核队列 |
| registrations.listMine | query | authed | 无 | `{ items }`，含活动状态、时间/地点/截止/变更说明、`reviewNote`、`reviewedAt`、`handledAt`及`canCancel` | 仅本人；未公开活动保留报名状态，隐藏当前私有详情 |
| registrations.byEvent | query | authed | `{ id(活动 id) }` | `{ registration: { id, status, reviewNote, reviewedAt, submissionVersion } \| null }` | 已发布活动的本人报名，不暴露其他用户；下架404 |
| registrations.enroll | mutation | authed | `{ id(活动 id), userEmail?(≤160), note?(≤2000 字) }` | `{ ok, id, status:"pending", submissionVersion }` | 锁活动后复核已发布、未开始、未截止及pending+approved名额；0不限。cancelled可复用原记录重新待审并生成新提交版本，其余已有状态409；审计同事务 |
| registrations.cancel | mutation | authed | `{ id(报名 id), submissionVersion }` | `{ ok, id, status:"cancelled" }` | 本人pending/approved且未开始可取消释放名额；跨用户404，同一提交版本重复取消幂等；下架仍允许按同规则取消 |
| registrations.approve | mutation | admin | `{ id, submissionVersion }` | `{ ok, id }` | 活动可用且未开始的pending通过并记录`reviewedAt`，审核/通知/审计同事务；同一提交版本相同决定无重复写入，相反决定409 |
| registrations.reject | mutation | admin | `{ id, submissionVersion, reason(必填≤500字) }` | `{ ok, id }` | pending驳回并持久化`reviewNote`、`reviewedAt`，原因同步进入审核日志和站内通知；审核/通知/审计同事务；同一提交版本相同决定无重复写入，相反决定409 |

报名提交版本随`list`、`listMine`、`byEvent`返回，取该记录最新enroll/reactivate审计ID，历史种子为0。审核/取消必须携带读取到的版本，服务端在活动与报名行锁内先检查版本；取消重报后旧请求返回409而不能误处理新申请。滚动更新旧前端会收到400并要求刷新，不能省略字段降级绕过。活跃报名的提交审计是版本依据，不得单独清理。

### 4.23 expertApplications — 专家入驻申请（`backend/src/api/expert-applications.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| expertApplications.list | query | admin | 无 | `{ items }` | 审核队列 |
| expertApplications.listMine | query | authed | 无 | `{ items }` | 仅返回当前登录用户自己的申请及状态、审核说明 |
| expertApplications.submit | mutation | authed(user) | `{ name, title, institution, subject, email, bio?, researchAreas?, phone?, publications?, degrees? }` | `{ ok, id, status: "pending" }` | 仅允许 active 且已完成邮箱验证的普通用户提交；`pending/reviewing/approved` 申请不可重复提交，`rejected` 后可补充材料重新提交；服务端事务锁保护并发重复写入 |
| expertApplications.approve | mutation | admin | `{ id, adminNotes? }` | `{ ok, id }` | 仅可处理 `pending/reviewing` 且账号仍为已验证普通用户的申请；同一事务内创建/更新专家档案、同步 users/local_users 为 expert、失效旧会话并通知（管理员不得审核自己的申请） |
| expertApplications.reject | mutation | admin | `{ id, adminNotes(必填) }` | `{ ok, id }` | 仅可处理 `pending/reviewing` 申请，保存驳回原因并通知申请人；重复或并发处理返回 `CONFLICT` |

### 4.24 notifications — 站内通知（`backend/src/api/notifications.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| notifications.listMine | query | authed | 无 | `{ userId, items(最近 30 条), unreadTotal }` | 通知面板；未读数单独统计保证徽标准确 |
| notifications.listAll | query | admin | 无 | `{ items }` | 管理端查看全部通知 |
| notifications.create | mutation | admin | `{ title, content, userId?, notificationType(默认 "system") }` | `{ ok, id }` | 管理员手动发通知（业务通知多由各接口自动触发，见 `backend/src/db/notify.ts`） |
| notifications.markAllRead | mutation | authed | 无 | `{ ok, userId }` | 全部标已读（只操作本人的） |
| notifications.markRead | mutation | authed | `{ id }` | `{ ok, userId, id }` | 单条标已读（按 id+userId 匹配，动不了别人的） |

### 4.25 settings — 模型配置（`backend/src/api/settings.ts`）

| 接口 | 类型 | 鉴权 | 输入 | 返回（摘要） | 用途 |
| --- | --- | --- | --- | --- | --- |
| settings.getLLM | query | admin | 无 | `{ config, updatedAt, maxTokensCeiling }` | 读取模型配置；maxTokensCeiling 是环境变量 `LLM_MAX_OUTPUT_TOKENS` 决定的运行时封顶值，表单存更大的值实际也会被压到它 |
| settings.updateLLM | mutation | admin | `{ provider, modelName, endpoint?, recallLimit(1–50), citationStrategy(required/on-demand), safetyEnabled, temperature(0–2), maxTokens(128–32768) }` | `{ ok, config }` | 保存配置（存入 site_settings 表，键 `llm.config`） |
| settings.testLLM | mutation | admin | 同上（整体可选） | `{ ok, model, latencyMs, sample }` 或 `{ ok:false, message }` | 连通性测试；带入参＝用表单当前值测（未保存也能验证），不带＝用库里已保存配置。密钥始终取服务端环境变量 `LLM_API_KEY`，不经前端 |

---

## 五、流式问答 POST /api/chat/stream（SSE 事件流契约）

出处：`backend/src/api/chat-stream.ts`（在 `backend/src/index.ts` 第 51 行挂载）。这是全站唯一的非 tRPC 业务端点，问答页的"打字机式"回答就来自它。

### 请求

- 方法与地址：`POST /api/chat/stream`，请求体为 JSON；
- 鉴权：必须登录，令牌传法与 tRPC 相同（见第二节）；
- 请求体字段（zod 校验，`chat-stream.ts` 第 19–33 行）：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| question | string | 是 | 用户问题，至少 1 字 |
| sessionId | string | 否（默认 "guest"） | 会话标识；**禁止 `expert-` 前缀**（那是专家咨询域的命名空间），违反直接 400 |
| subject | string | 否 | 学科名，配合 mode="subject" 时生效 |
| mode | "general" / "subject" | 否（默认 general） | 通用版 / 学科专业版 |
| feature | 枚举（综述辅助/选题研判/大纲梳理/文稿润色/格式校验/引注核查） | 否 | 用户选中的功能按钮；不传则由后端意图判定自动决定，判定过程对用户不可见 |
| webSearch | boolean | 否（默认 false） | 是否联网检索；检索失败不影响回答主流程，会在结尾追加一条说明 |
| modelId | string(≤40) | 否 | 只接受服务端模型注册表里的 id；**接口地址与密钥一律由服务端决定，绝不从前端取**。用户指定的模型失败时如实报错、不静默换模型；未指定时走自动降级链 |

### 未进入流式前的普通 JSON 错误（HTTP 状态码区分）

| 状态码 | 含义 | 响应体 |
| --- | --- | --- |
| 401 | 未登录 | `{ ok:false, message:"需要登录后访问" }` |
| 400 | 参数不合法 | `{ ok:false, message:"请求参数不正确" }` |
| 429 | 每日额度用完（默认每人每天 50 次，`LLM_DAILY_QUOTA` 可调，见 `backend/src/lib/llm-guard.ts`）或被 IP 限流 | `{ ok:false, message:"今日提问次数已达上限（50 次）…" }` |
| 503 | 模型未配置 | `{ ok:false, message:"智能问答服务正在接入中…" }` |

### SSE 事件流（响应头 `content-type: text/event-stream`）

| 事件名 | data（JSON） | 语义 |
| --- | --- | --- |
| `delta` | `{ "text": "…" }` | 一段增量文本，前端按到达顺序拼接显示。回答被自动截断（输出循环重复、达到长度上限）或联网检索失败时，说明文字也以 delta 形式追加在结尾 |
| `error` | `{ "message": "…" }` | 生成过程中失败（模型端点报错、降级链全部不可用等）。message 是给用户看的可读文案；具体原因写入管理端可见的调用台账（analytics.llmOps） |
| `done` | `{ "citations": [{documentId?, title, url?}] }` | 结束事件，**无论成功失败都会发**，携带本次回答引用的知识库文档、平台数据与网页来源。前端收到 done 即可解除"生成中"状态 |

结束语义补充：问题与最终回答（含失败兜底文案）都会落库到 chat_messages，刷新页面后历史可复原；每次调用无论成败都会写入 llm_call_logs 台账（延迟、首字耗时、召回来源、失败原因），供 `analytics.llmOps` 展示。

限流：该端点单独按 IP 限流，默认 **12 次/分钟**（`RATE_LIMIT_AI_PER_MIN`，`backend/src/index.ts` 第 48 行）。

---

### 5.1 科研全文证据区域（2026-08-09 补充）

| Procedure | 类型 | 权限 | 输入 | 关键行为 |
| --- | --- | --- | --- | --- |
| `researchClaims.attachChunkEvidence` | mutation | 项目 editor/owner | `{ projectId, claimId, chunkId, supportType }` | 客户端不能提交 locator/excerpt/hash；服务端从同项目、已完成且 active 的真实 chunk 派生证据区域，重复请求幂等 |
| `researchClaims.evidenceById` | query | 项目 read | `{ projectId, evidenceId }` | 每次读取重新校验来源授权、摄取状态和内容 hash；可用时返回精确解析分片，撤权/失效时只返回安全定位状态而不返回正文 |
| `researchClaims.attachEvidence` | mutation | 项目 editor/owner | 原元数据参数 | 继续支持 metadata/abstract 等非全文证据；`evidenceKind=fulltext` 明确拒绝，全文只能从真实解析分片关联 |

`researchClaims.list` 对 claim/evidence 使用字段白名单，不再展开数据库整行。全文正文不随列表返回；页面只有在用户点击“查看证据区域”后才调用 `evidenceById`。该能力是解析文本 chunk 回看，不等同于 PDF 原页高亮或 bbox viewer。

### 5.2 科研 Agent 启动与动态撤权（2026-08-09 补充）

| Procedure | 类型 | 权限 | 关键契约 |
| --- | --- | --- | --- |
| `agentRuns.start` | mutation | 登录用户 | 只创建无项目绑定的通用任务；输入为 strict schema，携带 `researchContext` 返回 400，不能绕过研究计划批准 |
| `researchPlans.startRun` | mutation | 项目 owner/editor | 绑定科研任务的唯一公开入口；事务内重新校验 active 项目、当前 write 成员、当前精确 approved plan/version/hash 和冻结文稿 revision |
| `researchPlans.setApprovalPolicy` | mutation | 项目 owner/editor | 仅当前active草稿，绑定计划版本/hash与请求key创建新不可变草稿；只改节点requiresUserApproval，终点review不能取消；权限/移头/审计同事务，详见《研究计划节点确认策略》 |
| `agentRuns.proposeReplan` | mutation | 本人运行且项目owner/editor | paused任务，严格区分node/plan；plan须提交运行视图的planVersionPublicId及planContentHash，不带nodeId；替换另带operation=replace、targetReplanId、expectedTargetConstraintHash，服务端重放已批准血缘确定当前可纠正项；生成候选预览不执行，不重置预算，详见《研究运行全局约束修订》《研究运行全局约束纠正》 |
| `agentRuns.replans` / `agentRuns.decideReplan` | query / mutation | 本人运行及项目读/写权限 | 预览包含scope、targetNodeKey和本人约束原文；批准重校验候选hash/影响节点后切换不可变版本，仍须显式恢复；审计/事件只保留hash与安全状态 |
| `agentRuns.status/events/list` | query | 任务本人 + 当前项目 read | 无绑定任务仍按本人可见；绑定任务每次重验当前成员关系，成员移除后直链 404 且列表在 SQL 层排除，不先读取 answer |
| `agentRuns.modelCalls` | query | 任务本人 + 当前项目 read | 运行UUID、afterId及limit分页读取模型调用用量与可核对状态；不返回原始账本或模型内容 |
| `agentRuns.reconcileModelCall` | mutation | 任务本人 + 当前项目 write | 已停止且释放租约、原调用超时窗口已结束后，凭运行版本与幂等key按人工回执或预留全额记账；审计同事务，不重发/恢复正文；详见《科研调用人工对账与恢复》 |
| `agentRuns.generateReplan` | mutation | 任务本人 + active项目owner/editor | 已确认模型运行在最终review暂停后，从当前成功draft及1至200字符反馈创建持久建议生成任务；精确run/node/plan/hash绑定，不接受正文、配置或候选计划；见《模型生成草稿重做方案》 |
| `agentRuns.replanGenerations` | query | 任务本人 + 当前项目read | 最多20条生成历史分页；授权反馈/建议、关联预览与安全记账状态，来源失效后隐藏派生正文 |
| `agentRuns.cancelReplanGeneration` | mutation | 任务本人 + active项目owner/editor | 按run/job版本及请求UUID取消生成；主run仍暂停，保留已发调用预算，未知回执仍须核对 |
| `agentRuns.cancel` | mutation | 任务本人 + 当前项目 write | 绑定任务要求 active owner/editor；只读成员返回 403，已移除成员返回 404 |
| `agentRuns.decideNode` | mutation | 任务本人 + 当前项目 write | 对精确 `run/node/version/approvalHash` 执行批准或拒绝；UUID request key 幂等，批准后恢复执行，拒绝后原子取消且不生成最终结果 |

模型生成建议及其继承计划受原始资料有效性约束。计划内容不可读时，详情/修改接口返回`CONFLICT`及受控`data.businessReason="research_plan_content_unavailable"`；客户端须清除旧计划、上下文包和模型执行确认，再读取当前可用计划。计划列表过滤不可读项；运行输出、事件和预览隐藏派生正文，恢复/审批/启动重新校验，执行中的来源失效会取消任务。其他版本冲突不携带此原因，不应清空用户输入。

成员从 editor 降为 reviewer/viewer、被移除，或项目归档时，服务端在同一数据库事务取消全部相关非终态绑定 run，清理 lease，取消 running step/计划节点，并追加 `status + done` 终态事件。Worker 在领租约、读冻结正文、工具返回和最终落稿前均复核执行权限；撤权与 Worker 并发时，状态/租约 CAS 保证旧 Worker 不能写入答案或正文事件。降权但仍是成员时可读本人已完成历史；移除后绑定历史不可见，无项目绑定的本人任务不受影响。

默认确定性计划在最终一致性/幻觉复核节点前进入持久 `waiting_for_user`。审批指纹由计划内容 hash、节点规格 hash、上游输出 hash、冻结 revision 与来源快照共同派生；任一输入变化后旧批准不可复用。命令表通过 `(project_id, run_id, node_run_id)` 复合外键约束精确血缘，API 不接受客户端提交 project、actor、状态、输出或内部数值 ID。响应只返回受控草稿预览、公开 UUID、版本和 hash，不返回节点完整输出、checkpoint、模型提示或隐藏推理。

## 六、运维与 OAuth 端点（非 tRPC）

出处均为 `backend/src/index.ts`。

### 健康检查

| 端点 | 方法 | 返回 | 用途 |
| --- | --- | --- | --- |
| `/health` | GET | `{ ok:true, service, stack }` | 存活探针：进程活着就返回 200，不查任何依赖 |
| `/health/ready` | GET | `{ ok, database, llmBreaker, model, modelDetail, search, searchDetail }` | 就绪探针：真查数据库（`SELECT 1`）+ 模型端点探测 + 缓存 60 秒的学术检索探针。数据库断开或模型熔断器打开时返回 503；模型/检索外部依赖异常不拉低整站状态，而是分别呈现。检索明确区分可达、真实空结果、部分引擎降级与不可达 |
| `/health/database` | GET | `{ ok, database:"mysql", status }` | 单独的数据库连通检查，失败 503 |
| `/` | GET | 服务名片 JSON | 根路径自述，列出 health 与 trpc 入口 |

### OAuth 第三方登录

| 端点 | 方法 | 行为 |
| --- | --- | --- |
| `/auth/oauth/start` | GET | 浏览器直接跳转到此地址发起登录；服务端种下 state/verifier 临时 Cookie（10 分钟）后 302 到认证方。未配置 OAuth 时返回 503「第三方认证尚未配置」 |
| `/auth/oauth/callback` | GET | 认证方回跳地址。校验 state 通过后换取用户身份、签发 7 天 JWT 写入 httpOnly Cookie `subject_agent_oauth_session`，302 回前端首页；state 无效返回 400，认证方交互失败返回 502 |
| `/auth/oauth/logout` | POST | 清除 OAuth 会话 Cookie，返回 `{ ok:true }` |

### 全局中间件（影响所有接口的行为）

| 中间件 | 范围 | 行为 |
| --- | --- | --- |
| CORS | 全部 | 只放行 `CORS_ORIGIN` 配置的前端来源（localhost 与 127.0.0.1 等价放行），允许携带凭据 |
| 安全响应头 | 全部 | 见 `backend/src/middleware/security.ts` |
| 请求体上限 | `/trpc/*`、`/api/*` | 超限拒绝，防大包拖垮服务 |
| IP 限流 | `/trpc/*` | 默认 600 次/分钟（`RATE_LIMIT_PER_MIN`） |
| IP 限流（AI） | `/api/chat/stream` | 默认 12 次/分钟（`RATE_LIMIT_AI_PER_MIN`） |
