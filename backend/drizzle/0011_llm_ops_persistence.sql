-- 0011 LLM 运维：token/成本快照 + 熔断持久历史
-- 隐私边界：不新增 prompt/响应/密钥字段，并清理旧台账中曾记录的提问正文。

ALTER TABLE `llm_call_logs`
  ADD COLUMN `provider_request_id` varchar(120) NULL,
  ADD COLUMN `finish_reason` varchar(40) NULL,
  ADD COLUMN `error_category` varchar(40) NULL,
  ADD COLUMN `input_tokens` int NULL,
  ADD COLUMN `output_tokens` int NULL,
  ADD COLUMN `reasoning_tokens` int NULL,
  ADD COLUMN `cache_read_tokens` int NULL,
  ADD COLUMN `cache_write_tokens` int NULL,
  ADD COLUMN `usage_source` varchar(20) NULL,
  ADD COLUMN `estimated_cost_micros` int NULL,
  ADD COLUMN `pricing_snapshot` json NULL,
  ADD INDEX `llm_call_logs_created_model_idx` (`created_at`, `model_name`),
  ADD INDEX `llm_call_logs_status_created_idx` (`status`, `created_at`);
--> statement-breakpoint
-- 旧版本曾把用户问题正文写进运维台账。聊天记录仍按业务规则保存；运维表只保留聚合元数据。
UPDATE `llm_call_logs` SET `question` = '[redacted]' WHERE `question` <> '[redacted]';
--> statement-breakpoint
CREATE TABLE `llm_circuit_events` (
  `id` int AUTO_INCREMENT NOT NULL,
  `model_name` varchar(120) NOT NULL,
  `event_type` varchar(24) NOT NULL,
  `consecutive_failures` int NOT NULL DEFAULT 0,
  `reason_category` varchar(40) NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `llm_circuit_events_model_time_idx` (`model_name`, `created_at`),
  INDEX `llm_circuit_events_type_time_idx` (`event_type`, `created_at`)
);
