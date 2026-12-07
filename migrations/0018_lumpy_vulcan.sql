CREATE TABLE `domain_plans` (
	`page_id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`subscription_id` text,
	`status` text NOT NULL,
	`current_period_end` integer,
	`cancel_at_period_end` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `domain_plans_subscription_idx` ON `domain_plans` (`subscription_id`);--> statement-breakpoint
CREATE TABLE `page_domains` (
	`page_id` text PRIMARY KEY NOT NULL,
	`hostname` text NOT NULL,
	`token` text NOT NULL,
	`cf_id` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`problem` text,
	`dns_company` text,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`checked_at` integer,
	`live_at` integer,
	`grace_started_at` integer,
	`warned_at` integer,
	`failing_since` integer,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `page_domains_hostname_unique` ON `page_domains` (`hostname`);--> statement-breakpoint
CREATE INDEX `page_domains_checked_idx` ON `page_domains` (`checked_at`);--> statement-breakpoint
CREATE INDEX `page_domains_cf_idx` ON `page_domains` (`cf_id`);