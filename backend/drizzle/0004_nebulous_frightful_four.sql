CREATE TABLE `llm_call_logs` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int,
	`session_id` varchar(120) NOT NULL,
	`feature` varchar(40) NOT NULL,
	`mode` varchar(20) NOT NULL,
	`subject` varchar(60),
	`question` varchar(500) NOT NULL,
	`status` varchar(20) NOT NULL,
	`fail_reason` varchar(200),
	`latency_ms` int NOT NULL,
	`first_token_ms` int,
	`answer_chars` int NOT NULL DEFAULT 0,
	`knowledge_hits` int NOT NULL DEFAULT 0,
	`web_hits` int NOT NULL DEFAULT 0,
	`tools_used` varchar(200),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `llm_call_logs_id` PRIMARY KEY(`id`)
);
