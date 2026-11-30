CREATE TABLE `research_chunk_embeddings` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`corpus_source_id` int NOT NULL,
	`snapshot_id` int NOT NULL,
	`ingestion_job_id` int NOT NULL,
	`chunk_id` int NOT NULL,
	`provider` varchar(80) NOT NULL,
	`model` varchar(191) NOT NULL,
	`model_version` varchar(80) NOT NULL,
	`dimensions` int NOT NULL,
	`input_hash` varchar(64) NOT NULL,
	`embedding` json,
	`status` enum('pending','ready','failed','invalidated') NOT NULL DEFAULT 'pending',
	`error_code` varchar(80),
	`error_message` text,
	`invalidated_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_chunk_embeddings_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_chunk_embeddings_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_chunk_embeddings_chunk_model_uidx` UNIQUE(`chunk_id`,`provider`,`model`,`model_version`)
);
--> statement-breakpoint
CREATE TABLE `research_corpora` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`name` varchar(255) NOT NULL,
	`description` text,
	`status` enum('active','archived') NOT NULL DEFAULT 'active',
	`version` int NOT NULL DEFAULT 1,
	`created_by` int NOT NULL,
	`archived_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_corpora_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_corpora_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_corpora_project_id_uidx` UNIQUE(`project_id`,`id`)
);
--> statement-breakpoint
CREATE TABLE `research_corpus_sources` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`corpus_id` int NOT NULL,
	`source_id` int NOT NULL,
	`snapshot_id` int NOT NULL,
	`object_id` int NOT NULL,
	`edition_label` varchar(255),
	`ordinal` int NOT NULL DEFAULT 0,
	`status` enum('pending','ingesting','ready','failed','revoked') NOT NULL DEFAULT 'pending',
	`version` int NOT NULL DEFAULT 1,
	`created_by` int NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	`revoked_at` datetime,
	CONSTRAINT `research_corpus_sources_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_corpus_sources_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_corpus_sources_corpus_object_uidx` UNIQUE(`corpus_id`,`object_id`),
	CONSTRAINT `research_corpus_sources_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_corpus_sources_lineage_id_uidx` UNIQUE(`project_id`,`corpus_id`,`id`)
);
--> statement-breakpoint
CREATE TABLE `research_ingestion_jobs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`corpus_id` int NOT NULL,
	`corpus_source_id` int NOT NULL,
	`snapshot_id` int NOT NULL,
	`parser_version_id` int NOT NULL,
	`status` enum('queued','running','paused','completed','failed','cancelled') NOT NULL DEFAULT 'queued',
	`phase` enum('verify','parse','chunk','embed','index','finalize') NOT NULL DEFAULT 'verify',
	`version` int NOT NULL DEFAULT 1,
	`request_key` varchar(64) NOT NULL,
	`input_hash` varchar(64) NOT NULL,
	`attempt` int NOT NULL DEFAULT 0,
	`max_attempts` int NOT NULL DEFAULT 5,
	`priority` int NOT NULL DEFAULT 0,
	`checkpoint_version` int NOT NULL DEFAULT 0,
	`checkpoint` json,
	`processed_bytes` bigint unsigned NOT NULL DEFAULT 0,
	`processed_blocks` int NOT NULL DEFAULT 0,
	`processed_chunks` int NOT NULL DEFAULT 0,
	`lease_owner` varchar(191),
	`lease_expires_at` datetime,
	`heartbeat_at` datetime,
	`pause_requested_at` datetime,
	`pause_requested_by` int,
	`pause_reason` varchar(500),
	`cancel_requested_at` datetime,
	`cancel_requested_by` int,
	`cancel_reason` varchar(500),
	`next_attempt_at` datetime,
	`error_code` varchar(80),
	`error_message` text,
	`dead_lettered_at` datetime,
	`created_by` int NOT NULL,
	`started_at` datetime,
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_ingestion_jobs_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_ingestion_jobs_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_ingestion_jobs_source_request_uidx` UNIQUE(`corpus_source_id`,`request_key`),
	CONSTRAINT `research_ingestion_jobs_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_ingestion_jobs_lineage_id_uidx` UNIQUE(`project_id`,`corpus_source_id`,`snapshot_id`,`id`)
);
--> statement-breakpoint
CREATE TABLE `research_parsed_blocks` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`corpus_source_id` int NOT NULL,
	`snapshot_id` int NOT NULL,
	`ingestion_job_id` int NOT NULL,
	`parser_version_id` int NOT NULL,
	`parent_block_id` int,
	`block_kind` enum('heading','paragraph','list','table','image','caption','footnote','page_break') NOT NULL,
	`ordinal` int NOT NULL,
	`page_start` int,
	`page_end` int,
	`section_path` json,
	`bbox` json,
	`relations` json,
	`content` mediumtext NOT NULL,
	`content_hash` varchar(64) NOT NULL,
	`confidence` decimal(6,5),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_parsed_blocks_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_parsed_blocks_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_parsed_blocks_job_ordinal_uidx` UNIQUE(`ingestion_job_id`,`ordinal`),
	CONSTRAINT `research_parsed_blocks_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_parsed_blocks_lineage_id_uidx` UNIQUE(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`)
);
--> statement-breakpoint
CREATE TABLE `research_parser_versions` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`parser_name` varchar(120) NOT NULL,
	`parser_version` varchar(80) NOT NULL,
	`artifact_digest` varchar(191) NOT NULL,
	`config_hash` varchar(64) NOT NULL,
	`supported_formats` json NOT NULL,
	`capabilities` json,
	`status` enum('active','deprecated','disabled') NOT NULL DEFAULT 'active',
	`created_by` int NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_parser_versions_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_parser_versions_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_parser_versions_identity_uidx` UNIQUE(`project_id`,`parser_name`,`parser_version`,`config_hash`),
	CONSTRAINT `research_parser_versions_project_id_uidx` UNIQUE(`project_id`,`id`)
);
--> statement-breakpoint
CREATE TABLE `research_source_chunks` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`corpus_source_id` int NOT NULL,
	`snapshot_id` int NOT NULL,
	`ingestion_job_id` int NOT NULL,
	`parser_version_id` int NOT NULL,
	`parsed_block_id` int,
	`chunk_key` varchar(64) NOT NULL,
	`ordinal` int NOT NULL,
	`strategy` varchar(80) NOT NULL,
	`strategy_version` varchar(80) NOT NULL,
	`start_offset` int,
	`end_offset` int,
	`page_start` int,
	`page_end` int,
	`section_path` json,
	`token_count` int,
	`content` mediumtext NOT NULL,
	`content_hash` varchar(64) NOT NULL,
	`status` enum('active','invalidated') NOT NULL DEFAULT 'active',
	`invalidated_at` datetime,
	`invalidation_reason` varchar(500),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_source_chunks_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_source_chunks_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_source_chunks_job_key_uidx` UNIQUE(`ingestion_job_id`,`chunk_key`),
	CONSTRAINT `research_source_chunks_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_source_chunks_lineage_id_uidx` UNIQUE(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`)
);
--> statement-breakpoint
CREATE TABLE `research_source_objects` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`sha256` varchar(64) NOT NULL,
	`byte_size` bigint unsigned NOT NULL,
	`storage_provider` varchar(32) NOT NULL,
	`storage_bucket` varchar(191) NOT NULL,
	`storage_key` varchar(768) NOT NULL,
	`object_version` varchar(191),
	`etag` varchar(191),
	`original_filename` varchar(500) NOT NULL,
	`media_type` varchar(191) NOT NULL,
	`detected_format` varchar(40) NOT NULL,
	`license` varchar(120),
	`encryption_key_version` varchar(80),
	`metadata` json,
	`created_by` int NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`revoked_at` datetime,
	`deleted_at` datetime,
	CONSTRAINT `research_source_objects_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_source_objects_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_source_objects_project_sha_uidx` UNIQUE(`project_id`,`sha256`),
	CONSTRAINT `research_source_objects_project_id_uidx` UNIQUE(`project_id`,`id`)
);
--> statement-breakpoint
ALTER TABLE `source_snapshots` ADD `object_id` int;--> statement-breakpoint
ALTER TABLE `research_chunk_embeddings` ADD CONSTRAINT `research_chunk_embeddings_chunk_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`chunk_id`) REFERENCES `research_source_chunks`(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_corpora` ADD CONSTRAINT `research_corpora_project_fk` FOREIGN KEY (`project_id`) REFERENCES `research_projects`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_corpus_sources` ADD CONSTRAINT `research_corpus_sources_corpus_fk` FOREIGN KEY (`project_id`,`corpus_id`) REFERENCES `research_corpora`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_corpus_sources` ADD CONSTRAINT `research_corpus_sources_source_fk` FOREIGN KEY (`project_id`,`source_id`) REFERENCES `research_sources`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_corpus_sources` ADD CONSTRAINT `research_corpus_sources_snapshot_fk` FOREIGN KEY (`project_id`,`snapshot_id`) REFERENCES `source_snapshots`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_corpus_sources` ADD CONSTRAINT `research_corpus_sources_object_fk` FOREIGN KEY (`project_id`,`object_id`) REFERENCES `research_source_objects`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_ingestion_jobs` ADD CONSTRAINT `research_ingestion_jobs_corpus_source_fk` FOREIGN KEY (`project_id`,`corpus_id`,`corpus_source_id`) REFERENCES `research_corpus_sources`(`project_id`,`corpus_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_ingestion_jobs` ADD CONSTRAINT `research_ingestion_jobs_snapshot_fk` FOREIGN KEY (`project_id`,`snapshot_id`) REFERENCES `source_snapshots`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_ingestion_jobs` ADD CONSTRAINT `research_ingestion_jobs_parser_fk` FOREIGN KEY (`project_id`,`parser_version_id`) REFERENCES `research_parser_versions`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_parsed_blocks` ADD CONSTRAINT `research_parsed_blocks_job_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`) REFERENCES `research_ingestion_jobs`(`project_id`,`corpus_source_id`,`snapshot_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_parsed_blocks` ADD CONSTRAINT `research_parsed_blocks_parser_fk` FOREIGN KEY (`project_id`,`parser_version_id`) REFERENCES `research_parser_versions`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_parsed_blocks` ADD CONSTRAINT `research_parsed_blocks_parent_fk` FOREIGN KEY (`project_id`,`parent_block_id`) REFERENCES `research_parsed_blocks`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_parser_versions` ADD CONSTRAINT `research_parser_versions_project_fk` FOREIGN KEY (`project_id`) REFERENCES `research_projects`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_source_chunks` ADD CONSTRAINT `research_source_chunks_job_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`) REFERENCES `research_ingestion_jobs`(`project_id`,`corpus_source_id`,`snapshot_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_source_chunks` ADD CONSTRAINT `research_source_chunks_parser_fk` FOREIGN KEY (`project_id`,`parser_version_id`) REFERENCES `research_parser_versions`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_source_chunks` ADD CONSTRAINT `research_source_chunks_block_fk` FOREIGN KEY (`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`parsed_block_id`) REFERENCES `research_parsed_blocks`(`project_id`,`corpus_source_id`,`snapshot_id`,`ingestion_job_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_source_objects` ADD CONSTRAINT `research_source_objects_project_fk` FOREIGN KEY (`project_id`) REFERENCES `research_projects`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `research_chunk_embeddings_status_idx` ON `research_chunk_embeddings` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `research_corpora_project_status_idx` ON `research_corpora` (`project_id`,`status`);--> statement-breakpoint
CREATE INDEX `research_corpus_sources_corpus_status_idx` ON `research_corpus_sources` (`corpus_id`,`status`);--> statement-breakpoint
CREATE INDEX `research_ingestion_jobs_claim_idx` ON `research_ingestion_jobs` (`status`,`next_attempt_at`,`priority`,`created_at`);--> statement-breakpoint
CREATE INDEX `research_ingestion_jobs_lease_idx` ON `research_ingestion_jobs` (`status`,`lease_expires_at`);--> statement-breakpoint
CREATE INDEX `research_parsed_blocks_snapshot_page_idx` ON `research_parsed_blocks` (`snapshot_id`,`page_start`,`ordinal`);--> statement-breakpoint
CREATE INDEX `research_source_chunks_snapshot_order_idx` ON `research_source_chunks` (`snapshot_id`,`ordinal`);--> statement-breakpoint
CREATE INDEX `research_source_chunks_content_hash_idx` ON `research_source_chunks` (`content_hash`);--> statement-breakpoint
CREATE INDEX `research_source_objects_project_created_idx` ON `research_source_objects` (`project_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `source_snapshots` ADD CONSTRAINT `source_snapshots_project_object_fk` FOREIGN KEY (`project_id`,`object_id`) REFERENCES `research_source_objects`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `source_snapshots_object_idx` ON `source_snapshots` (`object_id`);