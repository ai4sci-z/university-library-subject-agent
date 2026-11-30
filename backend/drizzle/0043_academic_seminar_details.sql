ALTER TABLE `events` ADD `seminar_research_questions` json;--> statement-breakpoint
ALTER TABLE `events` ADD `seminar_participation_mode` varchar(24);--> statement-breakpoint
ALTER TABLE `events` ADD `seminar_participant_criteria` text;--> statement-breakpoint
ALTER TABLE `events` ADD `seminar_contributors` json;--> statement-breakpoint
ALTER TABLE `events` ADD `seminar_pre_reading_items` json;--> statement-breakpoint
ALTER TABLE `events` ADD `seminar_agenda_items` json;--> statement-breakpoint
ALTER TABLE `events` ADD `seminar_discussion_rules` json;--> statement-breakpoint
ALTER TABLE `events` ADD `seminar_documentation_policy` text;--> statement-breakpoint
ALTER TABLE `events` ADD `seminar_minutes_summary` text;--> statement-breakpoint
ALTER TABLE `events` ADD `seminar_minutes_url` varchar(500);--> statement-breakpoint
ALTER TABLE `events` ADD `seminar_consensus_items` json;