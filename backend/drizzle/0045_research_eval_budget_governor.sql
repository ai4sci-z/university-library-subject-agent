CREATE TEMPORARY TABLE `_research_eval_budget_governor_preflight` (
	`valid` tinyint NOT NULL,
	CONSTRAINT `_research_eval_budget_governor_preflight_chk` CHECK (`valid` = 1)
);--> statement-breakpoint
INSERT INTO `_research_eval_budget_governor_preflight` (`valid`)
SELECT 0 FROM DUAL WHERE EXISTS (
	SELECT 1 FROM `research_eval_budget_reservations` AS `reservation`
	WHERE `reservation`.`status` = 'settled'
		AND (`reservation`.`actual_input_tokens` > `reservation`.`reserved_input_tokens`
			OR `reservation`.`actual_output_tokens` > `reservation`.`reserved_output_tokens`
			OR `reservation`.`actual_cost_micros` > `reservation`.`reserved_cost_micros`)
) OR EXISTS (
	SELECT 1
	FROM `research_eval_budget_reservations` AS `reservation`
	INNER JOIN `research_eval_model_calls` AS `model_call`
		ON `model_call`.`id` = `reservation`.`model_call_id`
		AND `model_call`.`eval_run_id` = `reservation`.`eval_run_id`
	INNER JOIN `research_eval_runs` AS `eval_run`
		ON `eval_run`.`id` = `reservation`.`eval_run_id`
	WHERE `reservation`.`status` = 'reserved'
	GROUP BY `eval_run`.`id`, `eval_run`.`status`,
		`eval_run`.`used_candidate_calls`, `eval_run`.`max_candidate_calls`,
		`eval_run`.`used_judge_calls`, `eval_run`.`max_judge_calls`,
		`eval_run`.`used_input_tokens`, `eval_run`.`max_input_tokens`,
		`eval_run`.`used_output_tokens`, `eval_run`.`max_output_tokens`,
		`eval_run`.`used_cost_micros`, `eval_run`.`max_cost_micros`
	HAVING `eval_run`.`status` <> 'running'
		OR `eval_run`.`used_candidate_calls` + SUM(CASE WHEN `model_call`.`call_kind` = 'candidate' THEN 1 ELSE 0 END) > `eval_run`.`max_candidate_calls`
		OR `eval_run`.`used_judge_calls` + SUM(CASE WHEN `model_call`.`call_kind` IN ('judge_ab','judge_ba') THEN 1 ELSE 0 END) > `eval_run`.`max_judge_calls`
		OR `eval_run`.`used_input_tokens` + SUM(`reservation`.`reserved_input_tokens`) > `eval_run`.`max_input_tokens`
		OR `eval_run`.`used_output_tokens` + SUM(`reservation`.`reserved_output_tokens`) > `eval_run`.`max_output_tokens`
		OR `eval_run`.`used_cost_micros` + SUM(`reservation`.`reserved_cost_micros`) > `eval_run`.`max_cost_micros`
);--> statement-breakpoint
DROP TEMPORARY TABLE `_research_eval_budget_governor_preflight`;--> statement-breakpoint
ALTER TABLE `research_eval_runs` ADD `reserved_candidate_calls` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `research_eval_runs` ADD `reserved_judge_calls` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `research_eval_runs` ADD `reserved_input_tokens` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `research_eval_runs` ADD `reserved_output_tokens` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `research_eval_runs` ADD `reserved_cost_micros` bigint unsigned DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `research_eval_runs` AS `run`
LEFT JOIN (
	SELECT `reservation`.`eval_run_id` AS `eval_run_id`,
		SUM(CASE WHEN `model_call`.`call_kind` = 'candidate' THEN 1 ELSE 0 END) AS `candidate_calls`,
		SUM(CASE WHEN `model_call`.`call_kind` IN ('judge_ab','judge_ba') THEN 1 ELSE 0 END) AS `judge_calls`,
		SUM(`reservation`.`reserved_input_tokens`) AS `input_tokens`,
		SUM(`reservation`.`reserved_output_tokens`) AS `output_tokens`,
		SUM(`reservation`.`reserved_cost_micros`) AS `cost_micros`
	FROM `research_eval_budget_reservations` AS `reservation`
	INNER JOIN `research_eval_model_calls` AS `model_call`
		ON `model_call`.`id` = `reservation`.`model_call_id`
		AND `model_call`.`eval_run_id` = `reservation`.`eval_run_id`
	WHERE `reservation`.`status` = 'reserved'
	GROUP BY `reservation`.`eval_run_id`
) AS `outstanding` ON `outstanding`.`eval_run_id` = `run`.`id`
SET `run`.`reserved_candidate_calls` = COALESCE(`outstanding`.`candidate_calls`, 0),
	`run`.`reserved_judge_calls` = COALESCE(`outstanding`.`judge_calls`, 0),
	`run`.`reserved_input_tokens` = COALESCE(`outstanding`.`input_tokens`, 0),
	`run`.`reserved_output_tokens` = COALESCE(`outstanding`.`output_tokens`, 0),
	`run`.`reserved_cost_micros` = COALESCE(`outstanding`.`cost_micros`, 0);--> statement-breakpoint
ALTER TABLE `research_eval_budget_reservations` ADD CONSTRAINT `research_eval_budget_reservations_actual_lte_reserved_chk` CHECK (`research_eval_budget_reservations`.`status` <> 'settled' or (`research_eval_budget_reservations`.`actual_input_tokens` <= `research_eval_budget_reservations`.`reserved_input_tokens` and `research_eval_budget_reservations`.`actual_output_tokens` <= `research_eval_budget_reservations`.`reserved_output_tokens` and `research_eval_budget_reservations`.`actual_cost_micros` <= `research_eval_budget_reservations`.`reserved_cost_micros`));--> statement-breakpoint
ALTER TABLE `research_eval_runs` ADD CONSTRAINT `research_eval_runs_reserved_budget_chk` CHECK (`research_eval_runs`.`reserved_candidate_calls` >= 0 and `research_eval_runs`.`reserved_judge_calls` >= 0 and `research_eval_runs`.`reserved_input_tokens` >= 0 and `research_eval_runs`.`reserved_output_tokens` >= 0 and `research_eval_runs`.`reserved_cost_micros` >= 0 and (`research_eval_runs`.`status` = 'running' or (`research_eval_runs`.`reserved_candidate_calls` = 0 and `research_eval_runs`.`reserved_judge_calls` = 0 and `research_eval_runs`.`reserved_input_tokens` = 0 and `research_eval_runs`.`reserved_output_tokens` = 0 and `research_eval_runs`.`reserved_cost_micros` = 0)) and `research_eval_runs`.`used_candidate_calls` + `research_eval_runs`.`reserved_candidate_calls` <= `research_eval_runs`.`max_candidate_calls` and `research_eval_runs`.`used_judge_calls` + `research_eval_runs`.`reserved_judge_calls` <= `research_eval_runs`.`max_judge_calls` and `research_eval_runs`.`used_input_tokens` + `research_eval_runs`.`reserved_input_tokens` <= `research_eval_runs`.`max_input_tokens` and `research_eval_runs`.`used_output_tokens` + `research_eval_runs`.`reserved_output_tokens` <= `research_eval_runs`.`max_output_tokens` and `research_eval_runs`.`used_cost_micros` + `research_eval_runs`.`reserved_cost_micros` <= `research_eval_runs`.`max_cost_micros`);
