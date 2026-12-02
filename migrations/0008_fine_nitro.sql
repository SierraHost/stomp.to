CREATE TABLE `discount_codes` (
	`page_id` text NOT NULL,
	`code` text NOT NULL,
	`percent` integer,
	`cents` integer,
	`ends_at` integer,
	`max_uses` integer,
	`uses` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`page_id`, `code`),
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `downloads` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`order_id` text NOT NULL,
	`file_key` text NOT NULL,
	`at` integer NOT NULL,
	`ip` text DEFAULT '' NOT NULL,
	`user_agent` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `downloads_order_idx` ON `downloads` (`order_id`,`at`);--> statement-breakpoint
CREATE TABLE `order_files` (
	`order_id` text NOT NULL,
	`file_id` text DEFAULT '' NOT NULL,
	`file_key` text NOT NULL,
	`name` text NOT NULL,
	`size` integer NOT NULL,
	PRIMARY KEY(`order_id`, `file_key`),
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `orders` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text,
	`block_id` text,
	`bump_block_id` text,
	`stripe_account_id` text NOT NULL,
	`product_json` text NOT NULL,
	`buyer_email` text NOT NULL,
	`amount_cents` integer NOT NULL,
	`fee_cents` integer DEFAULT 0 NOT NULL,
	`currency` text DEFAULT 'usd' NOT NULL,
	`status` text DEFAULT 'paid' NOT NULL,
	`billing_state` text,
	`shipping_state` text,
	`shipping_json` text,
	`accepted_policy` text,
	`accepted_at` integer,
	`checkout_session_id` text NOT NULL,
	`payment_intent_id` text,
	`charge_id` text,
	`token` text NOT NULL,
	`shipped_at` integer,
	`delivered_at` integer,
	`delivery_tried_at` integer,
	`created_at` integer NOT NULL,
	`keep_until` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `orders_session_idx` ON `orders` (`checkout_session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `orders_token_idx` ON `orders` (`token`);--> statement-breakpoint
CREATE INDEX `orders_page_idx` ON `orders` (`page_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `orders_intent_idx` ON `orders` (`payment_intent_id`);--> statement-breakpoint
CREATE INDEX `orders_buyer_idx` ON `orders` (`buyer_email`);--> statement-breakpoint
CREATE INDEX `orders_account_idx` ON `orders` (`stripe_account_id`);--> statement-breakpoint
CREATE INDEX `orders_block_idx` ON `orders` (`block_id`);--> statement-breakpoint
CREATE INDEX `orders_bump_idx` ON `orders` (`bump_block_id`);--> statement-breakpoint
CREATE TABLE `pro_plans` (
	`page_id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`subscription_id` text,
	`status` text NOT NULL,
	`current_period_end` integer,
	`cancel_at_period_end` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `purchase_codes` (
	`email` text NOT NULL,
	`code_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`tries` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`email`, `code_hash`)
);
--> statement-breakpoint
CREATE TABLE `purchase_sessions` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `state_totals` (
	`state` text NOT NULL,
	`day` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`cents` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `state_totals_idx` ON `state_totals` (`state`,`day`);--> statement-breakpoint
CREATE TABLE `store_settings` (
	`page_id` text PRIMARY KEY NOT NULL,
	`refund_policy` text DEFAULT 'final' NOT NULL,
	`refund_text` text DEFAULT '' NOT NULL,
	`charge_tax` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `stripe_accounts` (
	`page_id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`can_sell` integer DEFAULT false NOT NULL,
	`details_submitted` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
