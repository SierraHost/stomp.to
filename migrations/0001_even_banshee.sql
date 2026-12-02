CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`from_name` text NOT NULL,
	`from_email` text NOT NULL,
	`body` text NOT NULL,
	`via` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `messages_page_idx` ON `messages` (`page_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `reports` (
	`id` text PRIMARY KEY NOT NULL,
	`handle` text NOT NULL,
	`reason` text NOT NULL,
	`details` text DEFAULT '' NOT NULL,
	`contact` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `subscribers` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`email` text NOT NULL,
	`status` text NOT NULL,
	`token_hash` text NOT NULL,
	`via` text NOT NULL,
	`created_at` integer NOT NULL,
	`confirmed_at` integer,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `subscribers_token_hash_unique` ON `subscribers` (`token_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `subscribers_page_email_idx` ON `subscribers` (`page_id`,`email`);--> statement-breakpoint
CREATE TABLE `usage_counters` (
	`key` text NOT NULL,
	`day` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`key`, `day`)
);
--> statement-breakpoint
CREATE TABLE `weekly_summaries` (
	`page_id` text NOT NULL,
	`week_start` text NOT NULL,
	`text` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`page_id`, `week_start`),
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `pages` ADD `allow_subscribe` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `pages` ADD `allow_messages` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `digest_opt_out` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `digest_token` text;