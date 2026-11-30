CREATE TABLE `research_eval_budget_reservations` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`eval_run_id` int NOT NULL,
	`run_case_id` int NOT NULL,
	`model_call_id` int NOT NULL,
	`status` enum('reserved','settled','released') NOT NULL DEFAULT 'reserved',
	`reserved_input_tokens` int NOT NULL,
	`reserved_output_tokens` int NOT NULL,
	`reserved_cost_micros` bigint unsigned NOT NULL,
	`actual_input_tokens` int,
	`actual_output_tokens` int,
	`actual_cost_micros` bigint unsigned,
	`request_hash` varchar(64) NOT NULL,
	`settled_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_eval_budget_reservations_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_eval_budget_reservations_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_eval_budget_reservations_call_uidx` UNIQUE(`model_call_id`),
	CONSTRAINT `research_eval_budget_reservations_shape_chk` CHECK(`research_eval_budget_reservations`.`reserved_input_tokens` > 0 and `research_eval_budget_reservations`.`reserved_output_tokens` > 0 and `research_eval_budget_reservations`.`reserved_cost_micros` > 0 and `research_eval_budget_reservations`.`request_hash` regexp '^[0-9a-f]{64}$' and ((`research_eval_budget_reservations`.`status` = 'reserved' and `research_eval_budget_reservations`.`actual_input_tokens` is null and `research_eval_budget_reservations`.`actual_output_tokens` is null and `research_eval_budget_reservations`.`actual_cost_micros` is null and `research_eval_budget_reservations`.`settled_at` is null) or (`research_eval_budget_reservations`.`status` = 'settled' and `research_eval_budget_reservations`.`actual_input_tokens` >= 0 and `research_eval_budget_reservations`.`actual_output_tokens` >= 0 and `research_eval_budget_reservations`.`actual_cost_micros` >= 0 and `research_eval_budget_reservations`.`actual_cost_micros` <= `research_eval_budget_reservations`.`reserved_cost_micros` and `research_eval_budget_reservations`.`settled_at` is not null) or (`research_eval_budget_reservations`.`status` = 'released' and `research_eval_budget_reservations`.`settled_at` is not null)))
);
--> statement-breakpoint
CREATE TABLE `research_eval_case_traces` (
	`id` int AUTO_INCREMENT NOT NULL,
	`project_id` int NOT NULL,
	`eval_run_id` int NOT NULL,
	`run_case_id` int NOT NULL,
	`agent_run_id` int NOT NULL,
	`binding_version` int NOT NULL,
	`binding_hash` varchar(64) NOT NULL,
	`verified_at` datetime NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_eval_case_traces_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_eval_case_traces_case_uidx` UNIQUE(`run_case_id`),
	CONSTRAINT `research_eval_case_traces_shape_chk` CHECK(`research_eval_case_traces`.`binding_version` >= 1 and `research_eval_case_traces`.`binding_hash` regexp '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE `research_eval_cases` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`dataset_id` int NOT NULL,
	`case_key` varchar(80) NOT NULL,
	`case_version` varchar(32) NOT NULL,
	`task_kind` enum('single_turn','multi_turn','artifact','corpus','recovery','security') NOT NULL,
	`ordinal` int NOT NULL,
	`case_hash` varchar(64) NOT NULL,
	`fixture_hash` varchar(64) NOT NULL,
	`definition_document` json NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_eval_cases_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_eval_cases_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_eval_cases_lineage_id_uidx` UNIQUE(`project_id`,`dataset_id`,`id`),
	CONSTRAINT `research_eval_cases_dataset_key_uidx` UNIQUE(`dataset_id`,`case_key`),
	CONSTRAINT `research_eval_cases_dataset_ordinal_uidx` UNIQUE(`dataset_id`,`ordinal`),
	CONSTRAINT `research_eval_cases_shape_chk` CHECK(`research_eval_cases`.`ordinal` >= 0 and `research_eval_cases`.`case_hash` regexp '^[0-9a-f]{64}$' and `research_eval_cases`.`fixture_hash` regexp '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE `research_eval_datasets` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`name` varchar(120) NOT NULL,
	`dataset_version` varchar(120) NOT NULL,
	`schema_version` varchar(80) NOT NULL,
	`maturity` enum('canary','seed','gold') NOT NULL,
	`status` enum('draft','published','retired') NOT NULL DEFAULT 'draft',
	`version` int NOT NULL DEFAULT 1,
	`manifest_hash` varchar(64) NOT NULL,
	`manifest_document` json NOT NULL,
	`fixture_bundle_hash` varchar(64) NOT NULL,
	`case_count` int NOT NULL,
	`source_commit` varchar(40) NOT NULL,
	`migration_head` varchar(120) NOT NULL,
	`created_by` int NOT NULL,
	`published_by` int,
	`published_at` datetime,
	`retired_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_eval_datasets_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_eval_datasets_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_eval_datasets_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_eval_datasets_project_version_uidx` UNIQUE(`project_id`,`dataset_version`),
	CONSTRAINT `research_eval_datasets_hashes_chk` CHECK(`research_eval_datasets`.`manifest_hash` regexp '^[0-9a-f]{64}$' and `research_eval_datasets`.`fixture_bundle_hash` regexp '^[0-9a-f]{64}$' and `research_eval_datasets`.`source_commit` regexp '^[0-9a-f]{40}$'),
	CONSTRAINT `research_eval_datasets_count_chk` CHECK((`research_eval_datasets`.`maturity` = 'gold' and `research_eval_datasets`.`case_count` between 80 and 120) or (`research_eval_datasets`.`maturity` in ('canary','seed') and `research_eval_datasets`.`case_count` between 1 and 120)),
	CONSTRAINT `research_eval_datasets_status_chk` CHECK((`research_eval_datasets`.`status` = 'draft' and `research_eval_datasets`.`published_at` is null and `research_eval_datasets`.`retired_at` is null) or (`research_eval_datasets`.`status` = 'published' and `research_eval_datasets`.`published_by` is not null and `research_eval_datasets`.`published_at` is not null and `research_eval_datasets`.`retired_at` is null) or (`research_eval_datasets`.`status` = 'retired' and `research_eval_datasets`.`published_at` is not null and `research_eval_datasets`.`retired_at` is not null))
);
--> statement-breakpoint
CREATE TABLE `research_eval_judge_pairs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`eval_run_id` int NOT NULL,
	`run_case_id` int NOT NULL,
	`candidate_call_id` int NOT NULL,
	`judge_ab_call_id` int NOT NULL,
	`judge_ba_call_id` int NOT NULL,
	`status` enum('pending','agreed','conflict','error','stale') NOT NULL DEFAULT 'pending',
	`outcome` enum('candidate_a','candidate_b','tie','uncertain'),
	`order_commit_hash` varchar(64) NOT NULL,
	`rubric_hash` varchar(64) NOT NULL,
	`result_hash` varchar(64),
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_eval_judge_pairs_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_eval_judge_pairs_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_eval_judge_pairs_case_uidx` UNIQUE(`run_case_id`),
	CONSTRAINT `research_eval_judge_pairs_hash_chk` CHECK(`research_eval_judge_pairs`.`order_commit_hash` regexp '^[0-9a-f]{64}$' and `research_eval_judge_pairs`.`rubric_hash` regexp '^[0-9a-f]{64}$' and (`research_eval_judge_pairs`.`result_hash` is null or `research_eval_judge_pairs`.`result_hash` regexp '^[0-9a-f]{64}$')),
	CONSTRAINT `research_eval_judge_pairs_distinct_chk` CHECK(`research_eval_judge_pairs`.`candidate_call_id` <> `research_eval_judge_pairs`.`judge_ab_call_id` and `research_eval_judge_pairs`.`candidate_call_id` <> `research_eval_judge_pairs`.`judge_ba_call_id` and `research_eval_judge_pairs`.`judge_ab_call_id` <> `research_eval_judge_pairs`.`judge_ba_call_id`),
	CONSTRAINT `research_eval_judge_pairs_terminal_chk` CHECK((`research_eval_judge_pairs`.`status` = 'pending' and `research_eval_judge_pairs`.`outcome` is null and `research_eval_judge_pairs`.`result_hash` is null and `research_eval_judge_pairs`.`completed_at` is null) or (`research_eval_judge_pairs`.`status` in ('agreed','conflict','error','stale') and `research_eval_judge_pairs`.`result_hash` is not null and `research_eval_judge_pairs`.`completed_at` is not null))
);
--> statement-breakpoint
CREATE TABLE `research_eval_metrics` (
	`id` int AUTO_INCREMENT NOT NULL,
	`project_id` int NOT NULL,
	`eval_run_id` int NOT NULL,
	`run_case_id` int NOT NULL,
	`evaluator_type` enum('rule','retrieval','evidence','judge','expert','artifact','runtime') NOT NULL,
	`metric_name` varchar(80) NOT NULL,
	`value` decimal(20,6) NOT NULL,
	`threshold` decimal(20,6) NOT NULL,
	`direction` enum('gte','lte','eq') NOT NULL,
	`passed` boolean NOT NULL,
	`definition_hash` varchar(64) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_eval_metrics_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_eval_metrics_case_metric_uidx` UNIQUE(`run_case_id`,`evaluator_type`,`metric_name`),
	CONSTRAINT `research_eval_metrics_hash_chk` CHECK(`research_eval_metrics`.`definition_hash` regexp '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE `research_eval_model_calls` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`eval_run_id` int NOT NULL,
	`run_case_id` int NOT NULL,
	`call_kind` enum('candidate','judge_ab','judge_ba') NOT NULL,
	`call_no` int NOT NULL,
	`status` enum('pending','running','succeeded','failed','cancelled','stale') NOT NULL DEFAULT 'pending',
	`model_alias` varchar(160) NOT NULL,
	`model_version` varchar(191) NOT NULL,
	`provider_alias` varchar(120) NOT NULL,
	`prompt_version` varchar(120) NOT NULL,
	`schema_version` varchar(120) NOT NULL,
	`input_hash` varchar(64) NOT NULL,
	`order_hash` varchar(64),
	`rubric_hash` varchar(64),
	`receipt_hash` varchar(64),
	`input_tokens` int NOT NULL DEFAULT 0,
	`output_tokens` int NOT NULL DEFAULT 0,
	`cost_micros` bigint unsigned NOT NULL DEFAULT 0,
	`latency_ms` int NOT NULL DEFAULT 0,
	`error_category` varchar(64),
	`started_at` datetime,
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_eval_model_calls_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_eval_model_calls_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_eval_model_calls_lineage_id_uidx` UNIQUE(`project_id`,`eval_run_id`,`run_case_id`,`id`),
	CONSTRAINT `research_eval_model_calls_case_kind_no_uidx` UNIQUE(`run_case_id`,`call_kind`,`call_no`),
	CONSTRAINT `research_eval_model_calls_hash_chk` CHECK(`research_eval_model_calls`.`call_no` between 1 and 2 and `research_eval_model_calls`.`input_hash` regexp '^[0-9a-f]{64}$' and (`research_eval_model_calls`.`order_hash` is null or `research_eval_model_calls`.`order_hash` regexp '^[0-9a-f]{64}$') and (`research_eval_model_calls`.`rubric_hash` is null or `research_eval_model_calls`.`rubric_hash` regexp '^[0-9a-f]{64}$') and (`research_eval_model_calls`.`receipt_hash` is null or `research_eval_model_calls`.`receipt_hash` regexp '^[0-9a-f]{64}$')),
	CONSTRAINT `research_eval_model_calls_judge_chk` CHECK((`research_eval_model_calls`.`call_kind` = 'candidate' and `research_eval_model_calls`.`order_hash` is null and `research_eval_model_calls`.`rubric_hash` is null) or (`research_eval_model_calls`.`call_kind` in ('judge_ab','judge_ba') and `research_eval_model_calls`.`order_hash` is not null and `research_eval_model_calls`.`rubric_hash` is not null)),
	CONSTRAINT `research_eval_model_calls_terminal_chk` CHECK((`research_eval_model_calls`.`status` in ('succeeded','failed','cancelled','stale') and `research_eval_model_calls`.`completed_at` is not null) or (`research_eval_model_calls`.`status` in ('pending','running') and `research_eval_model_calls`.`completed_at` is null)),
	CONSTRAINT `research_eval_model_calls_usage_chk` CHECK(`research_eval_model_calls`.`input_tokens` >= 0 and `research_eval_model_calls`.`output_tokens` >= 0 and `research_eval_model_calls`.`cost_micros` >= 0 and `research_eval_model_calls`.`latency_ms` >= 0)
);
--> statement-breakpoint
CREATE TABLE `research_eval_run_cases` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`dataset_id` int NOT NULL,
	`eval_run_id` int NOT NULL,
	`eval_case_id` int NOT NULL,
	`status` enum('pending','running','passed','failed','error','cancelled','stale') NOT NULL DEFAULT 'pending',
	`version` int NOT NULL DEFAULT 1,
	`attempt` int NOT NULL DEFAULT 0,
	`max_attempts` int NOT NULL DEFAULT 2,
	`definition_hash` varchar(64) NOT NULL,
	`metrics_complete` boolean NOT NULL DEFAULT false,
	`trace_verified` boolean NOT NULL DEFAULT false,
	`judge_pair_verified` boolean NOT NULL DEFAULT false,
	`latency_ms` int NOT NULL DEFAULT 0,
	`input_tokens` int NOT NULL DEFAULT 0,
	`output_tokens` int NOT NULL DEFAULT 0,
	`cost_micros` bigint unsigned NOT NULL DEFAULT 0,
	`failure_code` varchar(80),
	`started_at` datetime,
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_eval_run_cases_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_eval_run_cases_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_eval_run_cases_lineage_id_uidx` UNIQUE(`project_id`,`eval_run_id`,`id`),
	CONSTRAINT `research_eval_run_cases_run_case_uidx` UNIQUE(`eval_run_id`,`eval_case_id`),
	CONSTRAINT `research_eval_run_cases_shape_chk` CHECK(`research_eval_run_cases`.`version` >= 1 and `research_eval_run_cases`.`attempt` between 0 and `research_eval_run_cases`.`max_attempts` and `research_eval_run_cases`.`max_attempts` between 1 and 2 and `research_eval_run_cases`.`definition_hash` regexp '^[0-9a-f]{64}$' and `research_eval_run_cases`.`latency_ms` >= 0 and `research_eval_run_cases`.`input_tokens` >= 0 and `research_eval_run_cases`.`output_tokens` >= 0 and `research_eval_run_cases`.`cost_micros` >= 0),
	CONSTRAINT `research_eval_run_cases_terminal_chk` CHECK((`research_eval_run_cases`.`status` in ('passed','failed','error','cancelled','stale') and `research_eval_run_cases`.`completed_at` is not null) or (`research_eval_run_cases`.`status` in ('pending','running') and `research_eval_run_cases`.`completed_at` is null)),
	CONSTRAINT `research_eval_run_cases_pass_chk` CHECK(`research_eval_run_cases`.`status` <> 'passed' or (`research_eval_run_cases`.`metrics_complete` = true and `research_eval_run_cases`.`trace_verified` = true))
);
--> statement-breakpoint
CREATE TABLE `research_eval_runs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`dataset_id` int NOT NULL,
	`dataset_hash` varchar(64) NOT NULL,
	`status` enum('queued','running','completed','failed','cancelled','stale') NOT NULL DEFAULT 'queued',
	`phase` enum('prepare','candidate','judge','aggregate','report') NOT NULL DEFAULT 'prepare',
	`version` int NOT NULL DEFAULT 1,
	`request_key` varchar(64) NOT NULL,
	`request_hash` varchar(64) NOT NULL,
	`candidate_model_alias` varchar(160) NOT NULL,
	`judge_model_alias` varchar(160) NOT NULL,
	`processing_policy_version` varchar(120) NOT NULL,
	`version_bundle_hash` varchar(64) NOT NULL,
	`fixture_bundle_hash` varchar(64) NOT NULL,
	`source_commit` varchar(40) NOT NULL,
	`migration_head` varchar(120) NOT NULL,
	`runtime_image_digest` varchar(191) NOT NULL,
	`confirmed_by` int NOT NULL,
	`candidate_confirmed_at` datetime NOT NULL,
	`judge_confirmed_at` datetime NOT NULL,
	`max_candidate_calls` int NOT NULL,
	`max_judge_calls` int NOT NULL,
	`max_input_tokens` int NOT NULL,
	`max_output_tokens` int NOT NULL,
	`max_cost_micros` bigint unsigned NOT NULL,
	`max_wall_time_ms` int NOT NULL,
	`used_candidate_calls` int NOT NULL DEFAULT 0,
	`used_judge_calls` int NOT NULL DEFAULT 0,
	`used_input_tokens` int NOT NULL DEFAULT 0,
	`used_output_tokens` int NOT NULL DEFAULT 0,
	`used_cost_micros` bigint unsigned NOT NULL DEFAULT 0,
	`active_wall_time_ms` int NOT NULL DEFAULT 0,
	`lease_owner` varchar(191),
	`lease_expires_at` datetime,
	`heartbeat_at` datetime,
	`next_attempt_at` datetime,
	`error_category` varchar(64),
	`created_by` int NOT NULL,
	`started_at` datetime,
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_eval_runs_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_eval_runs_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_eval_runs_lineage_id_uidx` UNIQUE(`project_id`,`dataset_id`,`id`),
	CONSTRAINT `research_eval_runs_creator_request_uidx` UNIQUE(`created_by`,`request_key`),
	CONSTRAINT `research_eval_runs_hashes_chk` CHECK(`research_eval_runs`.`dataset_hash` regexp '^[0-9a-f]{64}$' and `research_eval_runs`.`request_hash` regexp '^[0-9a-f]{64}$' and `research_eval_runs`.`version_bundle_hash` regexp '^[0-9a-f]{64}$' and `research_eval_runs`.`fixture_bundle_hash` regexp '^[0-9a-f]{64}$' and `research_eval_runs`.`source_commit` regexp '^[0-9a-f]{40}$'),
	CONSTRAINT `research_eval_runs_budget_chk` CHECK(`research_eval_runs`.`max_candidate_calls` between 1 and 240 and `research_eval_runs`.`max_judge_calls` between 2 and 480 and `research_eval_runs`.`max_input_tokens` > 0 and `research_eval_runs`.`max_output_tokens` > 0 and `research_eval_runs`.`max_cost_micros` > 0 and `research_eval_runs`.`max_wall_time_ms` between 1000 and 86400000 and `research_eval_runs`.`used_candidate_calls` between 0 and `research_eval_runs`.`max_candidate_calls` and `research_eval_runs`.`used_judge_calls` between 0 and `research_eval_runs`.`max_judge_calls` and `research_eval_runs`.`used_input_tokens` between 0 and `research_eval_runs`.`max_input_tokens` and `research_eval_runs`.`used_output_tokens` between 0 and `research_eval_runs`.`max_output_tokens` and `research_eval_runs`.`used_cost_micros` between 0 and `research_eval_runs`.`max_cost_micros` and `research_eval_runs`.`active_wall_time_ms` between 0 and `research_eval_runs`.`max_wall_time_ms`),
	CONSTRAINT `research_eval_runs_lease_chk` CHECK((`research_eval_runs`.`status` = 'running' and `research_eval_runs`.`lease_owner` is not null and `research_eval_runs`.`lease_expires_at` is not null) or (`research_eval_runs`.`status` <> 'running' and `research_eval_runs`.`lease_owner` is null and `research_eval_runs`.`lease_expires_at` is null)),
	CONSTRAINT `research_eval_runs_terminal_chk` CHECK((`research_eval_runs`.`status` in ('completed','failed','cancelled','stale') and `research_eval_runs`.`completed_at` is not null) or (`research_eval_runs`.`status` in ('queued','running') and `research_eval_runs`.`completed_at` is null)),
	CONSTRAINT `research_eval_runs_model_separation_chk` CHECK(`research_eval_runs`.`candidate_model_alias` <> `research_eval_runs`.`judge_model_alias`)
);
--> statement-breakpoint
ALTER TABLE `research_eval_budget_reservations` ADD CONSTRAINT `research_eval_budget_reservations_call_fk` FOREIGN KEY (`project_id`,`eval_run_id`,`run_case_id`,`model_call_id`) REFERENCES `research_eval_model_calls`(`project_id`,`eval_run_id`,`run_case_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_case_traces` ADD CONSTRAINT `research_eval_case_traces_case_fk` FOREIGN KEY (`project_id`,`eval_run_id`,`run_case_id`) REFERENCES `research_eval_run_cases`(`project_id`,`eval_run_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_case_traces` ADD CONSTRAINT `research_eval_case_traces_binding_fk` FOREIGN KEY (`agent_run_id`,`project_id`) REFERENCES `agent_run_research_bindings`(`run_id`,`project_id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_cases` ADD CONSTRAINT `research_eval_cases_dataset_fk` FOREIGN KEY (`project_id`,`dataset_id`) REFERENCES `research_eval_datasets`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_datasets` ADD CONSTRAINT `research_eval_datasets_project_fk` FOREIGN KEY (`project_id`) REFERENCES `research_projects`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_judge_pairs` ADD CONSTRAINT `research_eval_judge_pairs_candidate_fk` FOREIGN KEY (`project_id`,`eval_run_id`,`run_case_id`,`candidate_call_id`) REFERENCES `research_eval_model_calls`(`project_id`,`eval_run_id`,`run_case_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_judge_pairs` ADD CONSTRAINT `research_eval_judge_pairs_ab_fk` FOREIGN KEY (`project_id`,`eval_run_id`,`run_case_id`,`judge_ab_call_id`) REFERENCES `research_eval_model_calls`(`project_id`,`eval_run_id`,`run_case_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_judge_pairs` ADD CONSTRAINT `research_eval_judge_pairs_ba_fk` FOREIGN KEY (`project_id`,`eval_run_id`,`run_case_id`,`judge_ba_call_id`) REFERENCES `research_eval_model_calls`(`project_id`,`eval_run_id`,`run_case_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_metrics` ADD CONSTRAINT `research_eval_metrics_case_fk` FOREIGN KEY (`project_id`,`eval_run_id`,`run_case_id`) REFERENCES `research_eval_run_cases`(`project_id`,`eval_run_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_model_calls` ADD CONSTRAINT `research_eval_model_calls_case_fk` FOREIGN KEY (`project_id`,`eval_run_id`,`run_case_id`) REFERENCES `research_eval_run_cases`(`project_id`,`eval_run_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_run_cases` ADD CONSTRAINT `research_eval_run_cases_run_fk` FOREIGN KEY (`project_id`,`dataset_id`,`eval_run_id`) REFERENCES `research_eval_runs`(`project_id`,`dataset_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_run_cases` ADD CONSTRAINT `research_eval_run_cases_case_fk` FOREIGN KEY (`project_id`,`dataset_id`,`eval_case_id`) REFERENCES `research_eval_cases`(`project_id`,`dataset_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_eval_runs` ADD CONSTRAINT `research_eval_runs_dataset_fk` FOREIGN KEY (`project_id`,`dataset_id`) REFERENCES `research_eval_datasets`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `research_eval_budget_reservations_run_status_idx` ON `research_eval_budget_reservations` (`eval_run_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `research_eval_case_traces_agent_run_idx` ON `research_eval_case_traces` (`project_id`,`agent_run_id`);--> statement-breakpoint
CREATE INDEX `research_eval_datasets_status_time_idx` ON `research_eval_datasets` (`project_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `research_eval_metrics_run_idx` ON `research_eval_metrics` (`eval_run_id`,`evaluator_type`,`metric_name`);--> statement-breakpoint
CREATE INDEX `research_eval_model_calls_run_status_idx` ON `research_eval_model_calls` (`eval_run_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `research_eval_run_cases_status_idx` ON `research_eval_run_cases` (`eval_run_id`,`status`,`id`);--> statement-breakpoint
CREATE INDEX `research_eval_runs_claim_idx` ON `research_eval_runs` (`status`,`next_attempt_at`,`updated_at`);--> statement-breakpoint
CREATE INDEX `research_eval_runs_project_time_idx` ON `research_eval_runs` (`project_id`,`created_at`);