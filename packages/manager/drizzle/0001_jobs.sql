CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`app_name` text NOT NULL,
	`type` text NOT NULL,
	`status` text NOT NULL,
	`actor` text NOT NULL,
	`client_id` text,
	`step` text,
	`result` text,
	`error` text,
	`log_tail` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`started_at` integer,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `jobs_app` ON `jobs` (`app_name`,`status`);