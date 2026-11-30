ALTER TABLE `resources` ADD `isbn` varchar(40);--> statement-breakpoint
ALTER TABLE `resources` ADD `publisher` varchar(200);--> statement-breakpoint
ALTER TABLE `resources` ADD `edition` varchar(80);--> statement-breakpoint
ALTER TABLE `resources` ADD `educational_level` varchar(120);--> statement-breakpoint
ALTER TABLE `resources` ADD `table_of_contents` text;--> statement-breakpoint
ALTER TABLE `resources` ADD `catalog_url` varchar(500);