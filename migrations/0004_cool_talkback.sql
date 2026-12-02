CREATE TABLE `subscriber_phones` (
	`subscriber_id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`phone` text NOT NULL,
	`consent_text` text NOT NULL,
	`consented_at` integer NOT NULL,
	FOREIGN KEY (`subscriber_id`) REFERENCES `subscribers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
