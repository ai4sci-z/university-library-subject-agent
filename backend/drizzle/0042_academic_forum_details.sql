ALTER TABLE `events` ADD `forum_theme` varchar(255);--> statement-breakpoint
ALTER TABLE `events` ADD `forum_keynote` text;--> statement-breakpoint
ALTER TABLE `events` ADD `forum_moderators` json;--> statement-breakpoint
ALTER TABLE `events` ADD `forum_speakers` json;--> statement-breakpoint
ALTER TABLE `events` ADD `forum_sessions` json;--> statement-breakpoint
ALTER TABLE `events` ADD `forum_audience` text;--> statement-breakpoint
ALTER TABLE `events` ADD `forum_capacity_note` varchar(500);--> statement-breakpoint
ALTER TABLE `events` ADD `forum_registration_notes` text;--> statement-breakpoint
ALTER TABLE `events` ADD `forum_interaction_rules` json;--> statement-breakpoint
ALTER TABLE `events` ADD `forum_resource_links` json;--> statement-breakpoint
ALTER TABLE `events` ADD `forum_outcome_summary` text;