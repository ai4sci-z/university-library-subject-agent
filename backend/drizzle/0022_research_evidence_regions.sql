CREATE TABLE `evidence_regions` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`source_snapshot_id` int NOT NULL,
	`corpus_source_id` int NOT NULL,
	`parser_version_id` int NOT NULL,
	`origin_chunk_public_id` varchar(36) NOT NULL,
	`chunk_key` varchar(64) NOT NULL,
	`region_key` varchar(64) NOT NULL,
	`locator_kind` varchar(24) NOT NULL DEFAULT 'text_chunk',
	`chunk_ordinal` int NOT NULL,
	`page_start` int,
	`page_end` int,
	`start_offset` int,
	`end_offset` int,
	`section_path` json,
	`content_hash` varchar(64) NOT NULL,
	`locator_hash` varchar(64) NOT NULL,
	`origin_project_id` int,
	`origin_corpus_source_id` int,
	`origin_snapshot_id` int,
	`origin_ingestion_job_id` int,
	`origin_chunk_id` int,
	`created_by` int NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `evidence_regions_id` PRIMARY KEY(`id`),
	CONSTRAINT `evidence_regions_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `evidence_regions_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `evidence_regions_project_key_uidx` UNIQUE(`project_id`,`region_key`)
);
--> statement-breakpoint
ALTER TABLE `claim_evidence` ADD `evidence_region_id` int;--> statement-breakpoint
ALTER TABLE `evidence_regions` ADD CONSTRAINT `evidence_regions_project_snapshot_fk` FOREIGN KEY (`project_id`,`source_snapshot_id`) REFERENCES `source_snapshots`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `evidence_regions` ADD CONSTRAINT `evidence_regions_project_corpus_source_fk` FOREIGN KEY (`project_id`,`corpus_source_id`) REFERENCES `research_corpus_sources`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `evidence_regions` ADD CONSTRAINT `evidence_regions_project_parser_fk` FOREIGN KEY (`project_id`,`parser_version_id`) REFERENCES `research_parser_versions`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `evidence_regions` ADD CONSTRAINT `evidence_regions_live_chunk_fk` FOREIGN KEY (`origin_project_id`,`origin_corpus_source_id`,`origin_snapshot_id`,`origin_ingestion_job_id`,`origin_chunk_id`) REFERENCES `research_source_chunks`(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `evidence_regions_snapshot_idx` ON `evidence_regions` (`source_snapshot_id`);--> statement-breakpoint
CREATE INDEX `evidence_regions_origin_chunk_idx` ON `evidence_regions` (`origin_chunk_public_id`);--> statement-breakpoint
ALTER TABLE `claim_evidence` ADD CONSTRAINT `claim_evidence_kind_region_chk` CHECK (
    ((`claim_evidence`.`evidence_kind` = 'fulltext' and `claim_evidence`.`evidence_region_id` is not null)
    or (`claim_evidence`.`evidence_kind` <> 'fulltext' and `claim_evidence`.`evidence_region_id` is null))
  );--> statement-breakpoint
ALTER TABLE `claim_evidence` ADD CONSTRAINT `claim_evidence_project_region_fk` FOREIGN KEY (`project_id`,`evidence_region_id`) REFERENCES `evidence_regions`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `claim_evidence_region_idx` ON `claim_evidence` (`evidence_region_id`);