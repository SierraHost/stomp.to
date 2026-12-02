CREATE TABLE `email_log` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`user_id` text,
	`to_address` text NOT NULL,
	`subject` text NOT NULL,
	`sent_at` integer NOT NULL,
	`tracked` integer DEFAULT false NOT NULL,
	`opens` integer DEFAULT 0 NOT NULL,
	`opened_at` integer,
	`clicks` integer DEFAULT 0 NOT NULL,
	`clicked_at` integer,
	`converted_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `email_log_sent_idx` ON `email_log` (`sent_at`);--> statement-breakpoint
CREATE INDEX `email_log_user_idx` ON `email_log` (`user_id`,`sent_at`);