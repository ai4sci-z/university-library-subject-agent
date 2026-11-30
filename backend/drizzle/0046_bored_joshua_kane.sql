CREATE TEMPORARY TABLE `_research_eval_retry_lineage_preflight` (
	`valid` tinyint NOT NULL,
	CONSTRAINT `_research_eval_retry_lineage_preflight_chk` CHECK (`valid` = 1)
);--> statement-breakpoint
INSERT INTO `_research_eval_retry_lineage_preflight` (`valid`)
SELECT 0 FROM DUAL WHERE
	EXISTS (
		SELECT 1 FROM `audit_logs` AS `audit`
		WHERE `audit`.`action` = 'research_eval.retry'
			AND `audit`.`outcome` = 'success'
			AND (`audit`.`target_type` <> 'research_eval_run'
				OR `audit`.`target_id` IS NULL
				OR COALESCE(JSON_TYPE(`audit`.`after_value`), '') <> 'OBJECT'
				OR COALESCE(JSON_TYPE(JSON_EXTRACT(`audit`.`after_value`, '$.retryOf')), '') <> 'STRING')
	) OR EXISTS (
		SELECT `run`.`id`
		FROM `research_eval_runs` AS `run`
		LEFT JOIN `audit_logs` AS `audit`
			ON `audit`.`target_type` = 'research_eval_run'
			AND `audit`.`target_id` = `run`.`public_id`
			AND `audit`.`outcome` = 'success'
			AND `audit`.`action` IN ('research_eval.create', 'research_eval.retry')
		GROUP BY `run`.`id`
		HAVING COUNT(`audit`.`id`) <> 1
	) OR EXISTS (
		SELECT 1 FROM `audit_logs` AS `audit`
		WHERE `audit`.`action` = 'research_eval.create'
			AND `audit`.`outcome` = 'success'
			AND COALESCE(JSON_CONTAINS_PATH(`audit`.`after_value`, 'one', '$.retryOf'), 0) = 1
	) OR EXISTS (
		SELECT 1
		FROM `audit_logs` AS `audit`
		LEFT JOIN `research_eval_runs` AS `child`
			ON `child`.`public_id` = `audit`.`target_id`
		LEFT JOIN `research_eval_runs` AS `parent`
			ON `parent`.`public_id` = JSON_UNQUOTE(JSON_EXTRACT(`audit`.`after_value`, '$.retryOf'))
		WHERE `audit`.`action` = 'research_eval.retry'
			AND `audit`.`outcome` = 'success'
			AND (`child`.`id` IS NULL
				OR `parent`.`id` IS NULL
				OR `child`.`id` <= `parent`.`id`
				OR `child`.`project_id` <> `parent`.`project_id`
				OR `child`.`dataset_id` <> `parent`.`dataset_id`
				OR `child`.`dataset_hash` <> `parent`.`dataset_hash`
				OR `child`.`created_at` < `parent`.`created_at`
				OR `parent`.`status` NOT IN ('failed', 'cancelled', 'stale')
				OR `audit`.`actor_id` IS NULL
				OR `child`.`created_by` <> `audit`.`actor_id`
				OR `child`.`confirmed_by` <> `audit`.`actor_id`)
	) OR EXISTS (
		SELECT `audit`.`target_id`
		FROM `audit_logs` AS `audit`
		WHERE `audit`.`action` = 'research_eval.retry' AND `audit`.`outcome` = 'success'
		GROUP BY `audit`.`target_id`
		HAVING COUNT(*) <> 1
	) OR EXISTS (
		SELECT JSON_UNQUOTE(JSON_EXTRACT(`audit`.`after_value`, '$.retryOf'))
		FROM `audit_logs` AS `audit`
		WHERE `audit`.`action` = 'research_eval.retry' AND `audit`.`outcome` = 'success'
		GROUP BY JSON_UNQUOTE(JSON_EXTRACT(`audit`.`after_value`, '$.retryOf'))
		HAVING COUNT(*) <> 1
	);--> statement-breakpoint
