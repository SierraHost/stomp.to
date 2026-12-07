CREATE TABLE `account_plans` (
	`user_id` text PRIMARY KEY NOT NULL,
	`plan` text NOT NULL,
	`customer_id` text NOT NULL,
	`subscription_id` text,
	`status` text NOT NULL,
	`current_period_end` integer,
	`cancel_at_period_end` integer DEFAULT false NOT NULL,
	`billed_clients` integer DEFAULT 1 NOT NULL,
	`max_clients` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_plans_subscription_idx` ON `account_plans` (`subscription_id`);--> statement-breakpoint
CREATE TABLE `agency_invites` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`email` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agency_invites_token_hash_unique` ON `agency_invites` (`token_hash`);--> statement-breakpoint
CREATE INDEX `agency_invites_account_idx` ON `agency_invites` (`account_id`);--> statement-breakpoint
CREATE TABLE `agency_staff` (
	`account_id` text NOT NULL,
	`staff_user_id` text NOT NULL,
	`added_at` integer NOT NULL,
	PRIMARY KEY(`account_id`, `staff_user_id`),
	FOREIGN KEY (`account_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`staff_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agency_staff_user_idx` ON `agency_staff` (`staff_user_id`);