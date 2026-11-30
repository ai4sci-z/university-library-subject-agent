ALTER TABLE `events` ADD `co_organizer` varchar(255);--> statement-breakpoint
ALTER TABLE `events` ADD `official_url` varchar(500);--> statement-breakpoint
ALTER TABLE `events` ADD `notice_url` varchar(500);--> statement-breakpoint
ALTER TABLE `events` ADD `materials_url` varchar(500);--> statement-breakpoint
ALTER TABLE `events` ADD `registration_deadline` datetime;--> statement-breakpoint
ALTER TABLE `events` ADD `agenda` json;--> statement-breakpoint
ALTER TABLE `events` ADD `guests` json;--> statement-breakpoint
ALTER TABLE `events` ADD `participation_notes` text;--> statement-breakpoint
ALTER TABLE `events` ADD `fee_info` varchar(255);--> statement-breakpoint
ALTER TABLE `events` ADD `contact_info` varchar(255);--> statement-breakpoint
ALTER TABLE `events` ADD `change_notice` text;--> statement-breakpoint
ALTER TABLE `events` ADD `metadata_verified_at` datetime;