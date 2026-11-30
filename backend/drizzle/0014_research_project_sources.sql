-- 0014 科研项目、项目成员 ACL、学术来源与不可变元数据快照。
-- 原始来源快照只允许插入；后续解析、摘要和索引均由 content_hash 版本化派生。

CREATE TABLE `research_projects` (
  `id` int AUTO_INCREMENT NOT NULL,
  `owner_id` int NOT NULL,
  `title` varchar(255) NOT NULL,
  `description` text NULL,
  `status` varchar(20) NOT NULL DEFAULT 'active',
  `version` int NOT NULL DEFAULT 1,
  `archived_at` datetime NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `research_projects_owner_status_idx` (`owner_id`, `status`),
  INDEX `research_projects_updated_idx` (`updated_at`)
);
--> statement-breakpoint
CREATE TABLE `project_members` (
  `id` int AUTO_INCREMENT NOT NULL,
  `project_id` int NOT NULL,
  `user_id` int NOT NULL,
  `role` varchar(20) NOT NULL DEFAULT 'viewer',
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `project_members_project_user_uidx` (`project_id`, `user_id`),
  INDEX `project_members_user_idx` (`user_id`)
);
--> statement-breakpoint
CREATE TABLE `research_sources` (
  `id` int AUTO_INCREMENT NOT NULL,
  `project_id` int NOT NULL,
  `canonical_type` varchar(24) NOT NULL,
  `canonical_key` varchar(191) NOT NULL,
  `title` varchar(500) NOT NULL,
  `source_type` varchar(40) NOT NULL DEFAULT 'article',
  `provider` varchar(40) NOT NULL,
  `external_id` varchar(191) NULL,
  `doi` varchar(191) NULL,
  `url` varchar(500) NULL,
  `authors` json NULL,
  `publication_year` int NULL,
  `license` varchar(120) NULL,
  `metadata` json NULL,
  `created_by` int NOT NULL,
  `archived_at` datetime NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `research_sources_project_canonical_uidx` (`project_id`, `canonical_key`),
  INDEX `research_sources_project_updated_idx` (`project_id`, `updated_at`),
  INDEX `research_sources_provider_external_idx` (`provider`, `external_id`)
);
--> statement-breakpoint
CREATE TABLE `source_snapshots` (
  `id` int AUTO_INCREMENT NOT NULL,
  `source_id` int NOT NULL,
  `content_hash` varchar(64) NOT NULL,
  `snapshot_type` varchar(32) NOT NULL DEFAULT 'metadata',
  `provider` varchar(40) NOT NULL,
  `source_url` varchar(500) NULL,
  `license` varchar(120) NULL,
  `raw_payload` json NOT NULL,
  `retrieved_at` datetime NOT NULL,
  `parser_version` varchar(80) NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `source_snapshots_source_hash_uidx` (`source_id`, `content_hash`),
  INDEX `source_snapshots_source_time_idx` (`source_id`, `retrieved_at`)
);
