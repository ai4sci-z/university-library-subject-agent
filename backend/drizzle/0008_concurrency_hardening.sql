-- 并发正确性加固：
-- ① LLM 每日配额原子计数表（替代"先数后放行"的可穿透检查）
CREATE TABLE `llm_daily_quota` (
  `user_id` int NOT NULL,
  `day` varchar(10) NOT NULL,
  `used` int NOT NULL DEFAULT 0,
  PRIMARY KEY (`user_id`, `day`)
);
--> statement-breakpoint
-- ② 专家档案一人一档：防止两名管理员同时审批产生重复档案（NULL 不受唯一约束限制）
ALTER TABLE `experts` ADD CONSTRAINT `experts_user_uidx` UNIQUE (`user_id`);
