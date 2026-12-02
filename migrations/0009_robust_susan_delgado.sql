DROP INDEX `pages_user_id_unique`;--> statement-breakpoint
CREATE INDEX `pages_user_idx` ON `pages` (`user_id`);