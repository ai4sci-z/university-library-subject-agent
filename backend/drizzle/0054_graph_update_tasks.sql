CREATE TABLE `graph_update_runs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`task_id` int NOT NULL,
	`requested_by` bigint unsigned NOT NULL,
	`trigger` enum('manual','scheduled','retry') NOT NULL,
	`scheduled_for` datetime(3) NOT NULL,
	`status` enum('queued','running','succeeded','failed','cancelled') NOT NULL DEFAULT 'queued',
	`retry_of_id` int,
	`retry_number` int NOT NULL DEFAULT 0,
	`retry_request_key` varchar(36),
	`attempts` int NOT NULL DEFAULT 0,
	`lease_owner` varchar(36),
	`lease_expires_at` datetime(3),
	`started_at` datetime(3),
	`finished_at` datetime(3),
	`graph_version` int,
	`result` json,
	`error_code` varchar(40),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `graph_update_runs_id` PRIMARY KEY(`id`),
	CONSTRAINT `graph_update_runs_slot_uidx` UNIQUE(`task_id`,`scheduled_for`,`retry_number`),
	CONSTRAINT `graph_update_runs_retry_uidx` UNIQUE(`retry_of_id`),
	CONSTRAINT `graph_update_runs_attempts_chk` CHECK(`graph_update_runs`.`attempts` between 0 and 3 and `graph_update_runs`.`retry_number` between 0 and 3),
	CONSTRAINT `graph_update_runs_retry_chk` CHECK((`graph_update_runs`.`trigger` = 'retry' and `graph_update_runs`.`retry_of_id` is not null and `graph_update_runs`.`retry_request_key` is not null and `graph_update_runs`.`retry_number` > 0) or (`graph_update_runs`.`trigger` <> 'retry' and `graph_update_runs`.`retry_of_id` is null and `graph_update_runs`.`retry_request_key` is null and `graph_update_runs`.`retry_number` = 0)),
	CONSTRAINT `graph_update_runs_state_chk` CHECK((`graph_update_runs`.`status` = 'running' and `graph_update_runs`.`lease_owner` is not null and `graph_update_runs`.`lease_expires_at` is not null and `graph_update_runs`.`started_at` is not null and `graph_update_runs`.`finished_at` is null) or (`graph_update_runs`.`status` = 'queued' and `graph_update_runs`.`lease_owner` is null and `graph_update_runs`.`lease_expires_at` is null and `graph_update_runs`.`finished_at` is null) or (`graph_update_runs`.`status` in ('succeeded', 'failed', 'cancelled') and `graph_update_runs`.`lease_owner` is null and `graph_update_runs`.`lease_expires_at` is null and `graph_update_runs`.`finished_at` is not null)),
	CONSTRAINT `graph_update_runs_result_chk` CHECK((`graph_update_runs`.`status` = 'succeeded' and `graph_update_runs`.`result` is not null and `graph_update_runs`.`graph_version` is not null and `graph_update_runs`.`error_code` is null) or (`graph_update_runs`.`status` <> 'succeeded' and `graph_update_runs`.`result` is null))
);
--> statement-breakpoint
CREATE TABLE `graph_update_tasks` (
	`id` int AUTO_INCREMENT NOT NULL,
	`name` varchar(120) NOT NULL,
	`mode` enum('full','incremental') NOT NULL,
	`trigger` enum('manual','scheduled') NOT NULL,
	`run_at` datetime(3) NOT NULL,
	`repeat_minutes` int,
	`next_run_at` datetime(3),
	`enabled` boolean NOT NULL DEFAULT true,
	`created_by` bigint unsigned NOT NULL,
	`request_key` varchar(36) NOT NULL,
	`request_hash` varchar(64) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `graph_update_tasks_id` PRIMARY KEY(`id`),
	CONSTRAINT `graph_update_tasks_request_uidx` UNIQUE(`created_by`,`request_key`),
	CONSTRAINT `graph_update_tasks_schedule_chk` CHECK((`graph_update_tasks`.`trigger` = 'manual' and `graph_update_tasks`.`repeat_minutes` is null and `graph_update_tasks`.`next_run_at` is null and `graph_update_tasks`.`enabled` = 0) or (`graph_update_tasks`.`trigger` = 'scheduled' and (`graph_update_tasks`.`repeat_minutes` is null or `graph_update_tasks`.`repeat_minutes` between 15 and 10080))),
	CONSTRAINT `graph_update_tasks_hash_chk` CHECK(`graph_update_tasks`.`request_hash` regexp '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE `graph_update_runs` ADD CONSTRAINT `graph_update_runs_task_id_graph_update_tasks_id_fk` FOREIGN KEY (`task_id`) REFERENCES `graph_update_tasks`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `graph_update_runs` ADD CONSTRAINT `graph_update_runs_requested_by_users_id_fk` FOREIGN KEY (`requested_by`) REFERENCES `users`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `graph_update_runs` ADD CONSTRAINT `graph_update_runs_retry_fk` FOREIGN KEY (`retry_of_id`) REFERENCES `graph_update_runs`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `graph_update_tasks` ADD CONSTRAINT `graph_update_tasks_created_by_users_id_fk` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `graph_update_runs_queue_idx` ON `graph_update_runs` (`status`,`scheduled_for`,`lease_expires_at`);--> statement-breakpoint
CREATE INDEX `graph_update_runs_task_idx` ON `graph_update_runs` (`task_id`,`id`);--> statement-breakpoint
CREATE INDEX `graph_update_tasks_due_idx` ON `graph_update_tasks` (`enabled`,`next_run_at`,`id`);