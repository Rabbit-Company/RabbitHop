-- Calculated lines and rules name endpoints by id, so an id is never given again.
CREATE TABLE om_endpoints (
	id integer PRIMARY KEY AUTOINCREMENT,
	name text NOT NULL UNIQUE,
	url text NOT NULL,
	host_id integer REFERENCES hosts (id) ON DELETE CASCADE,
	interval_seconds integer NOT NULL DEFAULT 30,
	auth_kind text NOT NULL DEFAULT 'none',
	auth_user text,
	auth_secret text,
	insecure integer NOT NULL DEFAULT 0,
	enabled integer NOT NULL DEFAULT 1,
	created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE om_series (
	id integer PRIMARY KEY,
	endpoint_id integer NOT NULL REFERENCES om_endpoints (id) ON DELETE CASCADE,
	series_key text NOT NULL,
	name text NOT NULL,
	labels text NOT NULL DEFAULT '{}',
	kind text NOT NULL,
	help text NOT NULL DEFAULT '',
	created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	UNIQUE (endpoint_id, series_key)
);
CREATE TABLE om_raw (
	series_id integer NOT NULL REFERENCES om_series (id) ON DELETE CASCADE,
	ts integer NOT NULL,
	value real NOT NULL,
	PRIMARY KEY (series_id, ts)
) WITHOUT ROWID;
CREATE INDEX om_raw_ts_idx ON om_raw (ts);
CREATE TABLE om_1m (
	series_id integer NOT NULL REFERENCES om_series (id) ON DELETE CASCADE,
	ts integer NOT NULL,
	avg real NOT NULL,
	min real NOT NULL,
	max real NOT NULL,
	samples integer NOT NULL DEFAULT 1,
	PRIMARY KEY (series_id, ts)
) WITHOUT ROWID;
CREATE INDEX om_1m_ts_idx ON om_1m (ts);
CREATE TABLE om_1h (
	series_id integer NOT NULL REFERENCES om_series (id) ON DELETE CASCADE,
	ts integer NOT NULL,
	avg real NOT NULL,
	min real NOT NULL,
	max real NOT NULL,
	samples integer NOT NULL DEFAULT 1,
	PRIMARY KEY (series_id, ts)
) WITHOUT ROWID;
CREATE INDEX om_1h_ts_idx ON om_1h (ts);
CREATE TABLE om_rollups (
	level text PRIMARY KEY,
	done_until integer NOT NULL
);
CREATE TABLE om_boards (
	id integer PRIMARY KEY,
	name text NOT NULL UNIQUE,
	position integer NOT NULL DEFAULT 0,
	created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE om_panels (
	id integer PRIMARY KEY,
	board_id integer NOT NULL REFERENCES om_boards (id) ON DELETE CASCADE,
	title text NOT NULL,
	unit text NOT NULL DEFAULT 'number',
	width text NOT NULL DEFAULT 'half',
	style text NOT NULL DEFAULT 'lines',
	bar_seconds integer NOT NULL DEFAULT 0,
	stat text NOT NULL DEFAULT 'last',
	position integer NOT NULL DEFAULT 0,
	created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX om_panels_board ON om_panels (board_id, position);
CREATE TABLE om_panel_series (
	panel_id integer NOT NULL REFERENCES om_panels (id) ON DELETE CASCADE,
	series_id integer NOT NULL REFERENCES om_series (id) ON DELETE CASCADE,
	position integer NOT NULL DEFAULT 0,
	label text NOT NULL DEFAULT '',
	PRIMARY KEY (panel_id, series_id)
);
CREATE INDEX om_panel_series_series ON om_panel_series (series_id);
CREATE TABLE om_panel_calcs (
	id integer PRIMARY KEY,
	panel_id integer NOT NULL REFERENCES om_panels (id) ON DELETE CASCADE,
	position integer NOT NULL DEFAULT 0,
	label text NOT NULL DEFAULT '',
	formula text NOT NULL
);
CREATE INDEX om_panel_calcs_panel ON om_panel_calcs (panel_id, position);
CREATE TABLE om_board_stacks (
	board_id integer NOT NULL REFERENCES om_boards (id) ON DELETE CASCADE,
	stack_id integer NOT NULL REFERENCES stacks (id) ON DELETE CASCADE,
	PRIMARY KEY (board_id, stack_id)
);
CREATE INDEX om_board_stacks_stack ON om_board_stacks (stack_id);
CREATE TABLE om_alert_rules (
	id integer PRIMARY KEY,
	name text NOT NULL,
	series_id integer REFERENCES om_series (id) ON DELETE CASCADE,
	formula text,
	op text NOT NULL,
	threshold real NOT NULL,
	minutes integer NOT NULL DEFAULT 5,
	severity text NOT NULL DEFAULT 'warning',
	enabled integer NOT NULL DEFAULT 1,
	created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX om_alert_rules_series ON om_alert_rules (series_id);
