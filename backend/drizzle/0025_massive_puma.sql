CREATE TABLE `research_context_packet_items` (
	`id` int AUTO_INCREMENT NOT NULL,
	`project_id` int NOT NULL,
	`packet_id` int NOT NULL,
	`corpus_source_id` int NOT NULL,
	`snapshot_id` int NOT NULL,
	`ingestion_job_id` int NOT NULL,
	`ordinal` int NOT NULL,
	`item_kind` enum('chunk','summary') NOT NULL,
	`chunk_id` int,
	`summary_node_id` int,
	`decision` enum('selected','rejected') NOT NULL,
	`reason` enum('selected_direct','selected_ancestor','rejected_duplicate','rejected_budget','rejected_source_cap','rejected_low_score','rejected_invalid') NOT NULL,
	`keyword_score` decimal(14,10),
	`vector_score` decimal(14,10),
	`rrf_score` decimal(14,10),
	`mmr_score` decimal(14,10),
	`estimated_tokens` int NOT NULL,
	`item_hash` varchar(64) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_context_packet_items_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_context_packet_items_order_uidx` UNIQUE(`packet_id`,`ordinal`),
	CONSTRAINT `research_context_packet_items_xor_chk` CHECK(
    ((`research_context_packet_items`.`item_kind` = 'chunk' and `research_context_packet_items`.`chunk_id` is not null and `research_context_packet_items`.`summary_node_id` is null)
    or (`research_context_packet_items`.`item_kind` = 'summary' and `research_context_packet_items`.`chunk_id` is null and `research_context_packet_items`.`summary_node_id` is not null))
  ),
	CONSTRAINT `research_context_packet_items_reason_chk` CHECK(
    ((`research_context_packet_items`.`decision` = 'selected' and `research_context_packet_items`.`reason` in ('selected_direct', 'selected_ancestor'))
    or (`research_context_packet_items`.`decision` = 'rejected' and `research_context_packet_items`.`reason` like 'rejected_%'))
  ),
	CONSTRAINT `research_context_packet_items_tokens_chk` CHECK(`research_context_packet_items`.`estimated_tokens` >= 0)
);
--> statement-breakpoint
CREATE TABLE `research_context_packets` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`plan_id` int NOT NULL,
	`plan_version_id` int NOT NULL,
	`plan_content_hash` varchar(64) NOT NULL,
	`request_key` varchar(64) NOT NULL,
	`corpus_scope` json NOT NULL,
	`query_text` text NOT NULL,
	`query_hash` varchar(64) NOT NULL,
	`policy_version` varchar(80) NOT NULL,
	`tokenizer_version` varchar(80) NOT NULL,
	`max_tokens` int NOT NULL,
	`used_tokens` int NOT NULL DEFAULT 0,
	`candidate_count` int NOT NULL DEFAULT 0,
	`selected_count` int NOT NULL DEFAULT 0,
	`eligible_source_count` int NOT NULL DEFAULT 0,
	`selected_source_count` int NOT NULL DEFAULT 0,
	`packet_hash` varchar(64),
	`status` enum('building','ready','invalidated','failed') NOT NULL DEFAULT 'building',
	`version` int NOT NULL DEFAULT 1,
	`error_code` varchar(80),
	`error_message` text,
	`invalidated_at` datetime,
	`invalidation_reason` varchar(500),
	`created_by` int NOT NULL,
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_context_packets_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_context_packets_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_context_packets_request_uidx` UNIQUE(`project_id`,`created_by`,`request_key`),
	CONSTRAINT `research_context_packets_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_context_packets_exact_hash_uidx` UNIQUE(`project_id`,`id`,`packet_hash`),
	CONSTRAINT `research_context_packets_budget_chk` CHECK(
    `research_context_packets`.`max_tokens` > 0 and `research_context_packets`.`used_tokens` >= 0 and `research_context_packets`.`used_tokens` <= `research_context_packets`.`max_tokens`
  ),
	CONSTRAINT `research_context_packets_counts_chk` CHECK(
    `research_context_packets`.`candidate_count` >= 0 and `research_context_packets`.`selected_count` >= 0
    and `research_context_packets`.`selected_count` <= `research_context_packets`.`candidate_count`
    and `research_context_packets`.`eligible_source_count` >= 0 and `research_context_packets`.`selected_source_count` >= 0
    and `research_context_packets`.`selected_source_count` <= `research_context_packets`.`eligible_source_count`
  ),
	CONSTRAINT `research_context_packets_ready_shape_chk` CHECK(
    (`research_context_packets`.`status` <> 'ready' or (`research_context_packets`.`packet_hash` is not null and `research_context_packets`.`completed_at` is not null))
  )
);
--> statement-breakpoint
CREATE TABLE `research_corpus_source_heads` (
	`project_id` int NOT NULL,
	`corpus_source_id` int NOT NULL,
	`snapshot_id` int NOT NULL,
	`ingestion_job_id` int NOT NULL,
	`generation` int NOT NULL DEFAULT 1,
	`activated_at` datetime NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_corpus_source_heads_pk` PRIMARY KEY(`project_id`,`corpus_source_id`),
	CONSTRAINT `research_corpus_source_heads_job_uidx` UNIQUE(`ingestion_job_id`),
	CONSTRAINT `research_corpus_source_heads_generation_chk` CHECK(`research_corpus_source_heads`.`generation` > 0)
);
--> statement-breakpoint
CREATE TABLE `research_summary_evidence_anchors` (
	`id` int AUTO_INCREMENT NOT NULL,
	`project_id` int NOT NULL,
	`corpus_source_id` int NOT NULL,
	`snapshot_id` int NOT NULL,
	`ingestion_job_id` int NOT NULL,
	`summary_node_id` int NOT NULL,
	`chunk_id` int NOT NULL,
	`anchor_key` varchar(64) NOT NULL,
	`ordinal` int NOT NULL,
	`quote_start` int NOT NULL,
	`quote_end` int NOT NULL,
	`quote_hash` varchar(64) NOT NULL,
	`claim_hint` varchar(500),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_summary_evidence_anchors_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_summary_anchors_node_key_uidx` UNIQUE(`summary_node_id`,`anchor_key`),
	CONSTRAINT `research_summary_anchors_node_ordinal_uidx` UNIQUE(`summary_node_id`,`ordinal`),
	CONSTRAINT `research_summary_anchors_range_chk` CHECK(`research_summary_evidence_anchors`.`quote_start` >= 0 and `research_summary_evidence_anchors`.`quote_end` > `research_summary_evidence_anchors`.`quote_start`)
);
--> statement-breakpoint
CREATE TABLE `research_summary_inputs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`project_id` int NOT NULL,
	`corpus_source_id` int NOT NULL,
	`snapshot_id` int NOT NULL,
	`ingestion_job_id` int NOT NULL,
	`summary_node_id` int NOT NULL,
	`ordinal` int NOT NULL,
	`input_kind` enum('chunk','summary') NOT NULL,
	`input_chunk_id` int,
	`child_summary_node_id` int,
	`input_hash` varchar(64) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_summary_inputs_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_summary_inputs_node_ordinal_uidx` UNIQUE(`summary_node_id`,`ordinal`),
	CONSTRAINT `research_summary_inputs_xor_chk` CHECK(
    ((`research_summary_inputs`.`input_kind` = 'chunk' and `research_summary_inputs`.`input_chunk_id` is not null and `research_summary_inputs`.`child_summary_node_id` is null)
    or (`research_summary_inputs`.`input_kind` = 'summary' and `research_summary_inputs`.`input_chunk_id` is null and `research_summary_inputs`.`child_summary_node_id` is not null))
  )
);
--> statement-breakpoint
CREATE TABLE `research_summary_jobs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`corpus_id` int NOT NULL,
	`corpus_source_id` int NOT NULL,
	`snapshot_id` int NOT NULL,
	`ingestion_job_id` int NOT NULL,
	`parser_version_id` int NOT NULL,
	`request_key` varchar(64) NOT NULL,
	`input_hash` varchar(64) NOT NULL,
	`status` enum('queued','running','completed','failed','cancelled') NOT NULL DEFAULT 'queued',
	`phase` enum('chunk','section','document','finalize') NOT NULL DEFAULT 'chunk',
	`version` int NOT NULL DEFAULT 1,
	`attempt` int NOT NULL DEFAULT 0,
	`max_attempts` int NOT NULL DEFAULT 3,
	`checkpoint_version` int NOT NULL DEFAULT 0,
	`checkpoint` json,
	`lease_owner` varchar(191),
	`lease_expires_at` datetime,
	`heartbeat_at` datetime,
	`next_attempt_at` datetime,
	`model_alias` varchar(191) NOT NULL,
	`model_mode` varchar(32) NOT NULL,
	`prompt_version` varchar(80) NOT NULL,
	`schema_contract_version` varchar(80) NOT NULL,
	`skill_version` varchar(80) NOT NULL,
	`error_code` varchar(80),
	`error_message` text,
	`created_by` int NOT NULL,
	`started_at` datetime,
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_summary_jobs_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_summary_jobs_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_summary_jobs_source_request_uidx` UNIQUE(`corpus_source_id`,`request_key`),
	CONSTRAINT `research_summary_jobs_generation_input_uidx` UNIQUE(`ingestion_job_id`,`input_hash`),
	CONSTRAINT `research_summary_jobs_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_summary_jobs_lineage_id_uidx` UNIQUE(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`),
	CONSTRAINT `research_summary_jobs_attempt_chk` CHECK(`research_summary_jobs`.`attempt` >= 0 and `research_summary_jobs`.`max_attempts` > 0)
);
--> statement-breakpoint
CREATE TABLE `research_summary_nodes` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`corpus_source_id` int NOT NULL,
	`snapshot_id` int NOT NULL,
	`ingestion_job_id` int NOT NULL,
	`summary_job_id` int NOT NULL,
	`level` enum('chunk','section','document') NOT NULL,
	`node_key` varchar(64) NOT NULL,
	`ordinal` int NOT NULL,
	`section_path` json,
	`input_hash` varchar(64) NOT NULL,
	`output_hash` varchar(64),
	`summary_text` mediumtext,
	`status` enum('building','ready','invalidated','failed') NOT NULL DEFAULT 'building',
	`coverage` decimal(6,5),
	`quality_metrics` json,
	`input_token_count` int,
	`output_token_count` int,
	`reused_from_node_id` int,
	`invalidated_at` datetime,
	`invalidation_reason` varchar(500),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_summary_nodes_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_summary_nodes_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_summary_nodes_job_key_uidx` UNIQUE(`summary_job_id`,`node_key`),
	CONSTRAINT `research_summary_nodes_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_summary_nodes_source_id_uidx` UNIQUE(`project_id`,`corpus_source_id`,`id`),
	CONSTRAINT `research_summary_nodes_lineage_id_uidx` UNIQUE(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`),
	CONSTRAINT `research_summary_nodes_ready_shape_chk` CHECK(
    (`research_summary_nodes`.`status` <> 'ready' or (`research_summary_nodes`.`summary_text` is not null and `research_summary_nodes`.`output_hash` is not null))
  ),
	CONSTRAINT `research_summary_nodes_coverage_chk` CHECK(`research_summary_nodes`.`coverage` is null or (`research_summary_nodes`.`coverage` >= 0 and `research_summary_nodes`.`coverage` <= 1)),
	CONSTRAINT `research_summary_nodes_tokens_chk` CHECK(
    (`research_summary_nodes`.`input_token_count` is null or `research_summary_nodes`.`input_token_count` >= 0)
    and (`research_summary_nodes`.`output_token_count` is null or `research_summary_nodes`.`output_token_count` >= 0)
  )
);
--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD `context_packet_id` int;--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD `context_packet_hash` varchar(64);--> statement-breakpoint
ALTER TABLE `research_ingestion_jobs` ADD CONSTRAINT `research_ingestion_jobs_summary_lineage_uidx` UNIQUE(`project_id`,`corpus_source_id`,`snapshot_id`,`id`,`parser_version_id`);--> statement-breakpoint
ALTER TABLE `research_context_packet_items` ADD CONSTRAINT `research_context_packet_items_packet_fk` FOREIGN KEY (`project_id`,`packet_id`) REFERENCES `research_context_packets`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_context_packet_items` ADD CONSTRAINT `research_context_packet_items_chunk_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`chunk_id`) REFERENCES `research_source_chunks`(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_context_packet_items` ADD CONSTRAINT `research_context_packet_items_summary_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`summary_node_id`) REFERENCES `research_summary_nodes`(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_context_packets` ADD CONSTRAINT `research_context_packets_plan_version_fk` FOREIGN KEY (`project_id`,`plan_id`,`plan_version_id`,`plan_content_hash`) REFERENCES `research_plan_versions`(`project_id`,`plan_id`,`id`,`content_hash`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_corpus_source_heads` ADD CONSTRAINT `research_corpus_source_heads_source_fk` FOREIGN KEY (`project_id`,`corpus_source_id`) REFERENCES `research_corpus_sources`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_corpus_source_heads` ADD CONSTRAINT `research_corpus_source_heads_job_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`) REFERENCES `research_ingestion_jobs`(`project_id`,`corpus_source_id`,`snapshot_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_summary_evidence_anchors` ADD CONSTRAINT `research_summary_anchors_node_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`summary_node_id`) REFERENCES `research_summary_nodes`(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_summary_evidence_anchors` ADD CONSTRAINT `research_summary_anchors_chunk_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`chunk_id`) REFERENCES `research_source_chunks`(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_summary_inputs` ADD CONSTRAINT `research_summary_inputs_node_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`summary_node_id`) REFERENCES `research_summary_nodes`(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_summary_inputs` ADD CONSTRAINT `research_summary_inputs_chunk_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`input_chunk_id`) REFERENCES `research_source_chunks`(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_summary_inputs` ADD CONSTRAINT `research_summary_inputs_child_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`child_summary_node_id`) REFERENCES `research_summary_nodes`(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_summary_jobs` ADD CONSTRAINT `research_summary_jobs_source_fk` FOREIGN KEY (`project_id`,`corpus_id`,`corpus_source_id`) REFERENCES `research_corpus_sources`(`project_id`,`corpus_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_summary_jobs` ADD CONSTRAINT `research_summary_jobs_ingestion_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`parser_version_id`) REFERENCES `research_ingestion_jobs`(`project_id`,`corpus_source_id`,`snapshot_id`,`id`,`parser_version_id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_summary_jobs` ADD CONSTRAINT `research_summary_jobs_parser_fk` FOREIGN KEY (`project_id`,`parser_version_id`) REFERENCES `research_parser_versions`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_summary_nodes` ADD CONSTRAINT `research_summary_nodes_job_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`summary_job_id`) REFERENCES `research_summary_jobs`(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_summary_nodes` ADD CONSTRAINT `research_summary_nodes_reused_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`reused_from_node_id`) REFERENCES `research_summary_nodes`(`project_id`,`corpus_source_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
INSERT INTO `research_corpus_source_heads` (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`generation`,`activated_at`)
SELECT latest_job.`project_id`, latest_job.`corpus_source_id`, latest_job.`snapshot_id`, latest_job.`id`, 1,
       COALESCE(latest_job.`completed_at`, latest_job.`updated_at`, latest_job.`created_at`)
FROM `research_ingestion_jobs` latest_job
INNER JOIN (
  SELECT `project_id`, `corpus_source_id`, MAX(`id`) AS `latest_completed_job_id`
  FROM `research_ingestion_jobs`
  WHERE `status` = 'completed'
  GROUP BY `project_id`, `corpus_source_id`
) completed_generation
  ON completed_generation.`project_id` = latest_job.`project_id`
 AND completed_generation.`corpus_source_id` = latest_job.`corpus_source_id`
 AND completed_generation.`latest_completed_job_id` = latest_job.`id`
INNER JOIN `research_corpus_sources` corpus_source
  ON corpus_source.`project_id` = latest_job.`project_id`
 AND corpus_source.`id` = latest_job.`corpus_source_id`
 AND corpus_source.`status` = 'ready';--> statement-breakpoint
CREATE INDEX `research_context_packet_items_chunk_idx` ON `research_context_packet_items` (`project_id`,`chunk_id`);--> statement-breakpoint
CREATE INDEX `research_context_packet_items_summary_idx` ON `research_context_packet_items` (`project_id`,`summary_node_id`);--> statement-breakpoint
CREATE INDEX `research_context_packet_items_decision_idx` ON `research_context_packet_items` (`packet_id`,`decision`,`ordinal`);--> statement-breakpoint
CREATE INDEX `research_context_packets_plan_status_idx` ON `research_context_packets` (`project_id`,`plan_version_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `research_context_packets_query_idx` ON `research_context_packets` (`project_id`,`query_hash`,`status`);--> statement-breakpoint
CREATE INDEX `research_corpus_source_heads_snapshot_idx` ON `research_corpus_source_heads` (`project_id`,`snapshot_id`);--> statement-breakpoint
CREATE INDEX `research_summary_anchors_chunk_idx` ON `research_summary_evidence_anchors` (`project_id`,`chunk_id`);--> statement-breakpoint
CREATE INDEX `research_summary_inputs_chunk_idx` ON `research_summary_inputs` (`project_id`,`input_chunk_id`);--> statement-breakpoint
CREATE INDEX `research_summary_inputs_child_idx` ON `research_summary_inputs` (`project_id`,`child_summary_node_id`);--> statement-breakpoint
CREATE INDEX `research_summary_jobs_claim_idx` ON `research_summary_jobs` (`status`,`next_attempt_at`,`created_at`);--> statement-breakpoint
CREATE INDEX `research_summary_jobs_lease_idx` ON `research_summary_jobs` (`status`,`lease_expires_at`);--> statement-breakpoint
CREATE INDEX `research_summary_nodes_live_tree_idx` ON `research_summary_nodes` (`project_id`,`corpus_source_id`,`ingestion_job_id`,`status`,`level`,`ordinal`);--> statement-breakpoint
CREATE INDEX `research_summary_nodes_input_hash_idx` ON `research_summary_nodes` (`project_id`,`input_hash`,`status`);--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD CONSTRAINT `agent_run_research_bindings_context_all_or_none_chk` CHECK (
    ((`agent_run_research_bindings`.`context_packet_id` is null and `agent_run_research_bindings`.`context_packet_hash` is null)
    or (`agent_run_research_bindings`.`context_packet_id` is not null and `agent_run_research_bindings`.`context_packet_hash` is not null))
  );--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD CONSTRAINT `agent_run_research_bindings_context_packet_fk` FOREIGN KEY (`project_id`,`context_packet_id`,`context_packet_hash`) REFERENCES `research_context_packets`(`project_id`,`id`,`packet_hash`) ON DELETE restrict ON UPDATE no action;
