CREATE TABLE `chat_messages` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int,
	`session_id` varchar(120) NOT NULL,
	`role` varchar(40) NOT NULL,
	`content` text NOT NULL,
	`citations` json,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `chat_messages_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `events` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`title` varchar(255) NOT NULL,
	`event_type` enum('conference','competition','salon','forum','seminar','workshop') NOT NULL,
	`subject` varchar(40) NOT NULL,
	`location` varchar(160) NOT NULL,
	`starts_at` datetime NOT NULL,
	`ends_at` datetime,
	`organizer` varchar(160),
	`cover_image` varchar(500),
	`registration_url` varchar(500),
	`is_upcoming` boolean NOT NULL DEFAULT true,
	`capacity` int NOT NULL DEFAULT 0,
	`status` enum('draft','pending','published','rejected','archived') NOT NULL DEFAULT 'published',
	`description` text,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `events_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `expert_applications` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int NOT NULL,
	`name` varchar(80) NOT NULL,
	`title` varchar(120) NOT NULL,
	`institution` varchar(160) NOT NULL,
	`subject` varchar(40) NOT NULL,
	`bio` text,
	`research_areas` json,
	`email` varchar(160) NOT NULL,
	`phone` varchar(40),
	`publications` json,
	`degrees` json,
	`admin_notes` text,
	`status` enum('pending','reviewing','approved','rejected') NOT NULL DEFAULT 'pending',
	`reviewed_by` int,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `expert_applications_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `experts` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int,
	`name` varchar(80) NOT NULL,
	`title` varchar(120) NOT NULL,
	`institution` varchar(160) NOT NULL,
	`subject` varchar(40) NOT NULL,
	`bio` text,
	`research_areas` json,
	`avatar_url` varchar(500),
	`email` varchar(160),
	`phone` varchar(40),
	`office` varchar(160),
	`publications` json,
	`projects` json,
	`influence_score` int NOT NULL DEFAULT 0,
	`verified` boolean NOT NULL DEFAULT false,
	`is_active` boolean NOT NULL DEFAULT true,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `experts_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `faqs` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`category` varchar(80) NOT NULL,
	`subject` varchar(40),
	`question` varchar(255) NOT NULL,
	`answer` text NOT NULL,
	`view_count` int NOT NULL DEFAULT 0,
	`sort_order` int NOT NULL DEFAULT 0,
	`published` boolean NOT NULL DEFAULT true,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `faqs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `feedbacks` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int,
	`feedback_type` enum('suggestion','bug','complaint','praise') NOT NULL DEFAULT 'suggestion',
	`title` varchar(160),
	`content` text NOT NULL,
	`admin_reply` text,
	`status` enum('pending','processing','resolved','closed') NOT NULL DEFAULT 'pending',
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `feedbacks_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `friend_links` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`name` varchar(160) NOT NULL,
	`url` varchar(500) NOT NULL,
	`description` text,
	`sort_order` int NOT NULL DEFAULT 0,
	`visible` boolean NOT NULL DEFAULT true,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `friend_links_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `frontier_news` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`title` varchar(255) NOT NULL,
	`frontier_category` enum('conference','report','news','standard','trend') NOT NULL,
	`subject` varchar(40) NOT NULL,
	`source_name` varchar(160),
	`source_url` varchar(500),
	`cover_image` varchar(500),
	`summary` text NOT NULL,
	`hot` boolean NOT NULL DEFAULT false,
	`published_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `frontier_news_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `journal_reviews` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`database_id` int,
	`journal_name` varchar(255) NOT NULL,
	`user_id` int NOT NULL,
	`user_name` varchar(80) NOT NULL,
	`review_cycle` varchar(80),
	`acceptance_experience` text,
	`pitfalls` text,
	`rating` int NOT NULL DEFAULT 5,
	`status` enum('pending','approved','rejected') NOT NULL DEFAULT 'pending',
	`admin_notes` text,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `journal_reviews_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `local_users` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int NOT NULL,
	`username` varchar(80) NOT NULL,
	`display_name` varchar(80) NOT NULL,
	`email` varchar(160) NOT NULL,
	`role` enum('user','admin','expert') NOT NULL DEFAULT 'user',
	`password_hash` varchar(255) NOT NULL,
	`last_login_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `local_users_id` PRIMARY KEY(`id`),
	CONSTRAINT `local_users_username_unique` UNIQUE(`username`),
	CONSTRAINT `local_users_email_unique` UNIQUE(`email`)
);
--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int,
	`title` varchar(160) NOT NULL,
	`content` text NOT NULL,
	`notification_type` varchar(80) NOT NULL DEFAULT 'system',
	`read` boolean NOT NULL DEFAULT false,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `notifications_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `partners` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`name` varchar(160) NOT NULL,
	`partner_type` varchar(80),
	`description` text,
	`logo_url` varchar(500),
	`website_url` varchar(500),
	`subject` varchar(40),
	`address` varchar(255),
	`contact` varchar(160),
	`sort_order` int NOT NULL DEFAULT 0,
	`visible` boolean NOT NULL DEFAULT true,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `partners_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `registrations` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`event_id` int NOT NULL,
	`user_id` int NOT NULL,
	`user_name` varchar(80) NOT NULL,
	`user_email` varchar(160) NOT NULL,
	`status` enum('pending','approved','rejected','cancelled') NOT NULL DEFAULT 'pending',
	`note` text,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `registrations_id` PRIMARY KEY(`id`),
	CONSTRAINT `registrations_event_user_uidx` UNIQUE(`event_id`,`user_id`)
);
--> statement-breakpoint
CREATE TABLE `resource_favorites` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int NOT NULL,
	`resource_id` int NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `resource_favorites_id` PRIMARY KEY(`id`),
	CONSTRAINT `resource_favorites_user_resource_uidx` UNIQUE(`user_id`,`resource_id`)
);
--> statement-breakpoint
CREATE TABLE `resource_reports` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`resource_id` int NOT NULL,
	`reporter_id` int NOT NULL,
	`reason` varchar(255) NOT NULL,
	`description` text,
	`admin_reply` text,
	`status` enum('pending','processing','resolved','closed') NOT NULL DEFAULT 'pending',
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `resource_reports_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `resources` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`title` varchar(255) NOT NULL,
	`resource_type` enum('paper','textbook','reference','video','news','frontier') NOT NULL,
	`subject` varchar(40) NOT NULL,
	`author` varchar(160),
	`description` text,
	`url` varchar(500),
	`cover_image` varchar(500),
	`tags` json,
	`source_name` varchar(160),
	`doi` varchar(160),
	`publication_year` int,
	`citations` int NOT NULL DEFAULT 0,
	`is_featured` boolean NOT NULL DEFAULT false,
	`status` enum('draft','pending','published','rejected','archived') NOT NULL DEFAULT 'pending',
	`metadata` json,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `resources_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `site_settings` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`setting_key` varchar(120) NOT NULL,
	`setting_value` json NOT NULL,
	`description` text,
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `site_settings_id` PRIMARY KEY(`id`),
	CONSTRAINT `site_settings_setting_key_unique` UNIQUE(`setting_key`)
);
--> statement-breakpoint
CREATE TABLE `subject_databases` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`name` varchar(160) NOT NULL,
	`english_name` varchar(255),
	`subject` varchar(40) NOT NULL,
	`issn` varchar(40),
	`cn` varchar(40),
	`publisher` varchar(160),
	`publication_period` varchar(80),
	`language` varchar(40),
	`database_type` enum('database','journal','repository','platform') NOT NULL,
	`description` text,
	`url` varchar(500),
	`submission_url` varchar(500),
	`logo_url` varchar(500),
	`access_type` enum('campus','public','subscription') NOT NULL DEFAULT 'public',
	`is_core` boolean NOT NULL DEFAULT false,
	`sort_order` int NOT NULL DEFAULT 0,
	`status` enum('draft','pending','published','rejected','archived') NOT NULL DEFAULT 'published',
	CONSTRAINT `subject_databases_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `user_profiles` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int NOT NULL,
	`school` varchar(160),
	`college` varchar(160),
	`major` varchar(160),
	`year` varchar(80),
	`research_field` varchar(255),
	`advisor` varchar(120),
	`bio` text,
	CONSTRAINT `user_profiles_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `user_publications` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int NOT NULL,
	`title` varchar(255) NOT NULL,
	`publication_type` varchar(80) NOT NULL,
	`authors` varchar(500),
	`journal` varchar(255),
	`publication_year` int,
	`url` varchar(500),
	`description` text,
	`status` enum('pending','approved','rejected') NOT NULL DEFAULT 'pending',
	`submitted_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `user_publications_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `user_reviews` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`user_id` int NOT NULL,
	`user_name` varchar(80) NOT NULL,
	`rating` int NOT NULL,
	`content` text NOT NULL,
	`likes` int NOT NULL DEFAULT 0,
	`is_featured` boolean NOT NULL DEFAULT false,
	`status` enum('draft','pending','published','rejected','archived') NOT NULL DEFAULT 'pending',
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `user_reviews_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`union_id` varchar(160),
	`name` varchar(80) NOT NULL,
	`email` varchar(160) NOT NULL,
	`role` enum('user','admin','expert') NOT NULL DEFAULT 'user',
	`avatar_url` varchar(500),
	`last_sign_in_at` datetime,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `users_id` PRIMARY KEY(`id`),
	CONSTRAINT `users_union_id_unique` UNIQUE(`union_id`),
	CONSTRAINT `users_email_unique` UNIQUE(`email`)
);
--> statement-breakpoint
CREATE INDEX `events_subject_type_idx` ON `events` (`subject`,`event_type`);--> statement-breakpoint
CREATE INDEX `events_starts_at_idx` ON `events` (`starts_at`);--> statement-breakpoint
CREATE INDEX `experts_subject_active_idx` ON `experts` (`subject`,`is_active`);--> statement-breakpoint
CREATE INDEX `frontier_subject_type_idx` ON `frontier_news` (`subject`,`frontier_category`);--> statement-breakpoint
CREATE INDEX `frontier_published_at_idx` ON `frontier_news` (`published_at`);--> statement-breakpoint
CREATE INDEX `journal_reviews_database_status_idx` ON `journal_reviews` (`database_id`,`status`);--> statement-breakpoint
CREATE INDEX `local_users_user_id_idx` ON `local_users` (`user_id`);--> statement-breakpoint
CREATE INDEX `resource_favorites_user_id_idx` ON `resource_favorites` (`user_id`);--> statement-breakpoint
CREATE INDEX `resources_subject_type_idx` ON `resources` (`subject`,`resource_type`);--> statement-breakpoint
CREATE INDEX `resources_status_idx` ON `resources` (`status`);--> statement-breakpoint
CREATE INDEX `subject_databases_subject_type_idx` ON `subject_databases` (`subject`,`database_type`);--> statement-breakpoint
CREATE INDEX `user_profiles_user_id_idx` ON `user_profiles` (`user_id`);