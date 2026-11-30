ALTER TABLE `events` ADD `competition_tracks` json;--> statement-breakpoint
ALTER TABLE `events` ADD `eligibility` text;--> statement-breakpoint
ALTER TABLE `events` ADD `team_rules` text;--> statement-breakpoint
ALTER TABLE `events` ADD `competition_schedule` json;--> statement-breakpoint
ALTER TABLE `events` ADD `submission_requirements` text;--> statement-breakpoint
ALTER TABLE `events` ADD `judging_criteria` json;--> statement-breakpoint
ALTER TABLE `events` ADD `awards` json;--> statement-breakpoint
ALTER TABLE `events` ADD `appeal_process` text;--> statement-breakpoint
ALTER TABLE `events` ADD `source_name` varchar(160);--> statement-breakpoint
ALTER TABLE `events` ADD `source_url` varchar(500);--> statement-breakpoint
ALTER TABLE `events` ADD `rights_note` varchar(500);