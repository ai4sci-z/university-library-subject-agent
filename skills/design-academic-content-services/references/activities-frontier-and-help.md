# 学术活动、前沿动态与帮助中心

## 目录

1. 学术活动六类
2. 前沿动态五类
3. 帮助中心
4. 一手参考

## 学术活动六类

共享字段：名称、类型、13 学科、主办/承办/协办、官网、通知、时间区间/时区、地点/线上平台、报名起止、名额、费用、受众、嘉宾/评委/负责人、议程、材料、联系人、无障碍、状态、版本、取消/改期。

- 学术会议：征稿、重要日期、分会场、议程、演讲嘉宾、注册类别、会议材料。
- 学术竞赛：赛题/赛道、资格、组队、赛程、提交物、评分规则、奖项、申诉。
- 学术沙龙：主题、引导人、规模、讨论规则、阅读材料、交流记录。
- 学术论坛：主论坛/分论坛、嘉宾、议题、直播/回放、论坛成果。
- 学术研讨会：研究问题、限定参与人、预读材料、议程、纪要/共识；不要在 UI 中缩写成与其他类型混淆的“研讨会”枚举。
- 工作坊：学习目标、讲师、先修、设备/软件、动手任务、材料包、成果。

### 工作坊专属合同

工作坊不能只复用活动的时间、地点和嘉宾字段。发布态至少要有：

- 可衡量的学习目标；
- 难度（入门/进阶/高级/混合）与明确先修条件；
- 至少一名讲师，可另列助教及各自专长；
- 设备、软件、账号、数据集准备清单，区分必需/建议/现场提供，并只链接 HTTPS 官方安装或申请页；
- 至少一个动手任务，包含组织方式、时长和预期产出；
- 合法材料包，逐项标注材料类型、官方入口和开放/注册后/校内/申请获取；
- 参与者预期完成或带走的成果；活动后成果摘要和官方成果页允许为空，不得在活动前伪造。

结构化讲师、准备项、任务和材料必须使用 strict object schema，拒绝额外键、非法枚举、HTTP、带 userinfo 的 URL，以及“必需的软件/账号/数据集却没有准备入口”。工作坊缺少动手任务或成果时，应保存为草稿而不能发布。

工程状态机统一遵守：旧 published 记录允许渐进补齐，首次编辑后撤销旧 `metadataVerifiedAt`；恢复发布、类型切换和已按当前合同完整的记录都必须重新通过完整合同。类型切换必须清空所有非目标类型字段，并在切入竞赛、沙龙、论坛、学术研讨会或工作坊时重新提交来源名称、来源网址和权利说明，不能继承上一类型的核验结论。公开 DTO 只返回 published allowlist，并把非当前类型的专属字段裁剪为 `null`。

工作坊调研一手参考（访问日 2026-08-14）：

- [北京大学图书馆活动](https://www.lib.pku.edu.cn/hdrl/c5ffc3fb1c3a4b3085c99981003f4533.htm)：讲座与现场实操的边界、可完成任务。
- [清华大学图书馆活动](https://lib.tsinghua.edu.cn/info/1068/7831.htm)：主讲人、报名、自带设备和现场实操。
- [Cornell Mann Library Workshops](https://mann.library.cornell.edu/spring-2025-workshops-mann-library)：难度、先修、工具技能和完成目标。
- [Stanford Libraries Workshop](https://library.stanford.edu/news/archive-artistry)：学习目标、软件设备、动手过程与最终作品。
- [The Carpentries Workshop Checklists](https://docs.carpentries.org/resources/workshops/checklists.html)：讲师/助教、安装、数据、练习和排障。
- [WCAG 2.2](https://www.w3.org/TR/WCAG22/)：表单、状态、键盘与窄屏重排。

列表突出时间、地点、报名状态和类型；详情使用时间线/议程、人物、材料、报名侧栏。报名必须形成用户申请 → 管理审核/自动确认 → 个人中心 → 变更/取消通知闭环。提供 RFC 5545 日历导出，保存原时区。

## 前沿动态五类

共享字段：标题、类型、13 学科、发布机构、作者/编辑、来源、发布日期、更新时间、摘要、正文/材料、官方入口、相关对象、图片署名/许可、核验时间、状态。

- 学术会议：会议通知/新闻/报道/材料，不承担本站报名；可关联到“学术活动”对象。
- 研究报告：报告机构、作者、发布日期、版本、摘要、目录、方法/数据、官方页、合法 PDF、引用。
- 行业新闻：事实摘要、原始权威来源、发布时间、相关机构/人物、修订记录；不复制未授权原文/摄影。
- 行业标准：标准号、状态、发布/实施日期、发布机构、适用范围、替代/被替代关系、官方全文/购买页、勘误。
- 前沿趋势：策展式综合页面，必须列证据来源和更新时间，区分事实、分析与预测。

详情页不能只显示摘要；至少提供正文层级或材料目录、来源与时间、官方入口、相关内容和纠错入口。

## 帮助中心

保持使用指南、功能介绍、数据溯源、账户问题四分类。每类应有完整文章与 FAQ：

- 使用指南：首次使用、检索/筛选、收藏、报名、投稿评价、专家咨询、科研工作区、导出。
- 功能介绍：七个前台模块与各自边界；避免承诺未实现服务。
- 数据溯源：来源类型、更新时间、持久标识符、权利、撤稿/纠错、AI 证据。
- 账户问题：注册登录、验证码、角色、专家入驻、隐私、账号安全。

支持目录、步骤、截图/短视频（自制且版本化）、相关问题、最后更新、反馈；需要下载时可从同一权威内容生成 PDF，而不是维护两份正文。

## 一手参考

- [Library of Congress Events](https://www.loc.gov/events/?sp=1)：活动筛选和详情。
- [ACM CHI 2026](https://chi2026.acm.org/) / [Registration](https://chi2026.acm.org/attendees/registration/) / [Schedule](https://chi2026.acm.org/schedule/)：会议信息、报名和日程。
- [RFC 5545](https://www.rfc-editor.org/info/rfc5545)：日历数据。
- [中国科学院科研进展](https://www.cas.cn/syky/)：国内科研机构动态。
- [NIST Publications](https://www.nist.gov/publications)：报告与标准材料。
- [ISO 标准页面示例](https://www.iso.org/standard/88464.html) / [W3C Standards](https://www.w3.org/standards/about/)：标准状态与官方入口。
- [Cornell Library Help](https://www.library.cornell.edu/get-help/) / [Ask](https://www.library.cornell.edu/get-help/ask/)：帮助与咨询分层。
- [University of Michigan Research Help](https://lib.umich.edu/research-and-scholarship/help-research/how-we-can-help) / [Ask a Librarian](https://lib.umich.edu/ask-librarian)：服务介绍与渠道。
