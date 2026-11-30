import { defineConfig } from "@playwright/test";

// 真浏览器端到端测试：面向已在运行的开发环境（前端 5173 + 后端 8787 + MySQL）。
// 运行：npm run test:e2e（先确保 npm run dev 与数据库已启动）
export default defineConfig({
  // 下划线开头的 spec 是本机临时诊断脚本，不属于回归套件；
  // 正式 e2e 只保留可重复、带断言、无本机路径依赖的测试
  testIgnore: ["**/_*.spec.ts"],
  testDir: "./e2e",
  timeout: 30_000,
  retries: 1,
  workers: 1,
  use: {
    // 默认测开发环境；部署后通过 E2E_BASE_URL 指向生产/演示入口复用同一套正式用例。
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173",
    viewport: { width: 1280, height: 800 },
    locale: "zh-CN"
  },
  reporter: [["list"]]
});
