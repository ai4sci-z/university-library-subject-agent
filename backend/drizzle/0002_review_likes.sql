CREATE TABLE `review_likes` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`review_id` int NOT NULL,
	`user_id` int NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `review_likes_id` PRIMARY KEY(`id`),
	CONSTRAINT `review_likes_review_user_uidx` UNIQUE(`review_id`,`user_id`)
);
--> statement-breakpoint
CREATE INDEX `review_likes_review_idx` ON `review_likes` (`review_id`);