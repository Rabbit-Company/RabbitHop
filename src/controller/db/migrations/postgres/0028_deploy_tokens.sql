-- A token that may redeploy one stack and nothing else, for CI. Only its digest is stored.
CREATE TABLE deploy_tokens (
	id bigserial PRIMARY KEY,
	stack_id bigint NOT NULL REFERENCES stacks (id) ON DELETE CASCADE,
	name text NOT NULL,
	token_hash text NOT NULL UNIQUE,
	user_id bigint REFERENCES users (id) ON DELETE SET NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	last_used_at timestamptz,
	last_used_ip text
);
CREATE INDEX deploy_tokens_stack_idx ON deploy_tokens (stack_id);
