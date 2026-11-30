-- 0010 认证安全 + 审计 + 图谱二期（社区发现）
-- 全部为向前兼容变更：只加表、只加可空列或带默认值的列；不改已有列类型、不删列。
-- 关键取舍：local_users.status 默认 active——存量账号在新流程上线后必须照常登录，
-- 绝不能因为引入「邮箱激活」把所有老用户挡在门外。

-- ① 一次性令牌（邮箱激活 / 找回密码 / 异地登录二次验证）
-- 只存 token 的 SHA-256 哈希：库泄露也无法反推出可直接使用的链接。
CREATE TABLE `auth_verification_tokens` (
  `id` int AUTO_INCREMENT NOT NULL,
  `user_id` int NOT NULL,
  `purpose` enum('verify_email','reset_password','risky_login') NOT NULL,
  `token_hash` varchar(64) NOT NULL,
  `expires_at` datetime NOT NULL,
  `consumed_at` datetime NULL,
  `attempts` int NOT NULL DEFAULT 0,
  `created_ip_hash` varchar(64) NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `auth_verification_tokens_token_hash_uidx` (`token_hash`),
  INDEX `auth_verification_tokens_user_purpose_idx` (`user_id`, `purpose`)
);
--> statement-breakpoint
-- ② 安全事件流水。user_id 可空：拿不存在的账号撞库同样要留痕。
CREATE TABLE `auth_security_events` (
  `id` int AUTO_INCREMENT NOT NULL,
  `user_id` int NULL,
  `event_type` varchar(48) NOT NULL,
  `outcome` varchar(24) NOT NULL,
  `risk_level` varchar(16) NOT NULL DEFAULT 'low',
  `reason_codes` json,
  `ip_hash` varchar(64) NULL,
  `user_agent_summary` varchar(255) NULL,
  `request_id` varchar(64) NULL,
  `metadata` json,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `auth_security_events_user_time_idx` (`user_id`, `created_at`),
  INDEX `auth_security_events_type_time_idx` (`event_type`, `created_at`)
);
--> statement-breakpoint
-- ③ 管理端/专家台写操作审计：谁、什么角色、改了哪条、改前改后。
CREATE TABLE `audit_logs` (
  `id` int AUTO_INCREMENT NOT NULL,
  `actor_id` int NULL,
  `actor_role` varchar(24) NULL,
  `action` varchar(64) NOT NULL,
  `target_type` varchar(48) NOT NULL,
  `target_id` varchar(191) NULL,
  `before_value` json,
  `after_value` json,
  `ip_hash` varchar(64) NULL,
  `request_id` varchar(64) NULL,
  `outcome` varchar(24) NOT NULL DEFAULT 'success',
  `reason` varchar(500) NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `audit_logs_actor_time_idx` (`actor_id`, `created_at`),
  INDEX `audit_logs_target_idx` (`target_type`, `target_id`)
);
--> statement-breakpoint
-- ④ 图谱二期：社区发现结果物化表。
CREATE TABLE `graph_communities` (
  `id` int AUTO_INCREMENT NOT NULL,
  `graph_version` int NOT NULL DEFAULT 1,
  `community_id` int NOT NULL,
  `level` int NOT NULL DEFAULT 0,
  `label` varchar(255) NOT NULL,
  `summary` varchar(500) NULL,
  `size` int NOT NULL DEFAULT 0,
  `importance` decimal(10,4) NOT NULL DEFAULT '0.0000',
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `graph_communities_ver_community_uidx` (`graph_version`, `community_id`)
);
--> statement-breakpoint
-- ⑤ local_users 认证安全列（全部带默认值，存量行自动补齐且保持 active）
ALTER TABLE `local_users`
  ADD COLUMN `status` enum('pending_verification','active','temporarily_locked','disabled') NOT NULL DEFAULT 'active',
  ADD COLUMN `email_verified_at` datetime NULL,
  ADD COLUMN `failed_login_count` int NOT NULL DEFAULT 0,
  ADD COLUMN `last_failed_login_at` datetime NULL,
  ADD COLUMN `locked_until` datetime NULL,
  ADD COLUMN `password_changed_at` datetime NULL,
  ADD COLUMN `must_change_password` boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- ⑥ graph_nodes 归属社区（可空：未跑过社区发现的旧版本保持 NULL）
ALTER TABLE `graph_nodes` ADD COLUMN `community_id` int NULL;
