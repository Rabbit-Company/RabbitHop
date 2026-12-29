-- A silence keeps alerts from being sent for a while. A missing host, rule or target means every one of them.
CREATE TABLE alert_silences (
	id bigserial PRIMARY KEY,
	host_id bigint REFERENCES hosts (id) ON DELETE CASCADE,
	rule text,
	target text,
	reason text NOT NULL DEFAULT '',
	user_id bigint REFERENCES users (id) ON DELETE SET NULL,
	starts_at timestamptz NOT NULL,
	ends_at timestamptz NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX alert_silences_ends_idx ON alert_silences (ends_at);

-- 0 for an alert that opened while silenced, so its channels hear of it only if it still fires when the silence ends.
ALTER TABLE alerts ADD COLUMN notified integer NOT NULL DEFAULT 1;
