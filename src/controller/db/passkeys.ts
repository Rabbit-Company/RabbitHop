import { iso, sql, timestamp } from "./index.ts";

export interface Passkey {
	id: number;
	userId: number;
	/** The credential's id, base64url, as the browser names it. */
	credentialId: string;
	/** The COSE public key, base64url. */
	publicKey: string;
	signCount: number;
	transports: string[];
	/** What its owner called it, such as "MacBook" or "YubiKey". */
	name: string;
	/** Whether it is synced by a password manager or a phone's account, so losing one device does not lose it. */
	backedUp: boolean;
	createdAt: string;
	lastUsedAt: string | null;
}

/** An account holds this many at most. */
export const MAX_PASSKEYS = 20;

function toPasskey(r: any): Passkey {
	return {
		id: Number(r.id),
		userId: Number(r.user_id),
		credentialId: r.credential_id,
		publicKey: r.public_key,
		signCount: Number(r.sign_count),
		transports: String(r.transports ?? "")
			.split(",")
			.filter((t) => t.length > 0),
		name: r.name,
		backedUp: Number(r.backed_up) === 1,
		createdAt: iso(r.created_at),
		lastUsedAt: r.last_used_at ? iso(r.last_used_at) : null,
	};
}

const columns = () => sql`id, user_id, credential_id, public_key, sign_count, transports, name, backed_up, created_at, last_used_at`;

export async function listPasskeys(userId: number): Promise<Passkey[]> {
	const rows = await sql`SELECT ${columns()} FROM passkeys WHERE user_id = ${userId} ORDER BY id`;
	return rows.map(toPasskey);
}

export async function findPasskey(credentialId: string): Promise<Passkey | null> {
	const [row] = await sql`SELECT ${columns()} FROM passkeys WHERE credential_id = ${credentialId}`;
	return row ? toPasskey(row) : null;
}

/** How many passkeys each account has, for the list of accounts. */
export async function passkeyCounts(): Promise<Map<number, number>> {
	const rows = await sql`SELECT user_id, COUNT(*) AS n FROM passkeys GROUP BY user_id`;
	return new Map(rows.map((r: { user_id: number | string; n: number | string }) => [Number(r.user_id), Number(r.n)]));
}

/** Null when this credential is already stored, for this account or another. */
export async function addPasskey(input: {
	userId: number;
	credentialId: string;
	publicKey: string;
	signCount: number;
	transports: string[];
	name: string;
	backedUp: boolean;
}): Promise<number | null> {
	const [row] = await sql`
		INSERT INTO passkeys (user_id, credential_id, public_key, sign_count, transports, name, backed_up)
		VALUES (${input.userId}, ${input.credentialId}, ${input.publicKey}, ${input.signCount}, ${input.transports.join(",")}, ${input.name},
			${input.backedUp ? 1 : 0})
		ON CONFLICT (credential_id) DO NOTHING RETURNING id`;
	return row ? Number(row.id) : null;
}

/** Records a use: the authenticator's new counter, and whether it is synced now. */
export async function usedPasskey(id: number, signCount: number, backedUp: boolean): Promise<void> {
	await sql`UPDATE passkeys SET sign_count = ${signCount}, backed_up = ${backedUp ? 1 : 0}, last_used_at = ${timestamp(new Date())} WHERE id = ${id}`;
}

/** The name of the passkey that was removed, or null when the account has none with this id. */
export async function deletePasskey(userId: number, id: number): Promise<string | null> {
	const [row] = await sql`DELETE FROM passkeys WHERE id = ${id} AND user_id = ${userId} RETURNING name`;
	return row ? row.name : null;
}
