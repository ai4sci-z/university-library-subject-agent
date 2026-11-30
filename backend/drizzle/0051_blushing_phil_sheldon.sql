CREATE TABLE `user_resource_annotations` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int NOT NULL,
	`resource_id` int NOT NULL,
	`content` text NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `user_resource_annotations_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `user_resource_annotations_user_time_idx` ON `user_resource_annotations` (`user_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `user_resource_annotations_resource_idx` ON `user_resource_annotations` (`resource_id`);