CREATE TEMPORARY TABLE `_research_eval_judge_result_preflight` (
	`valid` tinyint NOT NULL,
	CONSTRAINT `_research_eval_judge_result_preflight_chk` CHECK (`valid` = 1)
);--> statement-breakpoint
INSERT INTO `_research_eval_judge_result_preflight` (`valid`)
SELECT 0 FROM DUAL WHERE EXISTS (
	SELECT 1 FROM `research_eval_model_calls`
	WHERE `status` = 'succeeded' AND `call_kind` IN ('judge_ab','judge_ba')
);--> statement-breakpoint
DROP TEMPORARY TABLE `_research_eval_judge_result_preflight`;--> statement-breakpoint
ALTER TABLE `research_eval_model_calls` ADD `position_decision` enum('first','second','tie','uncertain');--> statement-breakpoint
ALTER TABLE `research_eval_model_calls` ADD `output_hash` varchar(64);--> statement-breakpoint
ALTER TABLE `research_eval_model_calls` ADD CONSTRAINT `research_eval_model_calls_result_chk` CHECK ((`research_eval_model_calls`.`status` = 'succeeded' and ((`research_eval_model_calls`.`call_kind` = 'candidate' and `research_eval_model_calls`.`position_decision` is null and (`research_eval_model_calls`.`output_hash` is null or `research_eval_model_calls`.`output_hash` regexp '^[0-9a-f]{64}$')) or (`research_eval_model_calls`.`call_kind` in ('judge_ab','judge_ba') and `research_eval_model_calls`.`position_decision` is not null and `research_eval_model_calls`.`output_hash` regexp '^[0-9a-f]{64}$'))) or (`research_eval_model_calls`.`status` <> 'succeeded' and `research_eval_model_calls`.`output_hash` is null and `research_eval_model_calls`.`position_decision` is null));
