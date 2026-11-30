CREATE TABLE `agent_run_replan_nodes` (
	`id` int AUTO_INCREMENT NOT NULL,
	`project_id` int NOT NULL,
	`run_id` int NOT NULL,
	`replan_id` int NOT NULL,
	`node_key` varchar(64) NOT NULL,
	`ordinal` int NOT NULL,
	`base_node_run_id` int,
	`direct_changed` boolean NOT NULL DEFAULT false,
	`affected` boolean NOT NULL,
	`reusable` boolean NOT NULL,
	`base_node_spec_hash` varchar(64),
	`candidate_node_spec_hash` varchar(64) NOT NULL,
	`base_execution_basis_hash` varchar(64),
	`candidate_execution_basis_hash` varchar(64) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `agent_run_replan_nodes_id` PRIMARY KEY(`id`),
	CONSTRAINT `agent_run_replan_nodes_replan_key_uidx` UNIQUE(`replan_id`,`node_key`),
	CONSTRAINT `agent_run_replan_nodes_project_run_id_uidx` UNIQUE(`project_id`,`run_id`,`id`),
	CONSTRAINT `agent_run_replan_nodes_shape_chk` CHECK(
    `agent_run_replan_nodes`.`ordinal` >= 0
    and ((`agent_run_replan_nodes`.`base_node_run_id` is null and `agent_run_replan_nodes`.`base_node_spec_hash` is null and `agent_run_replan_nodes`.`base_execution_basis_hash` is null)
      or (`agent_run_replan_nodes`.`base_node_run_id` is not null and `agent_run_replan_nodes`.`base_node_spec_hash` is not null))
    and (`agent_run_replan_nodes`.`reusable` = false or (`agent_run_replan_nodes`.`affected` = false and `agent_run_replan_nodes`.`base_node_run_id` is not null
      and `agent_run_replan_nodes`.`base_execution_basis_hash` is not null
      and `agent_run_replan_nodes`.`base_execution_basis_hash` = `agent_run_replan_nodes`.`candidate_execution_basis_hash`))
  )
);
--> statement-breakpoint
CREATE TABLE `agent_run_replans` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`run_id` int NOT NULL,
	`plan_id` int NOT NULL,
	`base_plan_version_id` int NOT NULL,
	`base_plan_content_hash` varchar(64) NOT NULL,
	`candidate_plan_version_id` int NOT NULL,
	`candidate_plan_content_hash` varchar(64) NOT NULL,
	`target_node_key` varchar(64) NOT NULL,
	`constraint_text` text NOT NULL,
	`constraint_hash` varchar(64) NOT NULL,
	`constraint_bytes` int NOT NULL,
	`impact_hash` varchar(64) NOT NULL,
	`base_run_version` int NOT NULL,
	`base_binding_version` int NOT NULL,
	`status` enum('proposed','approved','rejected') NOT NULL DEFAULT 'proposed',
	`version` int NOT NULL DEFAULT 1,
	`request_key` varchar(64) NOT NULL,
	`request_hash` varchar(64) NOT NULL,
	`created_by` int NOT NULL,
	`decision_key` varchar(64),
	`decision_hash` varchar(64),
	`decided_by` int,
	`decision_reason` varchar(500),
	`decided_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `agent_run_replans_id` PRIMARY KEY(`id`),
	CONSTRAINT `agent_run_replans_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `agent_run_replans_run_request_uidx` UNIQUE(`run_id`,`request_key`),
	CONSTRAINT `agent_run_replans_project_run_id_uidx` UNIQUE(`project_id`,`run_id`,`id`),
	CONSTRAINT `agent_run_replans_candidate_version_uidx` UNIQUE(`candidate_plan_version_id`),
	CONSTRAINT `agent_run_replans_shape_chk` CHECK(
    `agent_run_replans`.`constraint_bytes` > 0 and `agent_run_replans`.`constraint_bytes` <= 4000
    and `agent_run_replans`.`base_run_version` >= 0 and `agent_run_replans`.`base_binding_version` > 0 and `agent_run_replans`.`version` > 0
    and (
      (`agent_run_replans`.`status` = 'proposed' and `agent_run_replans`.`decision_key` is null and `agent_run_replans`.`decision_hash` is null
        and `agent_run_replans`.`decided_by` is null and `agent_run_replans`.`decided_at` is null)
      or
      (`agent_run_replans`.`status` in ('approved', 'rejected') and `agent_run_replans`.`decision_key` is not null
        and `agent_run_replans`.`decision_hash` is not null and `agent_run_replans`.`decided_by` is not null and `agent_run_replans`.`decided_at` is not null)
    )
  )
);
--> statement-breakpoint
ALTER TABLE `agent_run_commands` DROP CONSTRAINT `agent_run_commands_node_shape_chk`;--> statement-breakpoint
ALTER TABLE `agent_run_commands` ADD `replan_id` int;--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD `version` int DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD `replan_count` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD `constraint_bytes` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `research_plan_node_runs` ADD `execution_basis_hash` varchar(64);--> statement-breakpoint
ALTER TABLE `agent_run_replan_nodes` ADD CONSTRAINT `agent_run_replan_nodes_replan_fk` FOREIGN KEY (`project_id`,`run_id`,`replan_id`) REFERENCES `agent_run_replans`(`project_id`,`run_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `agent_run_replan_nodes` ADD CONSTRAINT `agent_run_replan_nodes_base_node_fk` FOREIGN KEY (`project_id`,`run_id`,`base_node_run_id`) REFERENCES `research_plan_node_runs`(`project_id`,`run_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `agent_run_replans` ADD CONSTRAINT `agent_run_replans_binding_fk` FOREIGN KEY (`run_id`,`project_id`) REFERENCES `agent_run_research_bindings`(`run_id`,`project_id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `agent_run_replans` ADD CONSTRAINT `agent_run_replans_base_version_fk` FOREIGN KEY (`project_id`,`plan_id`,`base_plan_version_id`,`base_plan_content_hash`) REFERENCES `research_plan_versions`(`project_id`,`plan_id`,`id`,`content_hash`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `agent_run_replans` ADD CONSTRAINT `agent_run_replans_candidate_version_fk` FOREIGN KEY (`project_id`,`plan_id`,`candidate_plan_version_id`,`candidate_plan_content_hash`) REFERENCES `research_plan_versions`(`project_id`,`plan_id`,`id`,`content_hash`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `agent_run_replan_nodes_replan_order_idx` ON `agent_run_replan_nodes` (`replan_id`,`ordinal`);--> statement-breakpoint
CREATE INDEX `agent_run_replan_nodes_base_node_idx` ON `agent_run_replan_nodes` (`project_id`,`run_id`,`base_node_run_id`);--> statement-breakpoint
CREATE INDEX `agent_run_replans_run_status_time_idx` ON `agent_run_replans` (`run_id`,`status`,`created_at`);--> statement-breakpoint
ALTER TABLE `agent_run_commands` ADD CONSTRAINT `agent_run_commands_node_shape_chk` CHECK ((
    (`agent_run_commands`.`command_type` in ('approve_node', 'reject_node', 'retry_node') and `agent_run_commands`.`node_run_id` is not null
      and `agent_run_commands`.`expected_node_version` is not null and `agent_run_commands`.`replan_id` is null)
    or
    (`agent_run_commands`.`command_type` = 'replan' and `agent_run_commands`.`node_run_id` is null
      and `agent_run_commands`.`expected_node_version` is null and `agent_run_commands`.`replan_id` is not null)
    or
    (`agent_run_commands`.`command_type` not in ('approve_node', 'reject_node', 'retry_node', 'replan')
      and `agent_run_commands`.`node_run_id` is null and `agent_run_commands`.`expected_node_version` is null and `agent_run_commands`.`replan_id` is null)
  ));--> statement-breakpoint
ALTER TABLE `agent_run_research_bindings` ADD CONSTRAINT `agent_run_research_bindings_replan_budget_chk` CHECK (
    `agent_run_research_bindings`.`version` > 0 and `agent_run_research_bindings`.`replan_count` >= 0 and `agent_run_research_bindings`.`constraint_bytes` >= 0
    and `agent_run_research_bindings`.`constraint_bytes` <= 65535
  );--> statement-breakpoint
ALTER TABLE `agent_run_commands` ADD CONSTRAINT `agent_run_commands_replan_fk` FOREIGN KEY (`project_id`,`run_id`,`replan_id`) REFERENCES `agent_run_replans`(`project_id`,`run_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_plan_node_runs` ADD CONSTRAINT `research_plan_node_runs_reused_from_fk` FOREIGN KEY (`project_id`,`run_id`,`reused_from_node_run_id`) REFERENCES `research_plan_node_runs`(`project_id`,`run_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `agent_run_commands_replan_time_idx` ON `agent_run_commands` (`replan_id`,`created_at`);