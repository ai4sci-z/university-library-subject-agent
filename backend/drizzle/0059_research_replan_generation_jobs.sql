CREATE TABLE `research_replan_generation_jobs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`run_id` int NOT NULL,
	`plan_id` int NOT NULL,
	`base_plan_version_id` int NOT NULL,
	`base_plan_content_hash` varchar(64) NOT NULL,
	`target_node_run_id` int NOT NULL,
	`base_run_version` int NOT NULL,
	`base_binding_version` int NOT NULL,
	`frozen_input` json NOT NULL,
	`input_hash` varchar(64) NOT NULL,
	`status` enum('queued','running','ready','failed','cancelled','stale') NOT NULL DEFAULT 'queued',
	`dispatch_state` enum('unarmed','armed','received') NOT NULL DEFAULT 'unarmed',
	`version` int NOT NULL DEFAULT 1,
	`attempt` int NOT NULL DEFAULT 0,
	`max_attempts` int NOT NULL DEFAULT 3,
	`lease_epoch` int NOT NULL DEFAULT 0,
	`lease_owner` varchar(64),
	`lease_expires_at` datetime(3),
	`heartbeat_at` datetime(3),
	`call_step_id` int,
	`compiled_result` json,
	`compiled_result_hash` varchar(64),
	`output_replan_id` int,
	`error_category` varchar(48),
	`request_key` varchar(64) NOT NULL,
	`request_hash` varchar(64) NOT NULL,
	`created_by` int NOT NULL,
	`cancel_key` varchar(64),
	`cancel_hash` varchar(64),
	`started_at` datetime,
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_replan_generation_jobs_id` PRIMARY KEY(`id`),
	CONSTRAINT `replan_generation_public_uidx` UNIQUE(`public_id`),
	CONSTRAINT `replan_generation_request_uidx` UNIQUE(`run_id`,`request_key`),
	CONSTRAINT `replan_generation_call_uidx` UNIQUE(`call_step_id`),
	CONSTRAINT `replan_generation_preview_uidx` UNIQUE(`output_replan_id`),
	CONSTRAINT `replan_generation_shape_chk` CHECK(
    `research_replan_generation_jobs`.`version` > 0 and `research_replan_generation_jobs`.`base_run_version` > 0 and `research_replan_generation_jobs`.`base_binding_version` > 0
    and `research_replan_generation_jobs`.`attempt` >= 0 and `research_replan_generation_jobs`.`attempt` <= `research_replan_generation_jobs`.`max_attempts` and `research_replan_generation_jobs`.`max_attempts` = 3
    and `research_replan_generation_jobs`.`lease_epoch` >= `research_replan_generation_jobs`.`attempt`
    and ((`research_replan_generation_jobs`.`status` in ('queued','running') and `research_replan_generation_jobs`.`completed_at` is null)
      or (`research_replan_generation_jobs`.`status` in ('ready','failed','cancelled','stale') and `research_replan_generation_jobs`.`completed_at` is not null))
    and ((`research_replan_generation_jobs`.`status` = 'running' and `research_replan_generation_jobs`.`lease_owner` is not null and `research_replan_generation_jobs`.`lease_expires_at` is not null and `research_replan_generation_jobs`.`heartbeat_at` is not null)
      or (`research_replan_generation_jobs`.`status` <> 'running' and `research_replan_generation_jobs`.`lease_owner` is null and `research_replan_generation_jobs`.`lease_expires_at` is null))
    and ((`research_replan_generation_jobs`.`dispatch_state` = 'unarmed' and `research_replan_generation_jobs`.`call_step_id` is null)
      or (`research_replan_generation_jobs`.`dispatch_state` in ('armed','received') and `research_replan_generation_jobs`.`call_step_id` is not null))
    and (`research_replan_generation_jobs`.`status` <> 'queued' or `research_replan_generation_jobs`.`dispatch_state` <> 'armed')
    and ((`research_replan_generation_jobs`.`compiled_result` is null and `research_replan_generation_jobs`.`compiled_result_hash` is null)
      or (`research_replan_generation_jobs`.`dispatch_state` = 'received' and `research_replan_generation_jobs`.`compiled_result` is not null and `research_replan_generation_jobs`.`compiled_result_hash` is not null))
    and ((`research_replan_generation_jobs`.`status` = 'ready' and `research_replan_generation_jobs`.`output_replan_id` is not null and `research_replan_generation_jobs`.`compiled_result` is not null)
      or (`research_replan_generation_jobs`.`status` <> 'ready' and `research_replan_generation_jobs`.`output_replan_id` is null))
    and ((`research_replan_generation_jobs`.`cancel_key` is null and `research_replan_generation_jobs`.`cancel_hash` is null)
      or (`research_replan_generation_jobs`.`cancel_key` is not null and `research_replan_generation_jobs`.`cancel_hash` is not null))
  )
);
--> statement-breakpoint
ALTER TABLE `research_replan_generation_jobs` ADD CONSTRAINT `replan_generation_binding_fk` FOREIGN KEY (`run_id`,`project_id`) REFERENCES `agent_run_research_bindings`(`run_id`,`project_id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_replan_generation_jobs` ADD CONSTRAINT `replan_generation_version_fk` FOREIGN KEY (`project_id`,`plan_id`,`base_plan_version_id`,`base_plan_content_hash`) REFERENCES `research_plan_versions`(`project_id`,`plan_id`,`id`,`content_hash`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_replan_generation_jobs` ADD CONSTRAINT `replan_generation_node_fk` FOREIGN KEY (`project_id`,`run_id`,`target_node_run_id`) REFERENCES `research_plan_node_runs`(`project_id`,`run_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_replan_generation_jobs` ADD CONSTRAINT `replan_generation_step_fk` FOREIGN KEY (`call_step_id`) REFERENCES `agent_run_steps`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_replan_generation_jobs` ADD CONSTRAINT `replan_generation_preview_fk` FOREIGN KEY (`project_id`,`run_id`,`output_replan_id`) REFERENCES `agent_run_replans`(`project_id`,`run_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `replan_generation_claim_idx` ON `research_replan_generation_jobs` (`status`,`lease_expires_at`,`created_at`);