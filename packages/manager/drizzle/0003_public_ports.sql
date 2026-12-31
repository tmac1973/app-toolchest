CREATE TABLE `retired_ports` (
	`port` integer PRIMARY KEY NOT NULL,
	`retired_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `apps` ADD `public_preview_port` integer;--> statement-breakpoint
ALTER TABLE `apps` ADD `public_live_port` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `apps_public_preview_port_unique` ON `apps` (`public_preview_port`);--> statement-breakpoint
CREATE UNIQUE INDEX `apps_public_live_port_unique` ON `apps` (`public_live_port`);