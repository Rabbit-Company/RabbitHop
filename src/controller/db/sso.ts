import { decrypt, encrypt } from "../lib/secrets.ts";
import { iso, sql, timestamp } from "./index.ts";

/** How the controller proves who it is at the provider's token endpoint. Empty lets the provider's metadata decide. */
export type SsoAuthMethod = "" | "client_secret_basic" | "client_secret_post" | "none";
export const SSO_AUTH_METHODS: SsoAuthMethod[] = ["", "client_secret_basic", "client_secret_post", "none"];

/** The OpenID Connect provider people can sign in with. There is one, or none. */
export interface SsoProvider {
	issuer: string;
	clientId: string;
	clientSecret: string;
	/** What the button on the sign in page says after "Continue with". */
	label: string;
	authMethod: SsoAuthMethod;
	enabled: boolean;
}

export async function getSsoProvider(): Promise<SsoProvider | null> {
	const [r] = await sql`SELECT issuer, client_id, client_secret, label, auth_method, enabled FROM sso_provider WHERE id = 1`;
	if (!r) return null;
	return {
		issuer: r.issuer,
		clientId: r.client_id,
		clientSecret: r.client_secret === "" ? "" : decrypt(r.client_secret),
		label: r.label,
		authMethod: SSO_AUTH_METHODS.includes(r.auth_method) ? r.auth_method : "",
		enabled: Number(r.enabled) === 1,
	};
}

export async function saveSsoProvider(p: SsoProvider): Promise<void> {
	const secret = p.clientSecret === "" ? "" : encrypt(p.clientSecret);
	await sql`
		INSERT INTO sso_provider (id, issuer, client_id, client_secret, label, auth_method, enabled)
		VALUES (1, ${p.issuer}, ${p.clientId}, ${secret}, ${p.label}, ${p.authMethod}, ${p.enabled ? 1 : 0})
		ON CONFLICT (id) DO UPDATE SET issuer = excluded.issuer, client_id = excluded.client_id, client_secret = excluded.client_secret,
			label = excluded.label, auth_method = excluded.auth_method, enabled = excluded.enabled`;
}

/** Removes the provider. Accounts stay linked, so setting the same provider up again lets them back in. */
export async function deleteSsoProvider(): Promise<void> {
	await sql`DELETE FROM sso_provider WHERE id = 1`;
}

/** Who an account is at the provider. Accounts are matched by issuer and subject, never by email: anyone can pick an address. */
export interface Identity {
	userId: number;
	issuer: string;
	subject: string;
	/** Shown to its owner, so they know which sign-in is linked. */
	email: string | null;
	linkedAt: string;
}

function toIdentity(r: any): Identity {
	return { userId: Number(r.user_id), issuer: r.issuer, subject: r.subject, email: r.email ?? null, linkedAt: iso(r.linked_at) };
}

export async function identityOf(userId: number): Promise<Identity | null> {
	const [r] = await sql`SELECT user_id, issuer, subject, email, linked_at FROM user_identities WHERE user_id = ${userId}`;
	return r ? toIdentity(r) : null;
}

export async function findIdentity(issuer: string, subject: string): Promise<Identity | null> {
	const [r] = await sql`SELECT user_id, issuer, subject, email, linked_at FROM user_identities WHERE issuer = ${issuer} AND subject = ${subject}`;
	return r ? toIdentity(r) : null;
}

/** The accounts that have a single sign-on identity, for the list of accounts. */
export async function linkedUsers(): Promise<Set<number>> {
	const rows = await sql`SELECT user_id FROM user_identities`;
	return new Set(rows.map((r: { user_id: number | string }) => Number(r.user_id)));
}

/** Links an account, replacing its earlier identity. False when another account already signs in with this one. */
export async function linkIdentity(userId: number, identity: { issuer: string; subject: string; email: string | null }): Promise<boolean> {
	const other = await findIdentity(identity.issuer, identity.subject);
	if (other && other.userId !== userId) return false;
	await sql`
		INSERT INTO user_identities (user_id, issuer, subject, email, linked_at)
		VALUES (${userId}, ${identity.issuer}, ${identity.subject}, ${identity.email}, ${timestamp(new Date())})
		ON CONFLICT (user_id) DO UPDATE SET issuer = excluded.issuer, subject = excluded.subject, email = excluded.email, linked_at = excluded.linked_at`;
	return true;
}

/**
 * Unlinks an account and ends the sessions that came from single sign-on, but for the one that asked.
 * Returns their CSRF tokens, which name their live connections.
 */
export async function unlinkIdentity(userId: number, keepSession: string): Promise<string[]> {
	await sql`DELETE FROM user_identities WHERE user_id = ${userId}`;
	const rows = await sql`DELETE FROM sessions WHERE user_id = ${userId} AND sso_sid IS NOT NULL AND id <> ${keepSession} RETURNING csrf`;
	return rows.map((r: { csrf: string }) => r.csrf);
}

/**
 * Ends the sessions the provider says are over: the one it names, or every single sign-on session of the account it
 * names. Sessions that signed in with a password are left alone. Returns the CSRF tokens of the ended sessions.
 */
export async function endSsoSessions(logout: { issuer: string; subject: string | null; sessionId: string | null }): Promise<string[]> {
	if (logout.sessionId) {
		const rows = await sql`
			DELETE FROM sessions WHERE sso_sid = ${logout.sessionId}
				AND user_id IN (SELECT user_id FROM user_identities WHERE issuer = ${logout.issuer})
			RETURNING csrf`;
		return rows.map((r: { csrf: string }) => r.csrf);
	}
	if (!logout.subject) return [];
	const rows = await sql`
		DELETE FROM sessions WHERE sso_sid IS NOT NULL
			AND user_id IN (SELECT user_id FROM user_identities WHERE issuer = ${logout.issuer} AND subject = ${logout.subject})
		RETURNING csrf`;
	return rows.map((r: { csrf: string }) => r.csrf);
}
