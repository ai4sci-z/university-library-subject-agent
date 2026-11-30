CREATE TABLE `metadata_import_batches` (
	`id` int AUTO_INCREMENT NOT NULL,
	`source_name` varchar(160) NOT NULL,
	`input_hash` varchar(64) NOT NULL,
	`rules` json NOT NULL,
	`plan` json NOT NULL,
	`status` enum('validated','invalid','applied') NOT NULL,
	`parent_batch_id` int,
	`created_by` bigint unsigned NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`applied_at` datetime,
	`result` json,
	CONSTRAINT `metadata_import_batches_id` PRIMARY KEY(`id`),
	CONSTRAINT `metadata_import_batches_hash_chk` CHECK(`metadata_import_batches`.`input_hash` regexp '^[0-9a-f]{64}$'),
	CONSTRAINT `metadata_import_batches_plan_size_chk` CHECK(json_length(`metadata_import_batches`.`plan`, '$.records') <= 200 and json_length(`metadata_import_batches`.`plan`, '$.errors') <= 200 and json_extract(`metadata_import_batches`.`plan`, '$.summary.inputRows') between 0 and 200),
	CONSTRAINT `metadata_import_batches_state_chk` CHECK((`metadata_import_batches`.`status` = 'applied' and `metadata_import_batches`.`applied_at` is not null and `metadata_import_batches`.`result` is not null) or (`metadata_import_batches`.`status` in ('validated', 'invalid') and `metadata_import_batches`.`applied_at` is null and `metadata_import_batches`.`result` is null))
);
--> statement-breakpoint
ALTER TABLE `metadata_import_batches` ADD CONSTRAINT `metadata_import_batches_parent_fk` FOREIGN KEY (`parent_batch_id`) REFERENCES `metadata_import_batches`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `metadata_import_batches` ADD CONSTRAINT `metadata_import_batches_created_by_users_id_fk` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `metadata_import_batches_created_idx` ON `metadata_import_batches` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_import_batches_parent_idx` ON `metadata_import_batches` (`parent_batch_id`);
