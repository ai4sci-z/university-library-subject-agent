# Word审计与个人标注验收

更新：2026-09-17。开发基线`8c785a2639d2`，本批Q-P1-51/52依据0915版SW-14/15/17/25。本文描述实现及复验方式；最终测试计数、失败记录与完成状态以`qa/QA-REPORT.md`及实时任务队列为准。Q-P1-53依赖处置单独见《依赖漏洞处置与交付清单》。

## 1. Word导出生命周期

Word导出作业写入和审计记录使用同一数据库事务。审计写入失败时，不提交对应作业状态或成品版本。使用已有`audit_logs`表，不增加迁移或新的对外接口。

| 动作 | 事件 | 操作者及记录时机 |
|---|---|---|
| 提交 | `research_word.export_requested` | 当前项目作者或编辑，新作业创建成功时；幂等重放和复用成品不重复记录 |
| 完成 | `research_word.export_completed` | system，三道门禁通过并完成产物发布；仅预留版本不记录成功 |
| 失败 | `research_word.export_failed` | system，处理终止、恢复次数耗尽或工具链变更使旧作业无法继续 |
| 自动重试 | `research_word.export_retry_scheduled` | system，处理失败但仍有尝试预算，重新进入队列 |
| 手动重试 | `research_word.export_retried` | 实际操作成员，成功更新后；记录重置后的`attempt=0` |
| 取消 | `research_word.export_cancelled` | 实际操作成员，版本条件更新成功后；拒绝或重复取消无新记录 |

上述事件的目标类型为`research_word_job`，目标ID为作业内部ID。受控数据包括`projectId/manuscriptId/revisionId/requestedBy/attempt/status`；完成时另有`versionNo/pageCount/byteSize`。`requestedBy`是最初提交人，不随重试或取消的实际操作者变化。后台事件不冒充原提交人的操作。导入作业保持原行为，本批不宣称增加了导入审计。

正文、题名、文件名、对象地址、内容摘要、幂等键、会话和原始报错不进入这些审计字段。失败代码由有限白名单控制；不认识的代码统一为`word_internal_error`，包括历史数据库中的异常值。管理员可在`/admin/audit`按事件和目标类型查询并导出CSV。

## 2. 实际下载留痕

`GET /api/research-word/versions/:versionPublicId/download?projectId=...`先检查成员和产物可见性，再读取对象并核验大小及SHA256。在数据库共享锁内再次核验项目、成员、文稿、产物及版本状态和对象描述；只有审计成功提交后才返回正文。

- 成功：`research_word.download`，目标类型`research_word_version`、目标ID为版本公开UUID，记录实际访问者、项目ID和字节数。
- 对象读取失败：最终仍有权限时记录`failure/object_unavailable`并返回503。
- 大小或摘要不一致：最终仍有权限时记录`failure/integrity_mismatch`并返回409。
- 读取期间撤销权限或归档：若该变更先提交，返回404且不留成功下载记录。若下载的共享锁先取得，撤销等待本次事务完成，按数据库提交顺序生效。
- 审计或数据库异常：固定503提示，不返回文件或原始内部异常。
- HEAD请求不代表正文下载，返回405及`Allow: GET`，不读取对象或记录下载成功。鉴权中间件仍先执行其既有规则。

响应使用`Cache-Control: private, no-store`。成功事件表示服务器在授权下放行了文件正文，不证明浏览器最终保存到了用户磁盘。事务提交后不再安排异步权限读取，避免已写成功记录后又因撤销返回404。

## 3. 本人的标注与公开资源

入口为个人中心“个人标注”，支持`/profile?tab=个人标注`深链。原资源详情内标注继续保留；集中入口用于访问包括下架资源在内的本人笔记。

`annotations.listAllMine`仍按当前用户分页，默认每页20条，按更新时间及ID倒序，数据与总数取自同一可重复读快照。资源关联改为仅连接当前`published`资源：可用时返回标题、学科和`availability=available`；不可用时标题及学科为null、`availability=unavailable`，页面显示“资源不可用”且没有详情链接。本人标注内容、ID和资源ID保留，总数不因资源下架改变；重新发布后恢复公开元数据。

创建时在事务内锁定已发布资源，避免先检查后下架仍新增笔记。编辑和删除始终校验笔记所有者，不要求来源仍公开；管理员也不能越权读取或修改他人的私人笔记。删除分页最后一条时返回前一页，其他标签删除后本页重新查询也会收敛至有效末页，不会停在有总数但不可导航的空页。没有批量清理历史笔记或修改首页、导航和搜索布局。

## 4. 复验与运行

后端入口：`backend/tests/research-word-audit.integration.test.ts`、`annotations-visibility.integration.test.ts`。使用真实3307数据库的私有克隆，包含SQL故障、事务回滚、权限撤销顺序、重复请求和隐私字段核对。根级`npm run check`会纳入这两项，不依赖真实模型或办公软件。

浏览器入口：`frontend/e2e/research-word-audit.spec.ts`、`annotations-visibility.spec.ts`。使用临时5190/8790及独立账号；两项按slot顺序运行，标注使用专用克隆、Word使用独立测试库。Word本批浏览器生命周期夹具和上一批真实Word渲染证据分别记账，不把模拟状态称为真实渲染。标注跨标签用真实删除与查询，在headless环境显式发送`visibilitychange`事件触发React Query刷新；不拦截API，不修改缓存或数据库返回值，该项不代表实体设备自然切标签事件验收。

日常5173/8787/3306、对象目录和用户会话保持。根级检查须在所有专项释放3307后执行；临时API/Vite必须停止并等待退出。依赖升级后要使用新进程重跑，旧进程缓存的模块不能当作升级验证。

下一次正式发布需把API和Word worker更新到同一固定提交，否则旧worker不会产生新完成事件。本批不回填历史审计，也不代表部署前的所有导出都已有这些记录。当前仅做本地测试，公网、学校接口及真实模型/硬件验收另行执行。
