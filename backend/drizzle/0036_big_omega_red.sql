ALTER TABLE `frontier_news` ADD `author` varchar(255);--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `body` mediumtext;--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `highlights` json;--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `official_document_url` varchar(500);--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `document_number` varchar(120);--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `version_label` varchar(120);--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `issuing_body` varchar(255);--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `effective_at` datetime;--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `methodology` text;--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `data_sources` json;--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `related_event_title` varchar(255);--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `related_event_url` varchar(500);--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `correction_notice` text;--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `evidence_sources` json;--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `rights_note` varchar(500);--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `metadata_verified_at` datetime;--> statement-breakpoint
ALTER TABLE `frontier_news` ADD `status` enum('draft','pending','published','rejected','archived') DEFAULT 'published' NOT NULL;