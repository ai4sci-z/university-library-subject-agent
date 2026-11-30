CREATE TABLE `research_index_jobs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`corpus_id` int NOT NULL,
	`ingestion_job_id` int NOT NULL,
	`created_by` int NOT NULL,
	`request_key` varchar(64) NOT NULL,
	`config_hash` varchar(64) NOT NULL,
	`active_key` varchar(100),
	`status` enum('queued','running','completed','failed','cancelled') NOT NULL DEFAULT 'queued',
	`version` int NOT NULL DEFAULT 1,
	`attempt` int NOT NULL DEFAULT 0,
	`cursor_chunk_id` int NOT NULL DEFAULT 0,
	`total_chunks` int NOT NULL DEFAULT 0,
	`processed_chunks` int NOT NULL DEFAULT 0,
	`embedded_chunks` int NOT NULL DEFAULT 0,
	`reused_chunks` int NOT NULL DEFAULT 0,
	`failed_chunks` int NOT NULL DEFAULT 0,
	`lease_owner` varchar(80),
	`lease_expires_at` datetime,
	`error_code` varchar(80),
	`started_at` datetime,
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_index_jobs_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_index_jobs_public_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_index_jobs_request_uidx` UNIQUE(`ingestion_job_id`,`created_by`,`request_key`),
	CONSTRAINT `research_index_jobs_active_uidx` UNIQUE(`active_key`)
);
--> statement-breakpoint
ALTER TABLE `research_index_jobs` ADD CONSTRAINT `research_index_jobs_ingestion_fk` FOREIGN KEY (`project_id`,`ingestion_job_id`) REFERENCES `research_ingestion_jobs`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_index_jobs` ADD CONSTRAINT `research_index_jobs_corpus_fk` FOREIGN KEY (`project_id`,`corpus_id`) REFERENCES `research_corpora`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `research_index_jobs_claim_idx` ON `research_index_jobs` (`status`,`lease_expires_at`,`id`);--> statement-breakpoint
CREATE INDEX `research_index_jobs_corpus_idx` ON `research_index_jobs` (`project_id`,`corpus_id`,`id`);