ALTER TABLE `chat_messages`
  ADD COLUMN `request_id` varchar(64) NULL AFTER `session_id`,
  ADD COLUMN `delivery_status` varchar(20) NOT NULL DEFAULT 'completed' AFTER `citations`,
  ADD COLUMN `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP AFTER `created_at`;
--> statement-breakpoint
CREATE UNIQUE INDEX `chat_messages_user_request_role_uidx`
  ON `chat_messages` (`user_id`, `request_id`, `role`);
--> statement-breakpoint
CREATE INDEX `chat_messages_user_session_time_idx`
  ON `chat_messages` (`user_id`, `session_id`, `created_at`);