DROP TEMPORARY TABLE `_research_eval_retry_lineage_preflight`;--> statement-breakpoint
CREATE TEMPORARY TABLE `_research_eval_retry_lineage_map` (
	`child_id` int NOT NULL PRIMARY KEY,
	`parent_id` int NOT NULL,
	UNIQUE KEY `_research_eval_retry_lineage_parent_uidx` (`parent_id`)
);--> statement-breakpoint
INSERT INTO `_research_eval_retry_lineage_map` (`child_id`, `parent_id`)
SELECT `child`.`id`, `parent`.`id`
FROM `audit_logs` AS `audit`
INNER JOIN `research_eval_runs` AS `child`
	ON `child`.`public_id` = `audit`.`target_id`
INNER JOIN `research_eval_runs` AS `parent`
	ON `parent`.`public_id` = JSON_UNQUOTE(JSON_EXTRACT(`audit`.`after_value`, '$.retryOf'))
WHERE `audit`.`action` = 'research_eval.retry'
	AND `audit`.`target_type` = 'research_eval_run'
	AND `audit`.`outcome` = 'success';--> statement-breakpoint
ALTER TABLE `research_eval_runs` ADD `retry_of_run_id` int;--> statement-breakpoint
UPDATE `research_eval_runs` AS `child`
INNER JOIN `_research_eval_retry_lineage_map` AS `lineage` ON `lineage`.`child_id` = `child`.`id`
SET `child`.`retry_of_run_id` = `lineage`.`parent_id`;--> statement-breakpoint
ALTER TABLE `research_eval_runs` ADD CONSTRAINT `research_eval_runs_retry_of_uidx` UNIQUE(`retry_of_run_id`);--> statement-breakpoint
ALTER TABLE `research_eval_runs` ADD CONSTRAINT `research_eval_runs_retry_of_fk` FOREIGN KEY (`project_id`,`dataset_id`,`retry_of_run_id`) REFERENCES `research_eval_runs`(`project_id`,`dataset_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE TRIGGER `research_eval_runs_retry_of_insert_trg`
AFTER INSERT ON `research_eval_runs`
FOR EACH ROW
BEGIN
	IF NEW.`retry_of_run_id` IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM `research_eval_runs` AS `parent`
		WHERE `parent`.`project_id` = NEW.`project_id`
			AND `parent`.`dataset_id` = NEW.`dataset_id`
			AND `parent`.`id` = NEW.`retry_of_run_id`
			AND `parent`.`status` IN ('failed', 'cancelled', 'stale')
			AND `parent`.`id` < NEW.`id`
	) THEN
		SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'research_eval retry parent is not a prior terminal run in the same project and dataset';
	END IF;
END;--> statement-breakpoint
CREATE TRIGGER `research_eval_runs_retry_of_update_trg`
BEFORE UPDATE ON `research_eval_runs`
FOR EACH ROW
BEGIN
	IF NOT (NEW.`retry_of_run_id` <=> OLD.`retry_of_run_id`) THEN
		SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'research_eval retry lineage is immutable';
	END IF;
	IF OLD.`status` IN ('failed', 'cancelled', 'stale')
		AND NEW.`status` NOT IN ('failed', 'cancelled', 'stale')
		AND EXISTS (
			SELECT 1 FROM `research_eval_runs` AS `child`
			WHERE `child`.`project_id` = OLD.`project_id`
				AND `child`.`dataset_id` = OLD.`dataset_id`
				AND `child`.`retry_of_run_id` = OLD.`id`
		) THEN
		SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'research_eval retry parent with descendants must remain terminal';
	END IF;
	IF NEW.`retry_of_run_id` IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM `research_eval_runs` AS `parent`
		WHERE `parent`.`project_id` = NEW.`project_id`
			AND `parent`.`dataset_id` = NEW.`dataset_id`
			AND `parent`.`id` = NEW.`retry_of_run_id`
			AND `parent`.`status` IN ('failed', 'cancelled', 'stale')
			AND `parent`.`id` < NEW.`id`
	) THEN
		SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'research_eval retry parent is not a prior terminal run in the same project and dataset';
	END IF;
END;--> statement-breakpoint
DROP TEMPORARY TABLE `_research_eval_retry_lineage_map`;
