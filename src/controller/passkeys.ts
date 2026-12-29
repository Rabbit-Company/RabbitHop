import { WebAuthn } from "@rabbit-company/webauthn";
import { APP_NAME } from "../shared/version.ts";
import { config } from "./config.ts";

export type PasskeySupport = { webauthn: WebAuthn; reason: null } | { webauthn: null; reason: string };

/**
 * Passkeys are bound to the name people open RabbitHop at. Browsers only offer them on https, or on localhost, and
 * never for an IP address, so a controller reached another way has none.
 */
export function passkeySupportFor(domain: string): PasskeySupport {
	let url: URL;
	try {
		url = new URL(domain);
	} catch {
		return { webauthn: null, reason: "Passkeys need DOMAIN to be the address people open RabbitHop at." };
	}
	const host = url.hostname;
	const local = host === "localhost";
	if (/^\[.*\]$/.test(host) || /^\d+(\.\d+){3}$/.test(host)) {
		return { webauthn: null, reason: `Passkeys need a name, not an address like ${host}. Open RabbitHop at a domain over https and set DOMAIN to it.` };
	}
	if (url.protocol !== "https:" && !local) {
		return { webauthn: null, reason: `Passkeys need https. DOMAIN is ${domain}, so browsers do not offer them here.` };
	}
	return { webauthn: new WebAuthn({ rpId: host, rpName: APP_NAME, origins: [url.origin] }), reason: null };
}

let known: { domain: string; support: PasskeySupport } | null = null;

export function passkeySupport(): PasskeySupport {
	if (known?.domain !== config.server.domain) known = { domain: config.server.domain, support: passkeySupportFor(config.server.domain) };
	return known.support;
}

const encoder = new TextEncoder();

/** What a passkey carries to name its account. It holds no name or address, as the specification asks. */
export function userHandle(userId: number): Uint8Array {
	return encoder.encode(`rabbithop-user-${userId}`);
}

export function userHandleText(userId: number): string {
	return Buffer.from(userHandle(userId)).toString("base64url");
}
