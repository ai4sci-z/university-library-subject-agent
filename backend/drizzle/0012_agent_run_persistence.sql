-- 0012 可恢复 Agent Loop：运行快照、步骤检查点与客户端事件游标。
-- 隐私边界：不保存模型思维链；args/result 只能写结构化、裁剪和脱敏后的摘要。

CREATE TABLE `agent_runs` (
  `id` int AUTO_INCREMENT NOT NULL,
  `public_id` varchar(36) NOT NULL,
  `user_id` int NOT NULL,
  `session_id` varchar(120) NOT NULL,
  `request_key` varchar(64) NOT NULL,
  `goal` text NOT NULL,
  `subject` varchar(60) NULL,
  `status` enum('pending','running','waiting','completed','failed','cancelled') NOT NULL DEFAULT 'pending',
  `phase` varchar(32) NOT NULL DEFAULT 'planning',
  `state` json NOT NULL,
  `answer` text NULL,
  `current_step` int NOT NULL DEFAULT 0,
  `max_steps` int NOT NULL DEFAULT 6,
  `tool_call_count` int NOT NULL DEFAULT 0,
  `max_tool_calls` int NOT NULL DEFAULT 4,
  `termination_reason` varchar(48) NULL,
  `error_category` varchar(48) NULL,
  `lease_owner` varchar(64) NULL,
  `lease_expires_at` datetime NULL,
  `version` int NOT NULL DEFAULT 0,
  `started_at` datetime NULL,
  `completed_at` datetime NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `agent_runs_public_id_uidx` (`public_id`),
  UNIQUE INDEX `agent_runs_user_request_uidx` (`user_id`, `request_key`),
  INDEX `agent_runs_user_session_time_idx` (`user_id`, `session_id`, `created_at`),
  INDEX `agent_runs_status_lease_idx` (`status`, `lease_expires_at`)
);
--> statement-breakpoint
CREATE TABLE `agent_run_steps` (
  `id` int AUTO_INCREMENT NOT NULL,
  `run_id` int NOT NULL,
  `ordinal` int NOT NULL,
  `attempt` int NOT NULL DEFAULT 1,
  `kind` varchar(24) NOT NULL,
  `status` enum('running','completed','failed','cancelled') NOT NULL,
  `action_name` varchar(80) NULL,
  `action_hash` varchar(64) NULL,
  `args` json NULL,
  `result` json NULL,
  `new_info_hash` varchar(64) NULL,
  `latency_ms` int NULL,
  `error_category` varchar(48) NULL,
  `started_at` datetime NOT NULL,
  `completed_at` datetime NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `agent_run_steps_run_ordinal_attempt_uidx` (`run_id`, `ordinal`, `attempt`),
  INDEX `agent_run_steps_run_id_idx` (`run_id`, `id`),
  INDEX `agent_run_steps_action_hash_idx` (`run_id`, `action_hash`)
);
--> statement-breakpoint
CREATE TABLE `agent_run_events` (
  `id` int AUTO_INCREMENT NOT NULL,
  `run_id` int NOT NULL,
  `event_type` enum('status','delta','replace','done','error') NOT NULL,
  `payload` json NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `agent_run_events_run_cursor_idx` (`run_id`, `id`)
);
