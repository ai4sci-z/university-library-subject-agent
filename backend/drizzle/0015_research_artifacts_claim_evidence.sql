-- 0015 论文 Artifact、不可变 revision、章节快照与主张—证据追溯。
-- 文稿版本与来源快照一样只追加不覆盖；可变的只是 manuscript.current_revision_id 指针。

ALTER TABLE `research_sources`
  ADD UNIQUE INDEX `research_sources_project_id_uidx` (`project_id`, `id`);
--> statement-breakpoint
ALTER TABLE `source_snapshots` ADD COLUMN `project_id` int NULL AFTER `id`;
--> statement-breakpoint
UPDATE `source_snapshots` AS ss
INNER JOIN `research_sources` AS rs ON rs.`id` = ss.`source_id`
SET ss.`project_id` = rs.`project_id`
WHERE ss.`project_id` IS NULL;
--> statement-breakpoint
ALTER TABLE `source_snapshots`
  MODIFY COLUMN `project_id` int NOT NULL,
  ADD UNIQUE INDEX `source_snapshots_project_id_uidx` (`project_id`, `id`),
  ADD CONSTRAINT `source_snapshots_project_source_fk`
    FOREIGN KEY (`project_id`, `source_id`) REFERENCES `research_sources` (`project_id`, `id`) ON DELETE RESTRICT;
--> statement-breakpoint

