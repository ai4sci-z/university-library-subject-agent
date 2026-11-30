ALTER TABLE `events` ADD `workshop_learning_objectives` json;
--> statement-breakpoint
ALTER TABLE `events` ADD `workshop_audience_level` varchar(24);
--> statement-breakpoint
ALTER TABLE `events` ADD `workshop_prerequisites` text;
--> statement-breakpoint
ALTER TABLE `events` ADD `workshop_instructors` json;
--> statement-breakpoint
ALTER TABLE `events` ADD `workshop_setup_items` json;
--> statement-breakpoint
ALTER TABLE `events` ADD `workshop_hands_on_tasks` json;
--> statement-breakpoint
ALTER TABLE `events` ADD `workshop_materials` json;
--> statement-breakpoint
ALTER TABLE `events` ADD `workshop_expected_outputs` json;
--> statement-breakpoint
ALTER TABLE `events` ADD `workshop_outcome_summary` text;
--> statement-breakpoint
ALTER TABLE `events` ADD `workshop_outcome_url` varchar(500);
