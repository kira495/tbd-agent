CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`intent_id` text NOT NULL,
	`provider` text NOT NULL,
	`capability` text NOT NULL,
	`mode` text NOT NULL,
	`fault` text NOT NULL,
	`status` text NOT NULL,
	`contract_json` text NOT NULL,
	`receipt_json` text NOT NULL,
	`trace_json` text NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL
);
