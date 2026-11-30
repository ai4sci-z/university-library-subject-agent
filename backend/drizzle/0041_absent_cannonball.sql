ALTER TABLE `events` ADD `salon_theme` varchar(255);--> statement-breakpoint
ALTER TABLE `events` ADD `salon_facilitators` json;--> statement-breakpoint
ALTER TABLE `events` ADD `salon_capacity_note` varchar(500);--> statement-breakpoint
ALTER TABLE `events` ADD `salon_discussion_rules` json;--> statement-breakpoint
ALTER TABLE `events` ADD `salon_pre_reading_items` json;--> statement-breakpoint
ALTER TABLE `events` ADD `salon_discussion_prompts` json;--> statement-breakpoint
ALTER TABLE `events` ADD `salon_exchange_record_summary` text;--> statement-breakpoint
ALTER TABLE `events` ADD `salon_exchange_record_url` varchar(500);