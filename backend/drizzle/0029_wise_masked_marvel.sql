CREATE TABLE `research_revision_findings` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`job_id` int NOT NULL,
	`patch_set_id` int NOT NULL,
	`patch_item_id` int NOT NULL,
	`ordinal` int NOT NULL,
	`severity` enum('info','warning','error') NOT NULL,
	`category` enum('evidence','logic','structure','style','terminology','instruction') NOT NULL,
	`message` varchar(1000) NOT NULL,
	`evidence_keys` json NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_revision_findings_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_revision_findings_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_revision_findings_item_ordinal_uidx` UNIQUE(`patch_item_id`,`ordinal`),
	CONSTRAINT `research_revision_findings_ordinal_chk` CHECK(`research_revision_findings`.`ordinal` >= 0)
);
--> statement-breakpoint
CREATE TABLE `research_revision_jobs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`base_revision_id` int NOT NULL,
	`target_section_id` int NOT NULL,
	`target_section_key` varchar(64) NOT NULL,
	`base_revision_hash` varchar(64) NOT NULL,
	`base_section_hash` varchar(64) NOT NULL,
	`evidence_set_hash` varchar(64) NOT NULL,
	`objective` varchar(2000) NOT NULL,
	`status` enum('queued','running','waiting_for_decision','completed','failed','cancelled','stale') NOT NULL DEFAULT 'queued',
	`phase` enum('generate','review','decide','finalize') NOT NULL DEFAULT 'generate',
	`version` int NOT NULL DEFAULT 1,
	`attempt` int NOT NULL DEFAULT 0,
	`max_attempts` int NOT NULL DEFAULT 2,
	`request_key` varchar(64) NOT NULL,
	`request_hash` varchar(64) NOT NULL,
	`generator_model_alias` varchar(160) NOT NULL,
	`reviewer_model_alias` varchar(160) NOT NULL,
	`generator_prompt_version` varchar(120) NOT NULL,
	`reviewer_prompt_version` varchar(120) NOT NULL,
	`schema_contract_version` varchar(120) NOT NULL,
	`rubric_version` varchar(120) NOT NULL,
	`processing_policy_version` varchar(120) NOT NULL,
	`confirmed_by` int NOT NULL,
	`confirmed_at` datetime NOT NULL,
	`max_input_characters` int NOT NULL,
	`max_output_tokens` int NOT NULL,
	`max_cost_micros` bigint unsigned NOT NULL,
	`used_input_tokens` int NOT NULL DEFAULT 0,
	`used_output_tokens` int NOT NULL DEFAULT 0,
	`used_cost_micros` bigint unsigned NOT NULL DEFAULT 0,
	`lease_owner` varchar(191),
	`lease_expires_at` datetime,
	`heartbeat_at` datetime,
	`next_attempt_at` datetime,
	`checkpoint_version` int NOT NULL DEFAULT 0,
	`checkpoint` json,
	`output_proposal_id` int,
	`error_category` varchar(64),
	`created_by` int NOT NULL,
	`started_at` datetime,
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_revision_jobs_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_revision_jobs_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_revision_jobs_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_revision_jobs_lineage_id_uidx` UNIQUE(`project_id`,`manuscript_id`,`id`),
	CONSTRAINT `research_revision_jobs_creator_request_uidx` UNIQUE(`created_by`,`request_key`),
	CONSTRAINT `research_revision_jobs_output_proposal_uidx` UNIQUE(`output_proposal_id`),
	CONSTRAINT `research_revision_jobs_hashes_chk` CHECK(`research_revision_jobs`.`base_revision_hash` regexp '^[0-9a-f]{64}$' and `research_revision_jobs`.`base_section_hash` regexp '^[0-9a-f]{64}$' and `research_revision_jobs`.`evidence_set_hash` regexp '^[0-9a-f]{64}$' and `research_revision_jobs`.`request_hash` regexp '^[0-9a-f]{64}$'),
	CONSTRAINT `research_revision_jobs_attempt_budget_chk` CHECK(`research_revision_jobs`.`attempt` >= 0 and `research_revision_jobs`.`max_attempts` between 1 and 3 and `research_revision_jobs`.`max_input_characters` between 1000 and 1000000 and `research_revision_jobs`.`max_output_tokens` between 256 and 32768 and `research_revision_jobs`.`max_cost_micros` > 0 and `research_revision_jobs`.`used_input_tokens` >= 0 and `research_revision_jobs`.`used_output_tokens` >= 0 and `research_revision_jobs`.`used_cost_micros` >= 0 and `research_revision_jobs`.`used_cost_micros` <= `research_revision_jobs`.`max_cost_micros`),
	CONSTRAINT `research_revision_jobs_lease_shape_chk` CHECK((`research_revision_jobs`.`status` = 'running' and `research_revision_jobs`.`lease_owner` is not null and `research_revision_jobs`.`lease_expires_at` is not null) or (`research_revision_jobs`.`status` <> 'running' and `research_revision_jobs`.`lease_owner` is null and `research_revision_jobs`.`lease_expires_at` is null)),
	CONSTRAINT `research_revision_jobs_terminal_shape_chk` CHECK((`research_revision_jobs`.`status` in ('completed','failed','cancelled','stale') and `research_revision_jobs`.`completed_at` is not null) or (`research_revision_jobs`.`status` in ('queued','running','waiting_for_decision') and `research_revision_jobs`.`completed_at` is null)),
	CONSTRAINT `research_revision_jobs_output_shape_chk` CHECK((`research_revision_jobs`.`status` = 'completed' and `research_revision_jobs`.`output_proposal_id` is not null) or (`research_revision_jobs`.`status` <> 'completed' and `research_revision_jobs`.`output_proposal_id` is null))
);
--> statement-breakpoint
CREATE TABLE `research_revision_patch_decisions` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`job_id` int NOT NULL,
	`patch_set_id` int NOT NULL,
	`patch_item_id` int NOT NULL,
	`decision` enum('accept','reject') NOT NULL,
	`request_key` varchar(64) NOT NULL,
	`request_hash` varchar(64) NOT NULL,
	`expected_patch_set_version` int NOT NULL,
	`expected_patch_item_version` int NOT NULL,
	`reason` varchar(500),
	`reason_hash` varchar(64),
	`actor_id` int NOT NULL,
	`applied_at` datetime NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_revision_patch_decisions_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_revision_patch_decisions_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_revision_patch_decisions_item_uidx` UNIQUE(`patch_item_id`),
	CONSTRAINT `research_revision_patch_decisions_job_request_uidx` UNIQUE(`job_id`,`request_key`),
	CONSTRAINT `research_revision_patch_decisions_versions_chk` CHECK(`research_revision_patch_decisions`.`expected_patch_set_version` >= 1 and `research_revision_patch_decisions`.`expected_patch_item_version` >= 1 and `research_revision_patch_decisions`.`request_hash` regexp '^[0-9a-f]{64}$' and ((`research_revision_patch_decisions`.`reason` is null and `research_revision_patch_decisions`.`reason_hash` is null) or (`research_revision_patch_decisions`.`reason` is not null and `research_revision_patch_decisions`.`reason_hash` regexp '^[0-9a-f]{64}$')))
);
--> statement-breakpoint
CREATE TABLE `research_revision_patch_evidence` (
	`id` int AUTO_INCREMENT NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`job_id` int NOT NULL,
	`patch_set_id` int NOT NULL,
	`patch_item_id` int NOT NULL,
	`claim_evidence_id` int NOT NULL,
	`evidence_key` varchar(64) NOT NULL,
	`source_snapshot_id` int NOT NULL,
	`evidence_region_id` int,
	`usage` enum('generator','reviewer','both') NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_revision_patch_evidence_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_revision_patch_evidence_item_key_uidx` UNIQUE(`patch_item_id`,`evidence_key`)
);
--> statement-breakpoint
CREATE TABLE `research_revision_patch_items` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`job_id` int NOT NULL,
	`patch_set_id` int NOT NULL,
	`base_revision_id` int NOT NULL,
	`target_section_id` int NOT NULL,
	`patch_key` varchar(64) NOT NULL,
	`ordinal` int NOT NULL,
	`start_offset` int NOT NULL,
	`end_offset` int NOT NULL,
	`before_text` text NOT NULL,
	`before_hash` varchar(64) NOT NULL,
	`replacement_text` text NOT NULL,
	`replacement_hash` varchar(64) NOT NULL,
	`intent` enum('factual','logic','structure','style','terminology') NOT NULL,
	`rationale` varchar(1000) NOT NULL,
	`reviewer_recommendation` enum('accept','reject'),
	`reviewer_reason` varchar(1000),
	`decision` enum('pending','accept','reject') NOT NULL DEFAULT 'pending',
	`version` int NOT NULL DEFAULT 1,
	`decided_by` int,
	`decided_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_revision_patch_items_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_revision_patch_items_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_revision_patch_items_set_key_uidx` UNIQUE(`patch_set_id`,`patch_key`),
	CONSTRAINT `research_revision_patch_items_set_ordinal_uidx` UNIQUE(`patch_set_id`,`ordinal`),
	CONSTRAINT `research_revision_patch_items_lineage_id_uidx` UNIQUE(`project_id`,`manuscript_id`,`job_id`,`patch_set_id`,`id`),
	CONSTRAINT `research_revision_patch_items_range_chk` CHECK(`research_revision_patch_items`.`ordinal` >= 0 and `research_revision_patch_items`.`start_offset` >= 0 and `research_revision_patch_items`.`end_offset` > `research_revision_patch_items`.`start_offset`),
	CONSTRAINT `research_revision_patch_items_hashes_chk` CHECK(`research_revision_patch_items`.`patch_key` regexp '^[0-9a-f]{64}$' and `research_revision_patch_items`.`before_hash` regexp '^[0-9a-f]{64}$' and `research_revision_patch_items`.`replacement_hash` regexp '^[0-9a-f]{64}$'),
	CONSTRAINT `research_revision_patch_items_review_shape_chk` CHECK((`research_revision_patch_items`.`reviewer_recommendation` is null and `research_revision_patch_items`.`reviewer_reason` is null) or (`research_revision_patch_items`.`reviewer_recommendation` is not null and `research_revision_patch_items`.`reviewer_reason` is not null)),
	CONSTRAINT `research_revision_patch_items_decision_shape_chk` CHECK((`research_revision_patch_items`.`decision` = 'pending' and `research_revision_patch_items`.`decided_by` is null and `research_revision_patch_items`.`decided_at` is null) or (`research_revision_patch_items`.`decision` in ('accept','reject') and `research_revision_patch_items`.`decided_by` is not null and `research_revision_patch_items`.`decided_at` is not null))
);
--> statement-breakpoint
CREATE TABLE `research_revision_patch_sets` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`job_id` int NOT NULL,
	`base_revision_id` int NOT NULL,
	`target_section_id` int NOT NULL,
	`status` enum('generating','reviewing','pending_decision','finalized','invalidated') NOT NULL DEFAULT 'generating',
	`version` int NOT NULL DEFAULT 1,
	`generator_summary` varchar(1000),
	`patch_set_hash` varchar(64),
	`review_overall` enum('approve','revise','reject'),
	`reviewer_summary` varchar(1000),
	`review_hash` varchar(64),
	`patch_count` int NOT NULL DEFAULT 0,
	`decision_count` int NOT NULL DEFAULT 0,
	`accepted_count` int NOT NULL DEFAULT 0,
	`rejected_count` int NOT NULL DEFAULT 0,
	`reviewed_at` datetime,
	`finalized_at` datetime,
	`invalidated_at` datetime,
	`invalidation_reason` varchar(120),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_revision_patch_sets_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_revision_patch_sets_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_revision_patch_sets_job_uidx` UNIQUE(`job_id`),
	CONSTRAINT `research_revision_patch_sets_lineage_id_uidx` UNIQUE(`project_id`,`manuscript_id`,`job_id`,`id`),
	CONSTRAINT `research_revision_patch_sets_counts_chk` CHECK(`research_revision_patch_sets`.`patch_count` between 0 and 20 and `research_revision_patch_sets`.`decision_count` between 0 and `research_revision_patch_sets`.`patch_count` and `research_revision_patch_sets`.`accepted_count` >= 0 and `research_revision_patch_sets`.`rejected_count` >= 0 and `research_revision_patch_sets`.`accepted_count` + `research_revision_patch_sets`.`rejected_count` = `research_revision_patch_sets`.`decision_count`),
	CONSTRAINT `research_revision_patch_sets_review_shape_chk` CHECK((`research_revision_patch_sets`.`status` in ('generating','reviewing') and `research_revision_patch_sets`.`review_hash` is null and `research_revision_patch_sets`.`reviewed_at` is null) or (`research_revision_patch_sets`.`status` in ('pending_decision','finalized') and `research_revision_patch_sets`.`patch_set_hash` is not null and `research_revision_patch_sets`.`review_overall` is not null and `research_revision_patch_sets`.`review_hash` is not null and `research_revision_patch_sets`.`reviewed_at` is not null) or (`research_revision_patch_sets`.`status` = 'invalidated' and `research_revision_patch_sets`.`invalidated_at` is not null and `research_revision_patch_sets`.`invalidation_reason` is not null)),
	CONSTRAINT `research_revision_patch_sets_finalize_shape_chk` CHECK((`research_revision_patch_sets`.`status` = 'finalized' and `research_revision_patch_sets`.`finalized_at` is not null and `research_revision_patch_sets`.`decision_count` = `research_revision_patch_sets`.`patch_count`) or (`research_revision_patch_sets`.`status` <> 'finalized' and `research_revision_patch_sets`.`finalized_at` is null))
);
--> statement-breakpoint
ALTER TABLE `claim_evidence` ADD CONSTRAINT `claim_evidence_project_id_uidx` UNIQUE(`project_id`,`id`);--> statement-breakpoint
ALTER TABLE `research_revision_findings` ADD CONSTRAINT `research_revision_findings_patch_item_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`job_id`,`patch_set_id`,`patch_item_id`) REFERENCES `research_revision_patch_items`(`project_id`,`manuscript_id`,`job_id`,`patch_set_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_jobs` ADD CONSTRAINT `research_revision_jobs_base_revision_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`base_revision_id`) REFERENCES `manuscript_revisions`(`project_id`,`manuscript_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_jobs` ADD CONSTRAINT `research_revision_jobs_target_section_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`base_revision_id`,`target_section_id`) REFERENCES `manuscript_sections`(`project_id`,`manuscript_id`,`revision_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_jobs` ADD CONSTRAINT `research_revision_jobs_output_proposal_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`output_proposal_id`) REFERENCES `manuscript_proposals`(`project_id`,`manuscript_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_patch_decisions` ADD CONSTRAINT `research_revision_patch_decisions_item_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`job_id`,`patch_set_id`,`patch_item_id`) REFERENCES `research_revision_patch_items`(`project_id`,`manuscript_id`,`job_id`,`patch_set_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_patch_evidence` ADD CONSTRAINT `research_revision_patch_evidence_item_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`job_id`,`patch_set_id`,`patch_item_id`) REFERENCES `research_revision_patch_items`(`project_id`,`manuscript_id`,`job_id`,`patch_set_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_patch_evidence` ADD CONSTRAINT `research_revision_patch_evidence_claim_fk` FOREIGN KEY (`project_id`,`claim_evidence_id`) REFERENCES `claim_evidence`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_patch_evidence` ADD CONSTRAINT `research_revision_patch_evidence_snapshot_fk` FOREIGN KEY (`project_id`,`source_snapshot_id`) REFERENCES `source_snapshots`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_patch_evidence` ADD CONSTRAINT `research_revision_patch_evidence_region_fk` FOREIGN KEY (`project_id`,`evidence_region_id`) REFERENCES `evidence_regions`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_patch_items` ADD CONSTRAINT `research_revision_patch_items_set_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`job_id`,`patch_set_id`) REFERENCES `research_revision_patch_sets`(`project_id`,`manuscript_id`,`job_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_patch_items` ADD CONSTRAINT `research_revision_patch_items_section_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`base_revision_id`,`target_section_id`) REFERENCES `manuscript_sections`(`project_id`,`manuscript_id`,`revision_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_patch_sets` ADD CONSTRAINT `research_revision_patch_sets_job_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`job_id`) REFERENCES `research_revision_jobs`(`project_id`,`manuscript_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_revision_patch_sets` ADD CONSTRAINT `research_revision_patch_sets_section_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`base_revision_id`,`target_section_id`) REFERENCES `manuscript_sections`(`project_id`,`manuscript_id`,`revision_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `research_revision_findings_set_idx` ON `research_revision_findings` (`patch_set_id`,`severity`,`ordinal`);--> statement-breakpoint
CREATE INDEX `research_revision_jobs_claim_idx` ON `research_revision_jobs` (`status`,`next_attempt_at`,`updated_at`);--> statement-breakpoint
CREATE INDEX `research_revision_jobs_manuscript_status_idx` ON `research_revision_jobs` (`manuscript_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `research_revision_patch_decisions_set_time_idx` ON `research_revision_patch_decisions` (`patch_set_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `research_revision_patch_evidence_snapshot_idx` ON `research_revision_patch_evidence` (`project_id`,`source_snapshot_id`);--> statement-breakpoint
CREATE INDEX `research_revision_patch_items_decision_idx` ON `research_revision_patch_items` (`patch_set_id`,`decision`,`ordinal`);--> statement-breakpoint
CREATE INDEX `research_revision_patch_sets_status_idx` ON `research_revision_patch_sets` (`project_id`,`status`,`created_at`);