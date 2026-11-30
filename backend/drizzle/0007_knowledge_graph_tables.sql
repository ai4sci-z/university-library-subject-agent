-- 知识图谱物化表：graph_nodes / graph_edges（边双向存储）
CREATE TABLE `graph_nodes` (
  `id` int AUTO_INCREMENT NOT NULL,
  `node_type` varchar(20) NOT NULL,
  `entity_id` varchar(191) NOT NULL,
  `label` varchar(255) NOT NULL,
  `subject` varchar(40),
  `degree` int NOT NULL DEFAULT 0,
  `weight` int NOT NULL DEFAULT 0,
  `meta` json,
  CONSTRAINT `graph_nodes_id` PRIMARY KEY(`id`),
  CONSTRAINT `graph_nodes_type_entity_uidx` UNIQUE(`node_type`,`entity_id`)
);
--> statement-breakpoint
CREATE INDEX `graph_nodes_degree_idx` ON `graph_nodes` (`degree`);
--> statement-breakpoint
CREATE TABLE `graph_edges` (
  `id` int AUTO_INCREMENT NOT NULL,
  `src_id` int NOT NULL,
  `dst_id` int NOT NULL,
  `edge_type` varchar(24) NOT NULL,
  `weight` int NOT NULL DEFAULT 1,
  CONSTRAINT `graph_edges_id` PRIMARY KEY(`id`),
  CONSTRAINT `graph_edges_pair_uidx` UNIQUE(`src_id`,`dst_id`,`edge_type`)
);
--> statement-breakpoint
CREATE INDEX `graph_edges_src_idx` ON `graph_edges` (`src_id`);
