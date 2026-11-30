ALTER TABLE `resources` ADD `resource_rights_status` enum('unknown','official_link_only','open_access') DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE `resources` ADD `verified_at` datetime;--> statement-breakpoint
ALTER TABLE `user_publications` ADD `subject` varchar(40);--> statement-breakpoint
ALTER TABLE `user_publications` ADD `doi` varchar(160);--> statement-breakpoint
ALTER TABLE `user_publications` ADD `published_resource_id` int;--> statement-breakpoint
ALTER TABLE `user_publications` ADD CONSTRAINT `user_publications_published_resource_uidx` UNIQUE(`published_resource_id`);