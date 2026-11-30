ALTER TABLE `agent_run_commands` DROP FOREIGN KEY `agent_run_commands_node_fk`;
--> statement-breakpoint
ALTER TABLE `agent_run_commands` DROP INDEX `agent_run_commands_node_fk`;
--> statement-breakpoint
ALTER TABLE `research_plan_node_runs` ADD CONSTRAINT `research_plan_node_runs_project_run_id_uidx` UNIQUE(`project_id`,`run_id`,`id`);--> statement-breakpoint
ALTER TABLE `agent_run_commands` ADD CONSTRAINT `agent_run_commands_node_shape_chk` CHECK ((
    (`agent_run_commands`.`command_type` in ('approve_node', 'reject_node', 'retry_node') and `agent_run_commands`.`node_run_id` is not null and `agent_run_commands`.`expected_node_version` is not null)
    or
    (`agent_run_commands`.`command_type` not in ('approve_node', 'reject_node', 'retry_node') and `agent_run_commands`.`node_run_id` is null and `agent_run_commands`.`expected_node_version` is null)
  ));--> statement-breakpoint
ALTER TABLE `agent_run_commands` ADD CONSTRAINT `agent_run_commands_node_fk` FOREIGN KEY (`project_id`,`run_id`,`node_run_id`) REFERENCES `research_plan_node_runs`(`project_id`,`run_id`,`id`) ON DELETE restrict ON UPDATE no action;
