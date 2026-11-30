ALTER TABLE `subject_databases` ADD `eissn` varchar(40);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `journal_scope` text;--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `author_guidelines_url` varchar(500);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `indexing_info` varchar(500);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `open_access_policy` varchar(255);--> statement-breakpoint
ALTER TABLE `subject_databases` ADD `metadata_verified_at` datetime;