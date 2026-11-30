# logs/ — 文件日志目录（当前为空，属预留）

## 现在的日志去了哪里

这个目录现在是空的，因为应用运行日志走的是另外两条路，不落文件：

1. **应用运行日志（stdout/stderr）** → 由 Docker 收集，查看方式：
   ```bash
   docker logs <backend容器名> --tail 100
   ```
   后端代码里的 `console.log` / `console.error` 都会出现在这里。

2. **AI 调用台账** → 存数据库 `llm_call_logs` 表（表结构见
   `backend/src/db/schema.ts` 第 313 行起），记录每次模型调用的
   模型、耗时、错误分类等，管理端「运行分析」页从这里读数
   （查询逻辑见 `backend/src/api/analytics.ts`，含最慢调用排行）。

## 这个目录留给什么用

将来需要"落成文件"的日志时放这里，例如：

- nginx 访问日志导出（排查攻击或流量异常时从容器里拷出来）；
- MySQL 慢查询日志导出；
- 一次性的调试日志、性能采样结果。

## Git 规则

- 仓库根目录 `.gitignore` 已有 `*.log` 规则（"Logs and temporary files" 一节），
  所以放进来的 `.log` 文件不会被提交——日志可能含用户提问内容，不该进仓库；
- 本目录靠 `.gitkeep` 占位保留在仓库里，方便新环境 clone 后目录结构完整。
