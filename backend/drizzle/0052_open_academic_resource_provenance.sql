ALTER TABLE `resources` ADD `external_provider` varchar(64);--> statement-breakpoint
ALTER TABLE `resources` ADD `external_record_id` varchar(255);--> statement-breakpoint
ALTER TABLE `resources` ADD `external_snapshot_hash` varchar(64);--> statement-breakpoint
ALTER TABLE `resources` ADD `external_retrieved_at` datetime;--> statement-breakpoint
ALTER TABLE `resources` ADD CONSTRAINT `resources_external_identity_uidx` UNIQUE(`external_provider`,`external_record_id`);