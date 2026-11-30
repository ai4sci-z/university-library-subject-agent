CREATE TABLE `manuscript_draft_sections` (
	`id` int AUTO_INCREMENT NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`draft_id` int NOT NULL,
	`section_key` varchar(64) NOT NULL,
	`heading` varchar(255) NOT NULL,
	`level` int NOT NULL DEFAULT 1,
	`sort_order` int NOT NULL DEFAULT 0,
	`content` mediumtext NOT NULL,
	`content_hash` varchar(64) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `manuscript_draft_sections_id` PRIMARY KEY(`id`),
	CONSTRAINT `manuscript_draft_sections_key_uidx` UNIQUE(`draft_id`,`section_key`)
);
--> statement-breakpoint
CREATE TABLE `manuscript_drafts` (
	`id` int AUTO_INCREMENT NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`user_id` int NOT NULL,
	`base_revision_id` int NOT NULL,
	`version` int NOT NULL DEFAULT 1,
	`content_hash` varchar(64) NOT NULL,
	`last_request_key` varchar(64) NOT NULL,
	`last_request_hash` varchar(64) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `manuscript_drafts_id` PRIMARY KEY(`id`),
	CONSTRAINT `manuscript_drafts_manuscript_user_uidx` UNIQUE(`manuscript_id`,`user_id`),
	CONSTRAINT `manuscript_drafts_lineage_id_uidx` UNIQUE(`project_id`,`manuscript_id`,`id`)
);
--> statement-breakpoint
ALTER TABLE `manuscript_draft_sections` ADD CONSTRAINT `manuscript_draft_sections_draft_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`draft_id`) REFERENCES `manuscript_drafts`(`project_id`,`manuscript_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `manuscript_drafts` ADD CONSTRAINT `manuscript_drafts_base_revision_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`base_revision_id`) REFERENCES `manuscript_revisions`(`project_id`,`manuscript_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `manuscript_draft_sections_order_idx` ON `manuscript_draft_sections` (`draft_id`,`sort_order`);--> statement-breakpoint
CREATE INDEX `manuscript_drafts_user_updated_idx` ON `manuscript_drafts` (`user_id`,`updated_at`);
