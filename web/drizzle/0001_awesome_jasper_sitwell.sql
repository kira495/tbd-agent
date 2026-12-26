ALTER TABLE `runs` ADD `owner_id` text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_runs_owner_created` ON `runs` (`owner_id`,`created_at`);--> statement-breakpoint
PRAGMA optimize;
