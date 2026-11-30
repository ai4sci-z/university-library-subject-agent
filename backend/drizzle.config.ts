import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "mysql",
  dbCredentials: {
    // 运行期账号不应持有创建 trigger 等 DDL 能力；只有显式迁移进程可注入
    // MIGRATION_DATABASE_URL。未配置时仍兼容既有本地开发连接。
    url: process.env.MIGRATION_DATABASE_URL
      ?? process.env.DATABASE_URL
      ?? "mysql://subject_agent:subject_agent_password@127.0.0.1:3306/subject_agent"
  },
  verbose: true,
  strict: true
});
