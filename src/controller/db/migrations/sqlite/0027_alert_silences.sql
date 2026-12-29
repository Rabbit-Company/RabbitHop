-- A silence keeps alerts from being sent for a while. A missing host, rule or target means every one of them.
CREATE TABLE alert_silences (
	id integer PRIMARY KEY,
	host_id integer REFERENCES hosts (id) ON DELETE CASCADE,
	rule text,
	target text,
	reason text NOT NULL DEFAULT '',
	user_id integer REFERENCES users (id) ON DELETE SET NULL,
	starts_at text NOT NULL,
	ends_at text NOT NULL,
	created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX alert_silences_ends_idx ON alert_silences (ends_at);

-- 0 for an alert that opened while silenced, so its channels hear of it only if it still fires when the silence ends.
ALTER TABLE alerts ADD COLUMN notified integer NOT NULL DEFAULT 1;
