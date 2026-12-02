CREATE TABLE `release_reminders` (
	`block_id` text NOT NULL,
	`page_id` text NOT NULL,
	`email` text NOT NULL,
	`via` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`block_id`, `email`),
	FOREIGN KEY (`block_id`) REFERENCES `blocks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `release_reminders_page_idx` ON `release_reminders` (`page_id`);