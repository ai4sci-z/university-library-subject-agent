-- 图谱一期：版本化构建 + 关系证据。
-- 版本化：构建写入新 graph_version，验证通过后原子切换 active——构建失败绝不影响线上在用版本。
-- 证据：每条边记录来源与置信度，"AI 知识图谱"必须可追溯，不许把推断包装成事实。
ALTER TABLE `graph_nodes`
  ADD COLUMN `normalized_label` varchar(255) NOT NULL DEFAULT '',
  ADD COLUMN `summary` varchar(500) NULL,
  ADD COLUMN `weighted_degree` int NOT NULL DEFAULT 0,
  ADD COLUMN `year` int NULL,
  ADD COLUMN `graph_version` int NOT NULL DEFAULT 1,
  ADD COLUMN `source_type` varchar(30) NOT NULL DEFAULT 'db_row',
  ADD COLUMN `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP;
--> statement-breakpoint
ALTER TABLE `graph_edges`
  ADD COLUMN `directed` tinyint NOT NULL DEFAULT 0,
  ADD COLUMN `confidence` decimal(3,2) NOT NULL DEFAULT '1.00',
  ADD COLUMN `evidence_type` varchar(30) NOT NULL DEFAULT 'db_field',
  ADD COLUMN `evidence_id` varchar(191) NULL,
  ADD COLUMN `evidence_text` varchar(500) NULL,
  ADD COLUMN `graph_version` int NOT NULL DEFAULT 1,
  ADD COLUMN `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP;
--> statement-breakpoint
-- 唯一键并入版本号：新旧版本共存期间同一实体各占一行
ALTER TABLE `graph_nodes` DROP INDEX `graph_nodes_type_entity_uidx`;
--> statement-breakpoint
ALTER TABLE `graph_nodes` ADD UNIQUE INDEX `graph_nodes_ver_type_entity_uidx` (`graph_version`, `node_type`, `entity_id`);
--> statement-breakpoint
ALTER TABLE `graph_edges` DROP INDEX `graph_edges_pair_uidx`;
--> statement-breakpoint
ALTER TABLE `graph_edges` ADD UNIQUE INDEX `graph_edges_ver_pair_uidx` (`graph_version`, `src_id`, `dst_id`, `edge_type`);
--> statement-breakpoint
ALTER TABLE `graph_edges` ADD INDEX `graph_edges_ver_src_idx` (`graph_version`, `src_id`);
--> statement-breakpoint
CREATE TABLE `graph_builds` (
  `id` int AUTO_INCREMENT NOT NULL,
  `version` int NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'building',
  `node_count` int NOT NULL DEFAULT 0,
  `edge_count` int NOT NULL DEFAULT 0,
  `stats` json,
  `error` text,
  `triggered_by` int,
  `started_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `finished_at` timestamp NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `graph_builds_version_uidx` (`version`)
);
