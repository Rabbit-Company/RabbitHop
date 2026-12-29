CREATE TABLE controller_backup_key (
	id integer PRIMARY KEY CHECK (id = 1),
	key_secret text NOT NULL,
	created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE controller_backup_plan (
	id integer PRIMARY KEY CHECK (id = 1),
	destination_id integer NOT NULL REFERENCES backup_destinations (id),
	schedule text NOT NULL,
	keep_daily integer NOT NULL DEFAULT 7,
	keep_weekly integer NOT NULL DEFAULT 4,
	keep_monthly integer NOT NULL DEFAULT 6,
	include_metrics integer NOT NULL DEFAULT 0,
	enabled integer NOT NULL DEFAULT 1,
	next_run_at text
);

CREATE TABLE controller_backups (
	id integer PRIMARY KEY,
	destination_id integer NOT NULL REFERENCES backup_destinations (id),
	set_path text NOT NULL,
	status text NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'interrupted')),
	trigger text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
	include_metrics integer NOT NULL DEFAULT 0,
	bytes integer NOT NULL DEFAULT 0,
	output text NOT NULL DEFAULT '',
	user_id integer REFERENCES users (id) ON DELETE SET NULL,
	started_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	finished_at text,
	deleted_at text
);
CREATE INDEX controller_backups_destination_idx ON controller_backups (destination_id);
