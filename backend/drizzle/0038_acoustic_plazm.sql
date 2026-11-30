ALTER TABLE `faqs` ADD `summary` varchar(500);--> statement-breakpoint
ALTER TABLE `faqs` ADD `steps` json;--> statement-breakpoint
ALTER TABLE `faqs` ADD `source_name` varchar(160);--> statement-breakpoint
ALTER TABLE `faqs` ADD `source_url` varchar(500);--> statement-breakpoint
ALTER TABLE `faqs` ADD `related_questions` json;--> statement-breakpoint
ALTER TABLE `faqs` ADD `rights_note` varchar(500);--> statement-breakpoint
ALTER TABLE `faqs` ADD `reviewed_at` datetime;--> statement-breakpoint
ALTER TABLE `faqs` ADD `updated_at` timestamp DEFAULT (now()) NOT NULL ON UPDATE CURRENT_TIMESTAMP;--> statement-breakpoint
UPDATE `faqs` SET
  `summary` = LEFT(`answer`, 500),
  `source_name` = '高校图书馆学科智能体平台存量帮助内容',
  `rights_note` = '平台自制帮助说明，已迁移内容由管理员复核后持续更新。',
  `reviewed_at` = `created_at`
WHERE `summary` IS NULL;--> statement-breakpoint
CREATE INDEX `faqs_category_published_sort_idx` ON `faqs` (`category`,`published`,`sort_order`);
