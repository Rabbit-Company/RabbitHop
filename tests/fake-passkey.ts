import type { AuthenticationResponseJSON, CreationOptionsJSON, RegistrationResponseJSON, RequestOptionsJSON } from "@rabbit-company/webauthn";

const b64 = (bytes: Uint8Array | ArrayBuffer) => Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString("base64url");
const sha256 = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource));
const text = (value: string) => new TextEncoder().encode(value);

function concat(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

/** The head of a CBOR item: its major type and a length or value. */
function head(major: number, value: number): Uint8Array {
	if (value < 24) return Uint8Array.of((major << 5) | value);
	if (value < 256) return Uint8Array.of((major << 5) | 24, value);
	return Uint8Array.of((major << 5) | 25, value >> 8, value & 0xff);
}

const cbor = {
	int: (n: number) => (n >= 0 ? head(0, n) : head(1, -1 - n)),
	bytes: (b: Uint8Array) => concat(head(2, b.length), b),
	text: (s: string) => concat(head(3, text(s).length), text(s)),
	map: (entries: [Uint8Array, Uint8Array][]) => concat(head(5, entries.length), ...entries.flat()),
};

/** A signature as r and s, the way Web Crypto gives it, turned into the DER form an authenticator sends. */
function der(raw: Uint8Array): Uint8Array {
	const part = (bytes: Uint8Array) => {
		let at = 0;
		while (at < bytes.length - 1 && bytes[at] === 0) at++;
		let value = bytes.subarray(at);
		if (value[0]! & 0x80) value = concat(Uint8Array.of(0), value);
		return concat(Uint8Array.of(0x02, value.length), value);
	};
	const body = concat(part(raw.subarray(0, 32)), part(raw.subarray(32)));
	return concat(Uint8Array.of(0x30, body.length), body);
}

/**
 * An authenticator made of software, for tests: it holds one P-256 key and answers the way a phone or a security key
 * does, in the browser's JSON form. `verifies` says whether it checks its holder with a PIN or fingerprint.
 */
export class FakePasskey {
	readonly id = b64(crypto.getRandomValues(new Uint8Array(16)));
	counter = 0;
	private userHandle: string | null = null;

	private constructor(
		private readonly keys: CryptoKeyPair,
		readonly origin: string,
		public verifies: boolean,
	) {}

	static async create(origin: string, verifies = true): Promise<FakePasskey> {
		const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
		return new FakePasskey(keys, origin, verifies);
	}

	private async data(rpId: string, attested: Uint8Array | null): Promise<Uint8Array> {
		// Present, verified when it does that, and the attested credential when registering.
		const flags = 0x01 | (this.verifies ? 0x04 : 0) | (attested ? 0x40 : 0);
		const count = new Uint8Array(4);
		new DataView(count.buffer).setUint32(0, ++this.counter);
		return concat(await sha256(text(rpId)), Uint8Array.of(flags), count, attested ?? new Uint8Array());
	}

	async register(options: CreationOptionsJSON): Promise<RegistrationResponseJSON> {
		this.userHandle = options.user.id;
		const jwk = await crypto.subtle.exportKey("jwk", this.keys.publicKey);
		const key = cbor.map([
			[cbor.int(1), cbor.int(2)],
			[cbor.int(3), cbor.int(-7)],
			[cbor.int(-1), cbor.int(1)],
			[cbor.int(-2), cbor.bytes(Buffer.from(jwk.x!, "base64url"))],
			[cbor.int(-3), cbor.bytes(Buffer.from(jwk.y!, "base64url"))],
		]);
		const rawId = Buffer.from(this.id, "base64url");
		const attested = concat(new Uint8Array(16), Uint8Array.of(rawId.length >> 8, rawId.length & 0xff), rawId, key);
		const authData = await this.data(options.rp.id, attested);
		const attestationObject = cbor.map([
			[cbor.text("fmt"), cbor.text("none")],
			[cbor.text("attStmt"), cbor.map([])],
			[cbor.text("authData"), cbor.bytes(authData)],
		]);
		const clientDataJSON = text(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin: this.origin, crossOrigin: false }));
		return {
			id: this.id,
			rawId: this.id,
			type: "public-key",
			response: { clientDataJSON: b64(clientDataJSON), attestationObject: b64(attestationObject), transports: ["internal"] },
			authenticatorAttachment: "platform",
			clientExtensionResults: {},
		};
	}

	async authenticate(options: RequestOptionsJSON, change: { origin?: string } = {}): Promise<AuthenticationResponseJSON> {
		const authData = await this.data(options.rpId, null);
		const clientDataJSON = text(
			JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin: change.origin ?? this.origin, crossOrigin: false }),
		);
		const signed = concat(authData, await sha256(clientDataJSON));
		const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.keys.privateKey, signed as BufferSource));
		return {
			id: this.id,
			rawId: this.id,
			type: "public-key",
			response: { clientDataJSON: b64(clientDataJSON), authenticatorData: b64(authData), signature: b64(der(raw)), userHandle: this.userHandle },
			authenticatorAttachment: "platform",
			clientExtensionResults: {},
		};
	}
}
