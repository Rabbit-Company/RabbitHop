-- A token that may redeploy one stack and nothing else, for CI. Only its digest is stored.
CREATE TABLE deploy_tokens (
	id integer PRIMARY KEY,
	stack_id integer NOT NULL REFERENCES stacks (id) ON DELETE CASCADE,
	name text NOT NULL,
	token_hash text NOT NULL UNIQUE,
	user_id integer REFERENCES users (id) ON DELETE SET NULL,
	created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	last_used_at text,
	last_used_ip text
);
CREATE INDEX deploy_tokens_stack_idx ON deploy_tokens (stack_id);
