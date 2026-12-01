CREATE TABLE `raw_artifact` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`kind` text NOT NULL,
	`path` text NOT NULL,
	`size_bytes` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_raw_artifact_task` ON `raw_artifact` (`task_id`);--> statement-breakpoint
CREATE TABLE `task` (
	`id` text PRIMARY KEY NOT NULL,
	`platform` text NOT NULL,
	`action` text NOT NULL,
	`target_url` text NOT NULL,
	`engine` text DEFAULT 'pi' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`retry_count` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`completed_at` integer,
	`result_ref` text,
	`error_code` text,
	`error_message` text
);
--> statement-breakpoint
CREATE INDEX `idx_task_dedupe` ON `task` (`platform`,`action`,`target_url`,`status`);--> statement-breakpoint
CREATE INDEX `idx_task_status` ON `task` (`status`);