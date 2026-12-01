CREATE TABLE `account` (
	`id` text PRIMARY KEY NOT NULL,
	`platform` text NOT NULL,
	`label` text,
	`username` text,
	`password_enc` text,
	`login_method` text DEFAULT 'password' NOT NULL,
	`oauth_account_id` text,
	`totp_secret_enc` text,
	`recovery_codes_enc` text,
	`cookies_enc` text,
	`status` text DEFAULT 'unknown' NOT NULL,
	`last_login_at` integer,
	`last_check_at` integer,
	`last_error` text,
	`proxy` text,
	`notes` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_account_platform` ON `account` (`platform`,`status`);
