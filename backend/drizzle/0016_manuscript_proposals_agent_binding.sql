-- 0016 持久文稿提案、人工接受/拒绝、恢复旧版为新 revision，以及 Agent 输入/输出版本绑定。
-- content_hash 是内容身份，不再要求整篇文稿内唯一：恢复旧版必须创建新 revision，允许内容哈希重复。

ALTER TABLE `manuscript_revisions`
  DROP INDEX `manuscript_revisions_manuscript_hash_uidx`,
  ADD INDEX `manuscript_revisions_manuscript_hash_idx` (`manuscript_id`, `content_hash`);
--> statement-breakpoint

-- 新任务写入规范化请求哈希；历史任务保持 NULL，由应用按其原始字段重算后校验。
ALTER TABLE `agent_runs`
  ADD COLUMN `request_hash` varchar(64) NULL AFTER `request_key`;
--> statement-breakpoint

CREATE TABLE `manuscript_proposals` (
  `id` int AUTO_INCREMENT NOT NULL,
  `project_id` int NOT NULL,
  `manuscript_id` int NOT NULL,
  `base_revision_id` int NOT NULL,
  `source_revision_id` int NULL,
  `agent_run_id` int NULL,
  `proposal_kind` varchar(20) NOT NULL DEFAULT 'manual',
  `status` varchar(20) NOT NULL DEFAULT 'pending',
  `version` int NOT NULL DEFAULT 1,
  `content_hash` varchar(64) NOT NULL,
  `request_key` varchar(64) NOT NULL,
  `request_hash` varchar(64) NOT NULL,
  `decision_key` varchar(64) NULL,
  `title` varchar(255) NOT NULL,
  `summary` varchar(500) NULL,
  `review_note` varchar(500) NULL,
  `accepted_revision_id` int NULL,
  `created_by` int NOT NULL,
  `reviewed_by` int NULL,
  `resolved_at` datetime NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `manuscript_proposals_lineage_id_uidx` (`project_id`, `manuscript_id`, `id`),
  UNIQUE INDEX `manuscript_proposals_request_uidx` (`manuscript_id`, `request_key`),
  UNIQUE INDEX `manuscript_proposals_decision_uidx` (`manuscript_id`, `decision_key`),
  INDEX `manuscript_proposals_status_time_idx` (`manuscript_id`, `status`, `created_at`),
  UNIQUE INDEX `manuscript_proposals_agent_run_uidx` (`agent_run_id`),
  CONSTRAINT `manuscript_proposals_kind_ck` CHECK (`proposal_kind` IN ('manual', 'agent', 'restore')),
  CONSTRAINT `manuscript_proposals_status_ck` CHECK (`status` IN ('pending', 'accepted', 'rejected')),
  CONSTRAINT `manuscript_proposals_version_ck` CHECK (`version` >= 1),
  CONSTRAINT `manuscript_proposals_base_revision_fk`
    FOREIGN KEY (`project_id`, `manuscript_id`, `base_revision_id`)
    REFERENCES `manuscript_revisions` (`project_id`, `manuscript_id`, `id`) ON DELETE RESTRICT,
  CONSTRAINT `manuscript_proposals_source_revision_fk`
    FOREIGN KEY (`project_id`, `manuscript_id`, `source_revision_id`)
    REFERENCES `manuscript_revisions` (`project_id`, `manuscript_id`, `id`) ON DELETE RESTRICT,
  CONSTRAINT `manuscript_proposals_agent_run_fk`
    FOREIGN KEY (`agent_run_id`) REFERENCES `agent_runs` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `manuscript_proposals_accepted_revision_fk`
    FOREIGN KEY (`project_id`, `manuscript_id`, `accepted_revision_id`)
    REFERENCES `manuscript_revisions` (`project_id`, `manuscript_id`, `id`) ON DELETE RESTRICT
);
--> statement-breakpoint

CREATE TABLE `manuscript_proposal_sections` (
  `id` int AUTO_INCREMENT NOT NULL,
  `project_id` int NOT NULL,
  `manuscript_id` int NOT NULL,
  `proposal_id` int NOT NULL,
  `section_key` varchar(64) NOT NULL,
  `heading` varchar(255) NOT NULL,
  `level` int NOT NULL DEFAULT 1,
  `sort_order` int NOT NULL DEFAULT 0,
  `content` mediumtext NOT NULL,
  `content_hash` varchar(64) NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `manuscript_proposal_sections_key_uidx` (`proposal_id`, `section_key`),
  INDEX `manuscript_proposal_sections_order_idx` (`proposal_id`, `sort_order`),
  CONSTRAINT `manuscript_proposal_sections_level_ck` CHECK (`level` BETWEEN 1 AND 6),
  CONSTRAINT `manuscript_proposal_sections_proposal_fk`
    FOREIGN KEY (`project_id`, `manuscript_id`, `proposal_id`)
    REFERENCES `manuscript_proposals` (`project_id`, `manuscript_id`, `id`) ON DELETE RESTRICT
);
--> statement-breakpoint

CREATE TABLE `agent_run_research_bindings` (
  `run_id` int NOT NULL,
  `project_id` int NOT NULL,
  `manuscript_id` int NOT NULL,
  `input_revision_id` int NOT NULL,
  `output_proposal_id` int NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`run_id`),
  UNIQUE INDEX `agent_run_research_bindings_run_project_uidx` (`run_id`, `project_id`),
  INDEX `agent_run_research_bindings_project_manuscript_idx` (`project_id`, `manuscript_id`),
  CONSTRAINT `agent_run_research_bindings_run_fk`
    FOREIGN KEY (`run_id`) REFERENCES `agent_runs` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `agent_run_research_bindings_input_revision_fk`
    FOREIGN KEY (`project_id`, `manuscript_id`, `input_revision_id`)
    REFERENCES `manuscript_revisions` (`project_id`, `manuscript_id`, `id`) ON DELETE RESTRICT,
  CONSTRAINT `agent_run_research_bindings_output_proposal_fk`
    FOREIGN KEY (`project_id`, `manuscript_id`, `output_proposal_id`)
    REFERENCES `manuscript_proposals` (`project_id`, `manuscript_id`, `id`) ON DELETE RESTRICT
);
--> statement-breakpoint

CREATE TABLE `agent_run_research_sources` (
  `run_id` int NOT NULL,
  `project_id` int NOT NULL,
  `source_snapshot_id` int NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT `agent_run_research_sources_pk` PRIMARY KEY (`run_id`, `source_snapshot_id`),
  CONSTRAINT `agent_run_research_sources_binding_fk`
    FOREIGN KEY (`run_id`, `project_id`)
    REFERENCES `agent_run_research_bindings` (`run_id`, `project_id`) ON DELETE RESTRICT,
  CONSTRAINT `agent_run_research_sources_snapshot_fk`
    FOREIGN KEY (`project_id`, `source_snapshot_id`)
    REFERENCES `source_snapshots` (`project_id`, `id`) ON DELETE RESTRICT
);
