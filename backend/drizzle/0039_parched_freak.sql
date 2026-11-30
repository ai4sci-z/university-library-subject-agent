ALTER TABLE `subject_databases` ADD `journal_access_mode` enum('open_access','hybrid','subscription','unknown') DEFAULT 'unknown';--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `license_name` varchar(160);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `license_url` varchar(500);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `access_note` varchar(500);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `latest_issue_label` varchar(160);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `latest_issue_published_at` datetime;--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `latest_issue_url` varchar(500);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `latest_issue_contents` json;--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `metadata_source_name` varchar(160);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `metadata_source_url` varchar(500);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `rights_note` varchar(500);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `updated_at` timestamp DEFAULT (now()) NOT NULL ON UPDATE CURRENT_TIMESTAMP;--> statement-breakpoint
UPDATE `subject_databases`
SET `journal_access_mode` = CASE
      WHEN `access_type` = 'subscription' THEN 'subscription'
      WHEN `access_type` = 'campus' THEN 'subscription'
      ELSE 'unknown'
    END,
    `access_note` = COALESCE(NULLIF(`open_access_policy`, ''), '访问条件尚待来源复核，请以期刊官方页面和本馆订阅状态为准。'),
    `metadata_source_name` = COALESCE(NULLIF(`publisher`, ''), '期刊官方页面'),
    `metadata_source_url` = `url`,
    `rights_note` = '平台仅提供期刊元数据与经核验的官方入口，不缓存或分发未经授权的全文。'
WHERE `database_type` = 'journal';
