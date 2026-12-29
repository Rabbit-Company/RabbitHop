import { OidcClient } from "@rabbit-company/oidc";
import { config } from "./config.ts";
import { getSsoProvider, type SsoProvider } from "./db/sso.ts";
import { randomToken } from "./lib/crypto.ts";
import { secretsKey } from "./lib/secrets.ts";

export const SSO_CALLBACK = "/login/sso/callback";
export const SSO_LOGOUT = "/login/sso/logout";
/** Where a finished login is told to go when it was started to link an account or to accept an invite. People cannot ask for these. */
export const SSO_INTENT = "/login/sso/";

export const redirectUri = (): string => `${config.server.domain}${SSO_CALLBACK}`;
export const logoutUri = (): string => `${config.server.domain}${SSO_LOGOUT}`;

/** The client for a provider. Throws an OidcError that says what is wrong with the settings, such as an address without https. */
export function buildSsoClient(provider: SsoProvider): OidcClient {
	return new OidcClient({
		issuer: provider.issuer,
		clientId: provider.clientId,
		...(provider.clientSecret ? { clientSecret: provider.clientSecret } : {}),
		...(provider.authMethod ? { tokenEndpointAuthMethod: provider.authMethod } : {}),
		redirectUri: redirectUri(),
	});
}

let current: { provider: SsoProvider; client: OidcClient } | null | undefined;

/** The provider people can sign in with right now, with its client. The client keeps the provider's metadata and keys. */
export async function activeSso(): Promise<{ provider: SsoProvider; client: OidcClient } | null> {
	if (current === undefined) {
		const provider = await getSsoProvider();
		current = null;
		if (provider?.enabled) {
			try {
				current = { provider, client: buildSsoClient(provider) };
			} catch {
				// Settings that stopped being usable, such as after DOMAIN changed. The setup page says why.
			}
		}
	}
	return current;
}

/** Call after the provider's settings changed. */
export function forgetSso(): void {
	current = undefined;
}

/** Seals the cookie that carries a login to the provider and back. Derived, so the secrets key itself is never used for it. */
export function ssoCookieSecret(): Uint8Array {
	return new Uint8Array(new Bun.CryptoHasher("sha256").update(`sso-login-cookie:${secretsKey()}`).digest());
}

const LINK_MS = 2 * 60_000;
const links = new Map<string, { session: string; expires: number }>();

/**
 * A ticket to link the account of one session to single sign-on, handed out once its password was checked. The browser
 * takes it to the start of the login by a link, because a form is not allowed to end at another site.
 */
export function keepLinkTicket(session: string): string {
	const now = Date.now();
	for (const [key, entry] of links) if (entry.expires < now) links.delete(key);
	const ticket = randomToken(18);
	links.set(ticket, { session, expires: now + LINK_MS });
	return ticket;
}

export function takeLinkTicket(ticket: string | null): string | null {
	const entry = ticket ? links.get(ticket) : undefined;
	if (!entry) return null;
	links.delete(ticket!);
	return entry.expires < Date.now() ? null : entry.session;
}
