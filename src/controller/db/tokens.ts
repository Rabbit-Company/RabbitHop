import { hashToken, randomToken } from "../lib/crypto.ts";
import { iso, sql, timestamp } from "./index.ts";

/** A token that may redeploy one stack and read how that deploy went. It can do nothing else. */
export interface DeployToken {
	id: number;
	stackId: number;
	name: string;
	username: string | null;
	createdAt: string;
	lastUsedAt: string | null;
	lastUsedIp: string | null;
}

/** Tokens start with this, so one found in a log or a repository is recognised for what it is. */
export const DEPLOY_TOKEN_PREFIX = "rhd_";
/** Most tokens one stack has, so the list stays something a person reads. */
export const MAX_DEPLOY_TOKENS = 20;

function toToken(r: any): DeployToken {
	return {
		id: Number(r.id),
		stackId: Number(r.stack_id),
		name: r.name,
		username: r.username ?? null,
		createdAt: iso(r.created_at),
		lastUsedAt: r.last_used_at ? iso(r.last_used_at) : null,
		lastUsedIp: r.last_used_ip ?? null,
	};
}

const columns = () => sql`t.id, t.stack_id, t.name, u.username, t.created_at, t.last_used_at, t.last_used_ip`;

export async function listDeployTokens(stackId: number): Promise<DeployToken[]> {
	const rows =
		await sql`SELECT ${columns()} FROM deploy_tokens t LEFT JOIN users u ON u.id = t.user_id WHERE t.stack_id = ${stackId} ORDER BY t.created_at, t.id`;
	return rows.map(toToken);
}

/** Makes a token and returns it. This is the only time it exists in the clear. */
export async function createDeployToken(stackId: number, name: string, userId: number | null): Promise<{ id: number; token: string }> {
	const token = `${DEPLOY_TOKEN_PREFIX}${randomToken(32)}`;
	const [r] = await sql`
		INSERT INTO deploy_tokens (stack_id, name, token_hash, user_id) VALUES (${stackId}, ${name}, ${hashToken(token)}, ${userId}) RETURNING id`;
	return { id: Number(r.id), token };
}

export async function getDeployToken(id: number): Promise<DeployToken | null> {
	const [r] = await sql`SELECT ${columns()} FROM deploy_tokens t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = ${id}`;
	return r ? toToken(r) : null;
}

/** The token a request presented, or null for one that is unknown or was revoked. */
export async function findDeployToken(token: string): Promise<DeployToken | null> {
	if (!token.startsWith(DEPLOY_TOKEN_PREFIX) || token.length > 128) return null;
	const [r] = await sql`SELECT ${columns()} FROM deploy_tokens t LEFT JOIN users u ON u.id = t.user_id WHERE t.token_hash = ${hashToken(token)}`;
	return r ? toToken(r) : null;
}

export async function touchDeployToken(id: number, ip: string | null): Promise<void> {
	await sql`UPDATE deploy_tokens SET last_used_at = ${timestamp(new Date())}, last_used_ip = ${ip} WHERE id = ${id}`;
}

export async function deleteDeployToken(id: number): Promise<void> {
	await sql`DELETE FROM deploy_tokens WHERE id = ${id}`;
}

/** A stack that moved to another host takes its tokens along, so the pipelines that use them keep working. */
export async function moveDeployTokens(fromStackId: number, toStackId: number): Promise<void> {
	await sql`UPDATE deploy_tokens SET stack_id = ${toStackId} WHERE stack_id = ${fromStackId}`;
}
