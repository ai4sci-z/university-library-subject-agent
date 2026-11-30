# 集成测试

覆盖 tRPC 路由、Hono 中间件、Drizzle 查询、MySQL 约束、事务、迁移和跨模块数据闭环。测试数据库必须独立，测试结束后可重复清理和重建。

现有后端烟雾入口位于 `backend/scripts/smoke-test.ts`，待完整依赖和 MySQL 就绪后纳入持续运行。
