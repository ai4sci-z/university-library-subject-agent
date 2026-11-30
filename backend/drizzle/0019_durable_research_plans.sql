CREATE TABLE `agent_run_commands` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`run_id` int NOT NULL,
	`node_run_id` int,
	`command_type` enum('approve_plan','reject_plan','pause','resume','cancel','retry_plan','retry_node','approve_node','reject_node','replan') NOT NULL,
	`request_key` varchar(64) NOT NULL,
	`request_hash` varchar(64) NOT NULL,
	`expected_run_version` int NOT NULL,
	`expected_node_version` int,
	`status` enum('accepted','applied','rejected') NOT NULL,
	`actor_id` int NOT NULL,
	`reason` varchar(500),
	`safe_result` json,
	`applied_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `agent_run_commands_id` PRIMARY KEY(`id`),
	CONSTRAINT `agent_run_commands_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `agent_run_commands_run_request_uidx` UNIQUE(`run_id`,`request_key`)
);
--> statement-breakpoint
CREATE TABLE `research_plan_node_runs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`run_id` int NOT NULL,
	`plan_id` int NOT NULL,
	`plan_version_id` int NOT NULL,
	`node_key` varchar(64) NOT NULL,
	`ordinal` int NOT NULL,
	`kind` enum('clarify','retrieve','analyze','outline','draft','review','export') NOT NULL,
	`status` enum('pending','ready','running','waiting_for_user','succeeded','failed','cancelled','superseded') NOT NULL DEFAULT 'pending',
	`version` int NOT NULL DEFAULT 1,
	`attempt` int NOT NULL DEFAULT 0,
	`max_attempts` int NOT NULL DEFAULT 3,
	`dependency_keys` json NOT NULL,
	`node_spec_hash` varchar(64) NOT NULL,
	`execution_input_hash` varchar(64),
	`checkpoint_version` int NOT NULL DEFAULT 0,
	`checkpoint` json,
	`model_alias` varchar(80),
	`model_mode` enum('fast','thinking','json'),
	`prompt_version` varchar(80),
	`schema_contract_version` varchar(80),
	`tool_contract_version` varchar(80),
	`max_tokens` int NOT NULL,
	`used_input_tokens` int NOT NULL DEFAULT 0,
	`used_output_tokens` int NOT NULL DEFAULT 0,
	`used_reasoning_tokens` int NOT NULL DEFAULT 0,
	`max_cost_micros` bigint unsigned NOT NULL DEFAULT 0,
	`used_cost_micros` bigint unsigned NOT NULL DEFAULT 0,
	`max_wall_time_ms` int NOT NULL,
	`active_wall_time_ms` int NOT NULL DEFAULT 0,
	`max_tool_calls` int NOT NULL,
	`used_tool_calls` int NOT NULL DEFAULT 0,
	`waiting_reason` varchar(80),
	`waiting_payload` json,
	`retryable` boolean NOT NULL DEFAULT false,
	`next_attempt_at` datetime,
	`error_category` varchar(48),
	`error_summary` varchar(500),
	`output_kind` varchar(32),
	`output_content` mediumtext,
	`output_hash` varchar(64),
	`output_artifact_type` varchar(32),
	`output_artifact_id` int,
	`reused_from_node_run_id` int,
	`started_at` datetime,
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_plan_node_runs_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_plan_node_runs_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_plan_node_runs_identity_uidx` UNIQUE(`run_id`,`plan_version_id`,`node_key`),
	CONSTRAINT `research_plan_node_runs_project_id_uidx` UNIQUE(`project_id`,`id`)
);
--> statement-breakpoint
CREATE TABLE `research_plan_versions` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`plan_id` int NOT NULL,
	`version_no` int NOT NULL,
	`parent_version_id` int,
	`status` enum('draft','approved','rejected','superseded','revoked') NOT NULL DEFAULT 'draft',
	`schema_version` int NOT NULL DEFAULT 1,
	`content_hash` varchar(64) NOT NULL,
	`plan_json` json NOT NULL,
	`topological_order` json NOT NULL,
	`model_alias` varchar(80) NOT NULL,
	`model_mode` enum('user','json','thinking_json') NOT NULL DEFAULT 'user',
	`prompt_version` varchar(80) NOT NULL,
	`schema_contract_version` varchar(80) NOT NULL,
	`request_key` varchar(64) NOT NULL,
	`request_hash` varchar(64) NOT NULL,
	`change_summary` varchar(500),
	`created_by` int NOT NULL,
	`decision_key` varchar(64),
	`decision_hash` varchar(64),
	`decided_by` int,
	`decided_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_plan_versions_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_plan_versions_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_plan_versions_plan_no_uidx` UNIQUE(`plan_id`,`version_no`),
	CONSTRAINT `research_plan_versions_plan_request_uidx` UNIQUE(`plan_id`,`request_key`),
	CONSTRAINT `research_plan_versions_plan_decision_uidx` UNIQUE(`plan_id`,`decision_key`),
	CONSTRAINT `research_plan_versions_project_plan_id_uidx` UNIQUE(`project_id`,`plan_id`,`id`)
);
--> statement-breakpoint
CREATE TABLE `research_plans` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`input_revision_id` int NOT NULL,
	`title` varchar(255) NOT NULL,
	`objective` text NOT NULL,
	`constraints` json NOT NULL,
	`requested_deliverable` json NOT NULL,
	`status` enum('active','archived') NOT NULL DEFAULT 'active',
	`current_version_id` int,
	`version` int NOT NULL DEFAULT 1,
	`request_key` varchar(64) NOT NULL,
	`request_hash` varchar(64) NOT NULL,
	`created_by` int NOT NULL,
	`archived_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_plans_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_plans_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_plans_creator_request_uidx` UNIQUE(`created_by`,`request_key`),
	CONSTRAINT `research_plans_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_plans_lineage_id_uidx` UNIQUE(`project_id`,`manuscript_id`,`input_revision_id`,`id`)
);
--> statement-breakpoint
ALTER TABLE `agent_runs` MODIFY COLUMN `status` enum('pending','running','waiting','waiting_for_user','paused','completed','partial','failed','cancelled') NOT NULL DEFAULT 'pending';--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD `plan_id` int;--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD `plan_version_id` int;--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD `plan_content_hash` varchar(64);--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `pause_requested_at` datetime;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `pause_requested_by` int;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `pause_reason` varchar(500);--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `cancel_requested_at` datetime;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `cancel_requested_by` int;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `cancel_reason` varchar(500);--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `next_attempt_at` datetime;--> statement-breakpoint
ALTER TABLE `agent_runs` ADD `active_wall_time_ms` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_run_commands` ADD CONSTRAINT `agent_run_commands_run_fk` FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `agent_run_commands` ADD CONSTRAINT `agent_run_commands_node_fk` FOREIGN KEY (`project_id`,`node_run_id`) REFERENCES `research_plan_node_runs`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_plan_node_runs` ADD CONSTRAINT `research_plan_node_runs_run_fk` FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_plan_node_runs` ADD CONSTRAINT `research_plan_node_runs_plan_version_fk` FOREIGN KEY (`project_id`,`plan_id`,`plan_version_id`) REFERENCES `research_plan_versions`(`project_id`,`plan_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_plan_versions` ADD CONSTRAINT `research_plan_versions_plan_fk` FOREIGN KEY (`project_id`,`plan_id`) REFERENCES `research_plans`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_plans` ADD CONSTRAINT `research_plans_input_revision_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`input_revision_id`) REFERENCES `manuscript_revisions`(`project_id`,`manuscript_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `agent_run_commands_run_time_idx` ON `agent_run_commands` (`run_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_run_commands_node_time_idx` ON `agent_run_commands` (`node_run_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `research_plan_node_runs_run_status_order_idx` ON `research_plan_node_runs` (`run_id`,`status`,`ordinal`);--> statement-breakpoint
CREATE INDEX `research_plan_node_runs_claim_idx` ON `research_plan_node_runs` (`status`,`next_attempt_at`,`updated_at`);--> statement-breakpoint
CREATE INDEX `research_plan_node_runs_plan_version_idx` ON `research_plan_node_runs` (`plan_version_id`,`ordinal`);--> statement-breakpoint
CREATE INDEX `research_plan_versions_plan_status_no_idx` ON `research_plan_versions` (`plan_id`,`status`,`version_no`);--> statement-breakpoint
CREATE INDEX `research_plan_versions_plan_hash_idx` ON `research_plan_versions` (`plan_id`,`content_hash`);--> statement-breakpoint
CREATE INDEX `research_plans_project_status_time_idx` ON `research_plans` (`project_id`,`status`,`updated_at`);
--> statement-breakpoint
ALTER TABLE `research_plans` ADD CONSTRAINT `research_plans_current_version_fk` FOREIGN KEY (`project_id`,`id`,`current_version_id`) REFERENCES `research_plan_versions`(`project_id`,`plan_id`,`id`) ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD CONSTRAINT `agent_run_research_bindings_plan_all_or_none_chk` CHECK ((`plan_id` IS NULL AND `plan_version_id` IS NULL AND `plan_content_hash` IS NULL) OR (`plan_id` IS NOT NULL AND `plan_version_id` IS NOT NULL AND `plan_content_hash` IS NOT NULL));
