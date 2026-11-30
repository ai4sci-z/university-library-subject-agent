CREATE TABLE `research_word_artifact_versions` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`revision_id` int NOT NULL,
	`revision_content_hash` varchar(64) NOT NULL,
	`artifact_id` int NOT NULL,
	`export_job_id` int NOT NULL,
	`version_no` int NOT NULL,
	`object_sha256` varchar(64) NOT NULL,
	`byte_size` bigint unsigned NOT NULL,
	`mime_type` varchar(191) NOT NULL,
	`storage_provider` varchar(32) NOT NULL,
	`storage_bucket` varchar(191) NOT NULL,
	`storage_key` varchar(768) NOT NULL,
	`object_version` varchar(191),
	`etag` varchar(191),
	`filename` varchar(255) NOT NULL,
	`generator_version` varchar(80) NOT NULL,
	`preset_version` varchar(80) NOT NULL,
	`schema_version` varchar(80) NOT NULL,
	`equation_policy` varchar(80) NOT NULL,
	`toolchain_version` varchar(191) NOT NULL,
	`package_gate_status` enum('passed','failed') NOT NULL,
	`package_gate_result_hash` varchar(64) NOT NULL,
	`reopen_gate_status` enum('passed','failed') NOT NULL,
	`reopen_gate_result_hash` varchar(64) NOT NULL,
	`render_gate_status` enum('passed','failed') NOT NULL,
	`render_gate_result_hash` varchar(64) NOT NULL,
	`page_count` int,
	`warning_count` int NOT NULL DEFAULT 0,
	`status` enum('ready','invalidated') NOT NULL DEFAULT 'ready',
	`created_by` int NOT NULL,
	`invalidated_at` datetime,
	`invalidation_reason` varchar(500),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `research_word_artifact_versions_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_word_versions_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_word_versions_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_word_versions_artifact_no_uidx` UNIQUE(`artifact_id`,`version_no`),
	CONSTRAINT `research_word_versions_job_uidx` UNIQUE(`export_job_id`),
	CONSTRAINT `research_word_versions_object_chk` CHECK(
    `research_word_artifact_versions`.`mime_type` = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    and `research_word_artifact_versions`.`byte_size` > 0 and `research_word_artifact_versions`.`byte_size` <= 536870912
    and `research_word_artifact_versions`.`object_sha256` regexp '^[0-9a-f]{64}$'
  ),
	CONSTRAINT `research_word_versions_gate_chk` CHECK(
    `research_word_artifact_versions`.`status` <> 'ready' or (
      `research_word_artifact_versions`.`package_gate_status` = 'passed' and `research_word_artifact_versions`.`reopen_gate_status` = 'passed' and `research_word_artifact_versions`.`render_gate_status` = 'passed'
    )
  ),
	CONSTRAINT `research_word_versions_metrics_chk` CHECK(
    (`research_word_artifact_versions`.`page_count` is null or `research_word_artifact_versions`.`page_count` > 0) and `research_word_artifact_versions`.`warning_count` >= 0
  )
);
--> statement-breakpoint
CREATE TABLE `research_word_artifacts` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`title` varchar(255) NOT NULL,
	`status` enum('active','archived') NOT NULL DEFAULT 'active',
	`version` int NOT NULL DEFAULT 1,
	`created_by` int NOT NULL,
	`archived_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_word_artifacts_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_word_artifacts_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_word_artifacts_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_word_artifacts_manuscript_uidx` UNIQUE(`project_id`,`manuscript_id`)
);
--> statement-breakpoint
CREATE TABLE `research_word_jobs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`public_id` varchar(36) NOT NULL,
	`project_id` int NOT NULL,
	`manuscript_id` int NOT NULL,
	`revision_id` int NOT NULL,
	`revision_content_hash` varchar(64) NOT NULL,
	`artifact_id` int NOT NULL,
	`direction` enum('export','import') NOT NULL,
	`source_kind` enum('manuscript_revision','uploaded_docx') NOT NULL,
	`request_key` varchar(64) NOT NULL,
	`input_hash` varchar(64) NOT NULL,
	`status` enum('queued','running','packaging','reopening','rendering','completed','failed','cancelled') NOT NULL DEFAULT 'queued',
	`phase` enum('prepare','package','reopen','render','persist','proposal') NOT NULL DEFAULT 'prepare',
	`version` int NOT NULL DEFAULT 1,
	`attempt` int NOT NULL DEFAULT 0,
	`max_attempts` int NOT NULL DEFAULT 2,
	`lease_owner` varchar(191),
	`lease_expires_at` datetime,
	`heartbeat_at` datetime,
	`next_attempt_at` datetime,
	`generator_version` varchar(80) NOT NULL,
	`preset_version` varchar(80) NOT NULL,
	`schema_version` varchar(80) NOT NULL,
	`equation_policy` varchar(80) NOT NULL,
	`toolchain_version` varchar(191) NOT NULL,
	`input_storage_provider` varchar(32),
	`input_storage_bucket` varchar(191),
	`input_storage_key` varchar(768),
	`input_object_sha256` varchar(64),
	`input_byte_size` bigint unsigned,
	`input_mime_type` varchar(191),
	`input_filename` varchar(255),
	`output_proposal_id` int,
	`package_gate_status` enum('passed','failed'),
	`package_gate_result_hash` varchar(64),
	`reopen_gate_status` enum('passed','failed'),
	`reopen_gate_result_hash` varchar(64),
	`render_gate_status` enum('passed','failed'),
	`render_gate_result_hash` varchar(64),
	`error_code` varchar(80),
	`error_message` varchar(500),
	`created_by` int NOT NULL,
	`started_at` datetime,
	`completed_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `research_word_jobs_id` PRIMARY KEY(`id`),
	CONSTRAINT `research_word_jobs_public_id_uidx` UNIQUE(`public_id`),
	CONSTRAINT `research_word_jobs_project_id_uidx` UNIQUE(`project_id`,`id`),
	CONSTRAINT `research_word_jobs_artifact_id_uidx` UNIQUE(`project_id`,`manuscript_id`,`artifact_id`,`id`),
	CONSTRAINT `research_word_jobs_request_uidx` UNIQUE(`project_id`,`manuscript_id`,`created_by`,`request_key`),
	CONSTRAINT `research_word_jobs_attempt_chk` CHECK(
    `research_word_jobs`.`attempt` >= 0 and `research_word_jobs`.`max_attempts` between 1 and 5 and `research_word_jobs`.`attempt` <= `research_word_jobs`.`max_attempts`
  ),
	CONSTRAINT `research_word_jobs_direction_chk` CHECK(
    ((`research_word_jobs`.`direction` = 'export' and `research_word_jobs`.`source_kind` = 'manuscript_revision'
      and `research_word_jobs`.`input_storage_provider` is null and `research_word_jobs`.`input_storage_bucket` is null
      and `research_word_jobs`.`input_storage_key` is null and `research_word_jobs`.`input_object_sha256` is null
      and `research_word_jobs`.`input_byte_size` is null and `research_word_jobs`.`input_mime_type` is null and `research_word_jobs`.`input_filename` is null)
    or (`research_word_jobs`.`direction` = 'import' and `research_word_jobs`.`source_kind` = 'uploaded_docx'
      and `research_word_jobs`.`input_storage_provider` is not null and `research_word_jobs`.`input_storage_bucket` is not null
      and `research_word_jobs`.`input_storage_key` is not null and `research_word_jobs`.`input_object_sha256` is not null
      and `research_word_jobs`.`input_byte_size` is not null and `research_word_jobs`.`input_mime_type` = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      and `research_word_jobs`.`input_filename` is not null))
  ),
	CONSTRAINT `research_word_jobs_proposal_direction_chk` CHECK(
    (`research_word_jobs`.`output_proposal_id` is null or `research_word_jobs`.`direction` = 'import')
  ),
	CONSTRAINT `research_word_jobs_completed_gate_chk` CHECK(
    (`research_word_jobs`.`status` <> 'completed' or (
      `research_word_jobs`.`package_gate_status` = 'passed' and `research_word_jobs`.`package_gate_result_hash` is not null
      and `research_word_jobs`.`reopen_gate_status` = 'passed' and `research_word_jobs`.`reopen_gate_result_hash` is not null
      and `research_word_jobs`.`render_gate_status` = 'passed' and `research_word_jobs`.`render_gate_result_hash` is not null
    ))
  )
);
--> statement-breakpoint
ALTER TABLE `manuscript_revisions` ADD CONSTRAINT `manuscript_revisions_lineage_hash_uidx` UNIQUE(`project_id`,`manuscript_id`,`id`,`content_hash`);--> statement-breakpoint
ALTER TABLE `research_word_artifact_versions` ADD CONSTRAINT `research_word_versions_revision_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`revision_id`,`revision_content_hash`) REFERENCES `manuscript_revisions`(`project_id`,`manuscript_id`,`id`,`content_hash`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_word_artifact_versions` ADD CONSTRAINT `research_word_versions_artifact_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`artifact_id`) REFERENCES `research_word_artifacts`(`project_id`,`manuscript_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_word_artifact_versions` ADD CONSTRAINT `research_word_versions_job_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`artifact_id`,`export_job_id`) REFERENCES `research_word_jobs`(`project_id`,`manuscript_id`,`artifact_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_word_artifacts` ADD CONSTRAINT `research_word_artifacts_manuscript_fk` FOREIGN KEY (`project_id`,`manuscript_id`) REFERENCES `research_manuscripts`(`project_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_word_jobs` ADD CONSTRAINT `research_word_jobs_revision_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`revision_id`,`revision_content_hash`) REFERENCES `manuscript_revisions`(`project_id`,`manuscript_id`,`id`,`content_hash`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_word_jobs` ADD CONSTRAINT `research_word_jobs_artifact_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`artifact_id`) REFERENCES `research_word_artifacts`(`project_id`,`manuscript_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `research_word_jobs` ADD CONSTRAINT `research_word_jobs_output_proposal_fk` FOREIGN KEY (`project_id`,`manuscript_id`,`output_proposal_id`) REFERENCES `manuscript_proposals`(`project_id`,`manuscript_id`,`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `research_word_versions_revision_idx` ON `research_word_artifact_versions` (`project_id`,`manuscript_id`,`revision_id`);--> statement-breakpoint
CREATE INDEX `research_word_jobs_claim_idx` ON `research_word_jobs` (`status`,`next_attempt_at`,`created_at`);--> statement-breakpoint
CREATE INDEX `research_word_jobs_revision_idx` ON `research_word_jobs` (`project_id`,`manuscript_id`,`revision_id`);--> statement-breakpoint
ALTER TABLE `manuscript_proposals` DROP CHECK `manuscript_proposals_kind_ck`;--> statement-breakpoint
ALTER TABLE `manuscript_proposals` ADD CONSTRAINT `manuscript_proposals_kind_ck` CHECK (
    `manuscript_proposals`.`proposal_kind` in ('manual', 'agent', 'restore', 'word_import')
  );
