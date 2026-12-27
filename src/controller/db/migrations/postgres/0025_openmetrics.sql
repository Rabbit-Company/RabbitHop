CREATE TABLE om_endpoints (
	id bigserial PRIMARY KEY,
	name text NOT NULL UNIQUE,
	url text NOT NULL,
	host_id bigint REFERENCES hosts (id) ON DELETE CASCADE,
	interval_seconds integer NOT NULL DEFAULT 30,
	auth_kind text NOT NULL DEFAULT 'none',
	auth_user text,
	auth_secret text,
	insecure integer NOT NULL DEFAULT 0,
	enabled integer NOT NULL DEFAULT 1,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE om_series (
	id bigserial PRIMARY KEY,
	endpoint_id bigint NOT NULL REFERENCES om_endpoints (id) ON DELETE CASCADE,
	series_key text NOT NULL,
	name text NOT NULL,
	labels text NOT NULL DEFAULT '{}',
	kind text NOT NULL,
	help text NOT NULL DEFAULT '',
	created_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (endpoint_id, series_key)
);
CREATE TABLE om_raw (
	series_id bigint NOT NULL REFERENCES om_series (id) ON DELETE CASCADE,
	ts bigint NOT NULL,
	value double precision NOT NULL,
	PRIMARY KEY (series_id, ts)
);
CREATE INDEX om_raw_ts_idx ON om_raw (ts);
CREATE TABLE om_1m (
	series_id bigint NOT NULL REFERENCES om_series (id) ON DELETE CASCADE,
	ts bigint NOT NULL,
	avg double precision NOT NULL,
	min double precision NOT NULL,
	max double precision NOT NULL,
	samples integer NOT NULL DEFAULT 1,
	PRIMARY KEY (series_id, ts)
);
CREATE INDEX om_1m_ts_idx ON om_1m (ts);
CREATE TABLE om_1h (
	series_id bigint NOT NULL REFERENCES om_series (id) ON DELETE CASCADE,
	ts bigint NOT NULL,
	avg double precision NOT NULL,
	min double precision NOT NULL,
	max double precision NOT NULL,
	samples integer NOT NULL DEFAULT 1,
	PRIMARY KEY (series_id, ts)
);
CREATE INDEX om_1h_ts_idx ON om_1h (ts);
CREATE TABLE om_rollups (
	level text PRIMARY KEY,
	done_until bigint NOT NULL
);
CREATE TABLE om_boards (
	id bigserial PRIMARY KEY,
	name text NOT NULL UNIQUE,
	position integer NOT NULL DEFAULT 0,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE om_panels (
	id bigserial PRIMARY KEY,
	board_id bigint NOT NULL REFERENCES om_boards (id) ON DELETE CASCADE,
	title text NOT NULL,
	unit text NOT NULL DEFAULT 'number',
	width text NOT NULL DEFAULT 'half',
	style text NOT NULL DEFAULT 'lines',
	bar_seconds integer NOT NULL DEFAULT 0,
	stat text NOT NULL DEFAULT 'last',
	position integer NOT NULL DEFAULT 0,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX om_panels_board ON om_panels (board_id, position);
CREATE TABLE om_panel_series (
	panel_id bigint NOT NULL REFERENCES om_panels (id) ON DELETE CASCADE,
	series_id bigint NOT NULL REFERENCES om_series (id) ON DELETE CASCADE,
	position integer NOT NULL DEFAULT 0,
	label text NOT NULL DEFAULT '',
	PRIMARY KEY (panel_id, series_id)
);
CREATE INDEX om_panel_series_series ON om_panel_series (series_id);
CREATE TABLE om_panel_calcs (
	id bigserial PRIMARY KEY,
	panel_id bigint NOT NULL REFERENCES om_panels (id) ON DELETE CASCADE,
	position integer NOT NULL DEFAULT 0,
	label text NOT NULL DEFAULT '',
	formula text NOT NULL
);
CREATE INDEX om_panel_calcs_panel ON om_panel_calcs (panel_id, position);
CREATE TABLE om_board_stacks (
	board_id bigint NOT NULL REFERENCES om_boards (id) ON DELETE CASCADE,
	stack_id bigint NOT NULL REFERENCES stacks (id) ON DELETE CASCADE,
	PRIMARY KEY (board_id, stack_id)
);
CREATE INDEX om_board_stacks_stack ON om_board_stacks (stack_id);
CREATE TABLE om_alert_rules (
	id bigserial PRIMARY KEY,
	name text NOT NULL,
	series_id bigint REFERENCES om_series (id) ON DELETE CASCADE,
	formula text,
	op text NOT NULL,
	threshold double precision NOT NULL,
	minutes integer NOT NULL DEFAULT 5,
	severity text NOT NULL DEFAULT 'warning',
	enabled integer NOT NULL DEFAULT 1,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX om_alert_rules_series ON om_alert_rules (series_id);
