CREATE TABLE `server` (
	`id` integer PRIMARY KEY NOT NULL,
	`server_id` text NOT NULL
);
--> statement-breakpoint
INSERT INTO `server` (`id`, `server_id`) VALUES (1, lower(hex(randomblob(16))));
--> statement-breakpoint
ALTER TABLE `apps` ADD `app_id` text NOT NULL DEFAULT '';--> statement-breakpoint
UPDATE `apps` SET `app_id` = lower(hex(randomblob(16)));--> statement-breakpoint
ALTER TABLE `apps` ADD `request_client_id` text;--> statement-breakpoint
ALTER TABLE `apps` ADD `request_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `apps_app_id` ON `apps` (`app_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `apps_request` ON `apps` (`request_client_id`,`request_id`);