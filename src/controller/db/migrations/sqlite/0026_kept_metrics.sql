-- Metrics an endpoint keeps whole: series of them that appear later are kept when they are first read.
CREATE TABLE om_kept_metrics (
	endpoint_id integer NOT NULL REFERENCES om_endpoints (id) ON DELETE CASCADE,
	name text NOT NULL,
	PRIMARY KEY (endpoint_id, name)
);
