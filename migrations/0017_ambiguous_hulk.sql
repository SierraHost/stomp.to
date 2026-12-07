CREATE TABLE `account_connections` (
	`connection_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`scope` text NOT NULL,
	`made_with_passkey` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_connections_user_idx` ON `account_connections` (`user_id`);--> statement-breakpoint
CREATE TABLE `connection_backfills` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text NOT NULL,
	`status` text NOT NULL,
	`phase` text DEFAULT 'add' NOT NULL,
	`batch_id` text,
	`batch_at` integer,
	`pages_json` text NOT NULL,
	`sends` text NOT NULL,
	`opt_in` integer DEFAULT false NOT NULL,
	`cursor_json` text NOT NULL,
	`next_cursor_json` text,
	`chunk_rows` integer DEFAULT 0 NOT NULL,
	`chunk_ops` integer DEFAULT 0 NOT NULL,
	`chunk_errors` integer DEFAULT 0 NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`done` integer DEFAULT 0 NOT NULL,
	`added` integer DEFAULT 0 NOT NULL,
	`existing` integer DEFAULT 0 NOT NULL,
	`refused` integer DEFAULT 0 NOT NULL,
	`tries` integer DEFAULT 0 NOT NULL,
	`error` text,
	`started_by` text NOT NULL,
	`started_at` integer NOT NULL,
	`checked_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `connection_backfills_connection_idx` ON `connection_backfills` (`connection_id`,`started_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `connection_backfills_running_idx` ON `connection_backfills` (`connection_id`) WHERE status = 'running';--> statement-breakpoint
CREATE TABLE `connection_job_meta` (
	`job_id` text PRIMARY KEY NOT NULL,
	`what` text NOT NULL,
	`name` text,
	FOREIGN KEY (`job_id`) REFERENCES `connection_jobs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `connection_pages` (
	`connection_id` text NOT NULL,
	`page_id` text NOT NULL,
	`excluded` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`connection_id`, `page_id`),
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `connection_pages_page_idx` ON `connection_pages` (`page_id`);