CREATE TABLE `research_manuscripts` (
  `id` int AUTO_INCREMENT NOT NULL,
  `project_id` int NOT NULL,
  `title` varchar(255) NOT NULL,
  `status` varchar(20) NOT NULL DEFAULT 'active',
  `current_revision_id` int NULL,
  `version` int NOT NULL DEFAULT 1,
  `created_by` int NOT NULL,
  `archived_at` datetime NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `research_manuscripts_project_id_uidx` (`project_id`, `id`),
  INDEX `research_manuscripts_project_status_idx` (`project_id`, `status`),
  INDEX `research_manuscripts_project_updated_idx` (`project_id`, `updated_at`),
  CONSTRAINT `research_manuscripts_version_ck` CHECK (`version` >= 1),
  CONSTRAINT `research_manuscripts_project_fk`
    FOREIGN KEY (`project_id`) REFERENCES `research_projects` (`id`) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE `manuscript_revisions` (
  `id` int AUTO_INCREMENT NOT NULL,
  `project_id` int NOT NULL,
  `manuscript_id` int NOT NULL,
  `parent_revision_id` int NULL,
  `revision_no` int NOT NULL,
  `content_hash` varchar(64) NOT NULL,
  `idempotency_key` varchar(64) NOT NULL,
  `change_summary` varchar(500) NULL,
  `created_by` int NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `manuscript_revisions_lineage_id_uidx` (`project_id`, `manuscript_id`, `id`),
  UNIQUE INDEX `manuscript_revisions_manuscript_no_uidx` (`manuscript_id`, `revision_no`),
  UNIQUE INDEX `manuscript_revisions_manuscript_hash_uidx` (`manuscript_id`, `content_hash`),
  UNIQUE INDEX `manuscript_revisions_manuscript_idempotency_uidx` (`manuscript_id`, `idempotency_key`),
  INDEX `manuscript_revisions_parent_idx` (`parent_revision_id`),
  CONSTRAINT `manuscript_revisions_no_ck` CHECK (`revision_no` >= 1),
  CONSTRAINT `manuscript_revisions_project_manuscript_fk`
    FOREIGN KEY (`project_id`, `manuscript_id`) REFERENCES `research_manuscripts` (`project_id`, `id`) ON DELETE RESTRICT,
  CONSTRAINT `manuscript_revisions_parent_fk`
    FOREIGN KEY (`project_id`, `manuscript_id`, `parent_revision_id`)
    REFERENCES `manuscript_revisions` (`project_id`, `manuscript_id`, `id`) ON DELETE RESTRICT
);
--> statement-breakpoint
ALTER TABLE `research_manuscripts`
  ADD CONSTRAINT `research_manuscripts_current_revision_fk`
  FOREIGN KEY (`project_id`, `id`, `current_revision_id`)
  REFERENCES `manuscript_revisions` (`project_id`, `manuscript_id`, `id`) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE TABLE `manuscript_sections` (
  `id` int AUTO_INCREMENT NOT NULL,
  `project_id` int NOT NULL,
  `manuscript_id` int NOT NULL,
  `revision_id` int NOT NULL,
  `section_key` varchar(64) NOT NULL,
  `heading` varchar(255) NOT NULL,
  `level` int NOT NULL DEFAULT 1,
  `sort_order` int NOT NULL DEFAULT 0,
  `content` mediumtext NOT NULL,
  `content_hash` varchar(64) NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `manuscript_sections_lineage_id_uidx` (`project_id`, `manuscript_id`, `revision_id`, `id`),
  UNIQUE INDEX `manuscript_sections_revision_key_uidx` (`revision_id`, `section_key`),
  INDEX `manuscript_sections_manuscript_revision_idx` (`manuscript_id`, `revision_id`),
  CONSTRAINT `manuscript_sections_level_ck` CHECK (`level` BETWEEN 1 AND 6),
  CONSTRAINT `manuscript_sections_revision_fk`
    FOREIGN KEY (`project_id`, `manuscript_id`, `revision_id`)
    REFERENCES `manuscript_revisions` (`project_id`, `manuscript_id`, `id`) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE `research_claims` (
  `id` int AUTO_INCREMENT NOT NULL,
  `project_id` int NOT NULL,
  `manuscript_id` int NOT NULL,
  `revision_id` int NOT NULL,
  `section_id` int NOT NULL,
  `claim_text` text NOT NULL,
  `claim_hash` varchar(64) NOT NULL,
  `status` varchar(20) NOT NULL DEFAULT 'unsupported',
  `created_by` int NOT NULL,
  `archived_at` datetime NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `research_claims_project_id_uidx` (`project_id`, `id`),
  UNIQUE INDEX `research_claims_revision_hash_uidx` (`revision_id`, `claim_hash`),
  INDEX `research_claims_manuscript_status_idx` (`manuscript_id`, `status`),
  INDEX `research_claims_section_idx` (`section_id`),
  CONSTRAINT `research_claims_status_ck` CHECK (`status` IN ('unsupported', 'supported', 'contested')),
  CONSTRAINT `research_claims_section_lineage_fk`
    FOREIGN KEY (`project_id`, `manuscript_id`, `revision_id`, `section_id`)
    REFERENCES `manuscript_sections` (`project_id`, `manuscript_id`, `revision_id`, `id`) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE `claim_evidence` (
  `id` int AUTO_INCREMENT NOT NULL,
  `project_id` int NOT NULL,
  `claim_id` int NOT NULL,
  `source_snapshot_id` int NOT NULL,
  `evidence_key` varchar(64) NOT NULL,
  `evidence_kind` varchar(24) NOT NULL,
  `support_type` varchar(20) NOT NULL,
  `locator` varchar(500) NOT NULL,
  `excerpt` text NULL,
  `created_by` int NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `claim_evidence_claim_key_uidx` (`claim_id`, `evidence_key`),
  INDEX `claim_evidence_snapshot_idx` (`source_snapshot_id`),
  CONSTRAINT `claim_evidence_kind_ck` CHECK (`evidence_kind` IN ('fulltext', 'abstract', 'metadata', 'search_snippet', 'inference')),
  CONSTRAINT `claim_evidence_support_ck` CHECK (`support_type` IN ('supports', 'contradicts', 'context')),
  CONSTRAINT `claim_evidence_project_claim_fk`
    FOREIGN KEY (`project_id`, `claim_id`) REFERENCES `research_claims` (`project_id`, `id`) ON DELETE RESTRICT,
  CONSTRAINT `claim_evidence_project_snapshot_fk`
    FOREIGN KEY (`project_id`, `source_snapshot_id`) REFERENCES `source_snapshots` (`project_id`, `id`) ON DELETE RESTRICT
);
