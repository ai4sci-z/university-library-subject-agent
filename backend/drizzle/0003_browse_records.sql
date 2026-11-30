CREATE TABLE `browse_records` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int NOT NULL,
	`module` varchar(20) NOT NULL,
	`item_id` varchar(60) NOT NULL,
	`title` varchar(200) NOT NULL,
	`subject` varchar(40),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `browse_records_id` PRIMARY KEY(`id`),
	CONSTRAINT `browse_records_user_item_uidx` UNIQUE(`user_id`,`module`,`item_id`)
);
--> statement-breakpoint
CREATE INDEX `browse_records_user_time_idx` ON `browse_records` (`user_id`,`created_at`);