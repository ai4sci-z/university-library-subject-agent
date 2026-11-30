-- Keep every historical field unchanged. MySQL must materialize the new
-- referenced unique index before adding the self FK in a second ALTER.
-- Release guards reject either phase without its completed migration ledger.
-- Legacy writers omit these columns and continue to append by default.
ALTER TABLE `agent_run_replans`
  ADD `operation` enum('append','replace') DEFAULT 'append' NOT NULL,
  ADD `replaces_replan_id` int,
  ADD `replaces_constraint_hash` varchar(64),
  ADD CONSTRAINT `agent_run_replans_project_run_id_hash_uidx` UNIQUE(`project_id`,`run_id`,`id`,`constraint_hash`),
  ADD CONSTRAINT `agent_run_replans_operation_chk` CHECK (
    (`agent_run_replans`.`operation` = 'append' and `agent_run_replans`.`replaces_replan_id` is null and `agent_run_replans`.`replaces_constraint_hash` is null)
    or (`agent_run_replans`.`operation` = 'replace' and `agent_run_replans`.`scope` = 'plan' and `agent_run_replans`.`target_node_key` is null
      and `agent_run_replans`.`replaces_replan_id` is not null and `agent_run_replans`.`replaces_constraint_hash` is not null)
  );--> statement-breakpoint
ALTER TABLE `agent_run_replans`
  ADD CONSTRAINT `agent_run_replans_replaces_fk` FOREIGN KEY (`project_id`,`run_id`,`replaces_replan_id`,`replaces_constraint_hash`) REFERENCES `agent_run_replans`(`project_id`,`run_id`,`id`,`constraint_hash`) ON DELETE restrict ON UPDATE restrict;
