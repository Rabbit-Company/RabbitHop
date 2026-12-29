CREATE TABLE passkeys (
	id integer PRIMARY KEY,
	user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	credential_id text NOT NULL UNIQUE,
	public_key text NOT NULL,
	sign_count integer NOT NULL DEFAULT 0,
	transports text NOT NULL DEFAULT '',
	name text NOT NULL,
	backed_up integer NOT NULL DEFAULT 0,
	created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	last_used_at text
);
CREATE INDEX passkeys_user_idx ON passkeys (user_id);

CREATE TABLE sso_provider (
	id integer PRIMARY KEY CHECK (id = 1),
	issuer text NOT NULL,
	client_id text NOT NULL,
	client_secret text NOT NULL DEFAULT '',
	label text NOT NULL,
	auth_method text NOT NULL DEFAULT '',
	enabled integer NOT NULL DEFAULT 1
);

CREATE TABLE user_identities (
	user_id integer PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
	issuer text NOT NULL,
	subject text NOT NULL,
	email text,
	linked_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	UNIQUE (issuer, subject)
);

ALTER TABLE sessions ADD COLUMN sso_sid text;
