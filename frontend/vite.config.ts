import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  // 站点部署在域名根路径，资源必须用绝对路径：否则直接打开或刷新 /admin/xxx 这类
  // 两级地址时，浏览器会把 ./assets 解析成 /admin/assets，取回 HTML 造成白屏。
  // 离线单文件构建需要相对路径，由 VITE_BUILD_BASE=./ 覆盖。
  base: process.env.VITE_BUILD_BASE ?? "/",
  plugins: [react()],
  resolve: {
    alias: {
      "@": "/src"
    }
  }
});
