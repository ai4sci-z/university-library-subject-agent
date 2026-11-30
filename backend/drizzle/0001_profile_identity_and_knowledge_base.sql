CREATE TABLE `knowledge_chunks` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`document_id` int NOT NULL,
	`chunk_index` int NOT NULL,
	`content` text NOT NULL,
	`embedding` json,
	`embedding_model` varchar(120),
	`token_count` int,
	`metadata` json,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `knowledge_chunks_id` PRIMARY KEY(`id`),
	CONSTRAINT `knowledge_chunks_document_chunk_uidx` UNIQUE(`document_id`,`chunk_index`)
);
--> statement-breakpoint
CREATE TABLE `knowledge_documents` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`title` varchar(255) NOT NULL,
	`subject` varchar(40),
	`source_type` enum('manual','library','database','crawler','api') NOT NULL DEFAULT 'manual',
	`source_url` varchar(500),
	`license` varchar(120),
	`ingest_status` enum('pending','processing','ready','failed') NOT NULL DEFAULT 'pending',
	`checksum` varchar(64),
	`error_message` varchar(500),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `knowledge_documents_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `user_profiles` ADD `identity` enum('student','teacher','researcher','other');--> statement-breakpoint
ALTER TABLE `user_profiles` ADD `phone` varchar(40);--> statement-breakpoint
CREATE INDEX `knowledge_chunks_document_idx` ON `knowledge_chunks` (`document_id`);--> statement-breakpoint
CREATE INDEX `knowledge_documents_subject_idx` ON `knowledge_documents` (`subject`);--> statement-breakpoint
CREATE INDEX `knowledge_documents_status_idx` ON `knowledge_documents` (`ingest_status`);