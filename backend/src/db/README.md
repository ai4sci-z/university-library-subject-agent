# 数据库说明

本目录保存 Drizzle ORM 与 MySQL 8.0 相关代码。

## 文件说明

- `schema.ts`：MySQL 表结构定义。
- `client.ts`：MySQL 连接池与 Drizzle 实例。
- `seed.ts`：开发期种子数据脚本。

当前 Schema 共 22 张业务表：甲方 3.1 至 3.8 逐项列出的 20 张基线表，加上落实收藏闭环的 `resource_favorites` 和落实结构化投稿评价的 `journal_reviews` 两张补充表。专家咨询复用基线表 `chat_messages`，活动报名复用 `registrations`，学术成果审核复用 `user_publications`，LLM 参数复用 `site_settings`；模型密钥不进入数据库。

## 本地数据库

开发阶段使用 `backend/docker-compose.yml` 启动 MySQL 8.0。

数据库连接示例：

`mysql://subject_agent:subject_agent_password@127.0.0.1:3306/subject_agent`

## 数据流

React 前端发起请求，Hono 接收 HTTP 请求，tRPC router 处理业务，Drizzle ORM 访问 MySQL，结果再返回给前端。
