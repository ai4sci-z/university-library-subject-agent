# DOI来源导入与权限验收

更新：2026-09-17，Q-P1-58，基线`d70a3836cd2474a3e942a5a0e392591a3ab1cd92`。本批沿Q-P0-04核验已有来源业务；最终门禁状态及运行证据见QA报告首节，不代表全部科研功能或正式公网验收。

## 1. 已确认的问题及修复

原`researchSources.importDoi`先做项目写权限预检查，再等待Crossref元数据，随后直接进入写事务。等待期间若成员被降权/移除、项目被归档，返回的数据仍能写入。首次导入会新增来源、快照和成功审计；相同快照重复导入仍会新增成功审计；元数据变化则会新增快照和审计。

现于`backend/src/api/research-sources.ts`导入事务的第一条语句调用`lockProjectWriter`，按项目→成员顺序加锁并复核权限，然后才执行原来源→快照写入。共用校验必须放在其他事务查询之前，避免提前建立读取快照。取数仍在事务外，不在网络等待期间占用项目锁；预检查也保留，已经无权的请求不必调用上游。

成员移除返回NOT_FOUND，降为只读返回FORBIDDEN，有写权限但项目已归档返回CONFLICT。写入先取得锁则可完整提交，撤权等待后生效；撤权先提交则本次写入全部拒绝。审计失败回滚来源和快照，不留下半成品。

## 2. 保留的业务契约

- 同一项目的标准化DOI复用来源，完全相同的元数据复用不可变快照；两个并发首次导入只有一个报告新快照。
- 上游元数据变化产生新快照，原来源基础字段和旧快照保持原值；本批没有引入来源自动刷新或全文抓取。
- 每个成功导入请求，包括复用快照的请求，继续保留原有成功审计。拒绝请求不留下导入成功审计。
- 活动来源的list/byId与历史snapshot读取规则保持原样：项目成员可读取归档项目，list/byId排除归档来源，历史snapshot仍可按项目归属读取；外部管理员没有绕过私有项目权限的特权。
- DOI表单已有错误提示且只在成功后清空输入，本批产品前端不需要重新布局。

## 3. 复验入口

只在本地隔离3307测试数据库运行，不对日常3306注入故障。先按`backend/docker-compose.test.yml`启动`subject-agent-test`，将DATABASE_URL与MIGRATION_DATABASE_URL都指向3307后执行迁移，再运行：

```bash
node --import tsx --test --test-concurrency=1 \
  backend/tests/research-sources-concurrency.integration.test.ts \
  backend/tests/research-sources-access.integration.test.ts \
  backend/tests/research-claims-concurrency.integration.test.ts \
  backend/tests/research-projects.integration.test.ts \
  backend/tests/research-object-access-manifest.test.ts
```

两份新增数据库测试必须显式设置`DATABASE_URL=mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test`及`REQUIRE_MYSQL_INTEGRATION=1`；这些是隔离Compose测试凭据。测试从真实迁移库克隆7表并恢复6外键，结束删除私有克隆。实际业务路由、SQL和Crossref解析器均参与测试，仅上游固定DOI响应替换成内存夹具，禁止任何其他外呼。

并发专项22项包含父测试：9个网络等待撤权场景、6个事务先后顺序、2个双导入、元数据变化、2个审计回滚及恢复权限重试。通过performance_schema观察8次真实两连接锁等待，不用固定睡眠声称并发。访问矩阵102项覆盖匿名、owner/editor/reviewer/viewer、非成员user/expert/admin、双项目成员和A/B ID置换。清单登记直接MySQL证据103/112，只表示有直接路由调用证据，不等于112个入口的全部权限竞态都已验收。

真实浏览器入口`frontend/e2e/research-sources-access.spec.ts`使用私有账号、独立会话和受控上游等待；日常user/expert/admin不参与。桌面与触屏的HTTP、权限管理和落库均走真实应用。运行配置、实际结果和源文件指纹随本批证据归档，不把内存Crossref夹具称为实时公网接入验收。

## 4. 后续交付

本批无SQL迁移、依赖或部署结构变动。源码通过根级`npm run check`后，从完整40位提交构建交付包。后续服务器续费时统一部署同版API与workers并验收实际学校网络、Crossref连通性及正式模型；当前不启动内网穿透，也不访问过期服务器。完整授权矩阵余项和其他需求继续按统一队列推进。
