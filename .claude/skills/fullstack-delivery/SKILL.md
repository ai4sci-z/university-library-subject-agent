---
name: fullstack-delivery
description: 本项目全栈交付方法论：阶段化推进、每阶段以 Playwright 真浏览器测试收尾、生产级质量门禁。任何新功能开发、阶段规划、测试补齐时使用。
---

# 全栈交付方法论（甲方需求永远最高优先）

**最高原则：本技能与甲方文档冲突时，一律以甲方《功能阐述文稿》为准。技术栈以甲方指定为准（React+Vite+TS+Tailwind / Hono+tRPC+Drizzle / MySQL 8），不得擅自替换为其他栈。**

## 阶段化推进
按顺序推进，不跳步：仓库与门禁 → 数据库与迁移 → 认证授权 → 核心 API → 前端路由与状态 → 核心 UI 响应式 → API 集成 → 高级功能（搜索/上传/AI）→ 分析仪表盘 → 管理端 → E2E 套件 → 多用户流程浏览器测试 → 安全审计与性能 → CI → 文档 → 部署 → 部署后公网验证。

## 每阶段收尾三件套（缺一不合入）
1. `git add . && git commit -m "<详细信息>"`（提交前 `npm run check` 必须全绿，严禁带错误提交）；
2. Playwright 真浏览器测试覆盖本阶段用户流程（登录→创建→审批→公开可见→边界情况），全部通过；
3. 《开发进度与变更记录》登记。

## 生产必备要素清单
响应式（含 ≤820px 移动端）、无障碍（aria-label/role/focus-visible）、输入验证（Zod 双端）、错误处理（生产脱敏，见 trpc.ts errorFormatter）、必填控件必须有失败反馈（禁止原生校验无声拦截）、日志与健康检查（/api-health）、速率限制与 CSP（上线阶段）。

## 本项目验证命令（四层）
- `npm run check`：规范门禁（含文案红线）+ 双端类型
- `npm --workspace backend run smoke|smoke:workflows|smoke:security|smoke:llm`
- `npm run test:e2e`：Playwright（用户流程 + 数据打通闭环）
- 公网验证：临时 spec 指向部署 URL 实测（参照 e2e 内 public-check 模式）

## 数据通路铁律
每个"前台可提交"功能必须同轮交齐：管理端队列页、接口链路测试、E2E 四步闭环、《数据通路验证手册》登记。测试数据只做增量（电饭煲理论），严禁清改公共数据。
