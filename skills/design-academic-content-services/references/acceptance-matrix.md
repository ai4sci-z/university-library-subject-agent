# 验收矩阵

## 内容与信息架构

- 五模块与各子类精确匹配权威 IA；同名类型不会跨表/筛选/详情混用。
- 每类至少一个真实、可核验、自制或合法测试 fixture；不使用 hardcoded production fallback。
- 列表总数、筛选、分页来自服务端；详情字段、官方入口、附件与列表对象一致。
- 所有按钮有真实动作或清楚的不可用原因；不存在“相关服务”空壳。

## 数据与管理闭环

- create → review → publish → revise → withdraw 具有版本、CAS、幂等、审计和通知。
- 前台提交同轮具备管理队列和个人中心状态；管理 mutation 后所有相关缓存刷新。
- 公开 list/byId 只返 published allowlist；管理 list 可见草稿/隐藏/撤回且能恢复。
- 逐个置换 project/resource/version/asset/event/expert/profile/claim ID，拒绝零副作用。

## 来源、权利和安全

- DOI/ISBN/ISSN/URL/机构主页可验证；展示最后核验时间。
- unknown/restricted/expired/retracted/withdrawn 的动作按矩阵 fail closed。
- 下载/播放逐次鉴权，复核 hash/size/MIME；不返 object key，使用 no-store 和安全文件名。
- 外链防 `javascript:`、userinfo、HTTP 降级和反向标签控制；链接检查防 SSRF/DNS 重绑定。
- 撤权后缓存、详情、搜索、摘要和 Agent 上下文不再泄露正文。

## UI/可访问性

- 保持甲方基线的主导航、横幅、蓝白色和卡片语言；截图对比无根本性重做。
- 1440×900、1280×800、390×844 无横向溢出、文字/数字溢出或控件错位。
- 表单 label/输入/复选框/帮助/错误对齐；modal 有 dialog 名称、焦点环、Esc/关闭和提交状态。
- PDF/视频具备替代访问路径；遵循 [WCAG](https://www.w3.org/WAI/standards-guidelines/wcag/) 与 [W3C 音视频无障碍](https://www.w3.org/WAI/media/av/)。

## 自动化与发布

1. 契约单测：类型 schema、状态机、权利矩阵、链接分类。
2. 隔离 MySQL：角色/BOLA、幂等、20 并发、撤回竞态、拒绝零副作用。
3. Hono/tRPC：DTO allowlist、下载/媒体鉴权、错误脱敏。
4. Playwright mock 只验证 UI 分支；正式 spec 必须零 route mock、`--workers=1 --retries=0`。
5. 每批 `npm run check`、构建、秘密扫描、迁移 fresh+upgrade、发布脚本、独立 verify-release。
6. 公网真实浏览器闭环和安全日志计数；外部系统不稳定时单独标 canary，不能冒充确定性主门。
7. 会创建、编辑、归档、恢复、报名或发送模型请求的 E2E 必须在模块顶层拒绝非 loopback 目标；公网默认只跑只读验收或明确可回收的 canary，不能在生产留下测试账号、公开内容或不可变审计污染。
8. 测试工具不得把 `Authorization`、Cookie、JWT、验证码或 provider 原始正文写入失败日志、trace、截图或 CI artifact；会话校验应在浏览器上下文内限时完成，超时只记稳定分类。
