-- Keep scope, nullability and their invariant in one atomic MySQL 8 DDL.
-- The default classifies existing replans without rewriting their history.
ALTER TABLE `agent_run_replans`
  ADD `scope` enum('node','plan') DEFAULT 'node' NOT NULL,
  MODIFY COLUMN `target_node_key` varchar(64),
  ADD CONSTRAINT `agent_run_replans_scope_target_chk` CHECK (
    (`agent_run_replans`.`scope` = 'node' and `agent_run_replans`.`target_node_key` is not null)
    or (`agent_run_replans`.`scope` = 'plan' and `agent_run_replans`.`target_node_key` is null)
  );
