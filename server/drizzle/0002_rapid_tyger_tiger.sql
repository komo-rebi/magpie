CREATE TABLE `extract_failure` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`platform` text NOT NULL,
	`action` text NOT NULL,
	`target_url` text NOT NULL,
	`error_code` text NOT NULL,
	`error_message` text NOT NULL,
	`snapshot_ref` text,
	`script_version` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`replay_of` text,
	`created_at` integer NOT NULL,
	`replayed_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_fail_status` ON `extract_failure` (`status`,`platform`);