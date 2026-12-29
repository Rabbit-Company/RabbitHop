import { signJwt } from "@rabbit-company/oidc";

export interface ProviderUser {
	sub: string;
	email?: string;
	sid?: string;
}

/**
 * An OpenID Connect provider for tests, on a local port. It serves discovery, its keys and the token endpoint.
 * The person at its login page is played by `approve`, which answers an authorization request the way the provider
 * would send the browser back.
 */
export class FakeOidc {
	readonly clientId = "rabbithop";
	readonly clientSecret = "provider-side-secret";
	private readonly codes = new Map<string, { user: ProviderUser; nonce: string | null; challenge: string | null }>();
	/** What the token endpoint was last asked, for checking how the client proved itself. */
	lastToken: { authorization: string | null; body: URLSearchParams } | null = null;

	private constructor(
		private readonly server: ReturnType<typeof Bun.serve>,
		private readonly key: CryptoKeyPair,
		private readonly jwk: JsonWebKey,
	) {}

	static async start(): Promise<FakeOidc> {
		const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
		const jwk = { ...(await crypto.subtle.exportKey("jwk", key.publicKey)), kid: "test-key", alg: "ES256", use: "sig" };
		let self: FakeOidc;
		const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => self.handle(request) });
		self = new FakeOidc(server, key, jwk);
		return self;
	}

	get issuer(): string {
		return `http://127.0.0.1:${this.server.port}`;
	}

	stop(): void {
		void this.server.stop(true);
	}

	private sign(claims: Record<string, unknown>, type?: string): Promise<string> {
		return signJwt(claims, this.key.privateKey, { keyId: "test-key", ...(type ? { type } : {}) });
	}

	private async handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/.well-known/openid-configuration") {
			return Response.json({
				issuer: this.issuer,
				authorization_endpoint: `${this.issuer}/authorize`,
				token_endpoint: `${this.issuer}/token`,
				jwks_uri: `${this.issuer}/jwks`,
				response_types_supported: ["code"],
				subject_types_supported: ["public"],
				id_token_signing_alg_values_supported: ["ES256"],
				token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
				code_challenge_methods_supported: ["S256"],
				authorization_response_iss_parameter_supported: true,
				backchannel_logout_supported: true,
				backchannel_logout_session_supported: true,
			});
		}
		if (url.pathname === "/jwks") return Response.json({ keys: [this.jwk] });
		if (url.pathname === "/token" && request.method === "POST") {
			const body = new URLSearchParams(await request.text());
			this.lastToken = { authorization: request.headers.get("Authorization"), body };
			const basic = request.headers.get("Authorization")?.startsWith("Basic ")
				? atob(request.headers.get("Authorization")!.slice(6)).split(":").map(decodeURIComponent)
				: null;
			const secret = basic ? basic[1] : body.get("client_secret");
			if (secret !== this.clientSecret) return Response.json({ error: "invalid_client" }, { status: 401 });
			const code = this.codes.get(body.get("code") ?? "");
			this.codes.delete(body.get("code") ?? "");
			if (!code) return Response.json({ error: "invalid_grant" }, { status: 400 });
			const verifier = body.get("code_verifier") ?? "";
			const hashed = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
			if (code.challenge !== hashed) return Response.json({ error: "invalid_grant", error_description: "PKCE" }, { status: 400 });
			const now = Math.floor(Date.now() / 1000);
			const idToken = await this.sign({
				iss: this.issuer,
				sub: code.user.sub,
				aud: this.clientId,
				iat: now,
				exp: now + 300,
				...(code.nonce ? { nonce: code.nonce } : {}),
				...(code.user.sid ? { sid: code.user.sid } : {}),
				...(code.user.email ? { email: code.user.email, email_verified: true } : {}),
			});
			return Response.json({ access_token: "access", token_type: "Bearer", expires_in: 300, id_token: idToken });
		}
		return new Response("Not found", { status: 404 });
	}

	/** The person signs in at the provider and agrees: returns the address the provider sends the browser back to. */
	approve(authorizationUrl: string, user: ProviderUser): string {
		const asked = new URL(authorizationUrl);
		if (asked.origin !== this.issuer || asked.pathname !== "/authorize") throw new Error(`Not this provider's login page: ${authorizationUrl}`);
		if (asked.searchParams.get("client_id") !== this.clientId) throw new Error("Another client");
		const code = crypto.randomUUID();
		this.codes.set(code, { user, nonce: asked.searchParams.get("nonce"), challenge: asked.searchParams.get("code_challenge") });
		const back = new URL(asked.searchParams.get("redirect_uri")!);
		back.searchParams.set("code", code);
		back.searchParams.set("state", asked.searchParams.get("state") ?? "");
		back.searchParams.set("iss", this.issuer);
		return back.href;
	}

	/** The person declines at the provider. */
	deny(authorizationUrl: string): string {
		const asked = new URL(authorizationUrl);
		const back = new URL(asked.searchParams.get("redirect_uri")!);
		back.searchParams.set("error", "access_denied");
		back.searchParams.set("state", asked.searchParams.get("state") ?? "");
		back.searchParams.set("iss", this.issuer);
		return back.href;
	}

	/** What the provider posts to end sessions: one session by its id, or every session of a person. */
	logoutToken(who: { sub?: string; sid?: string }): Promise<string> {
		const now = Math.floor(Date.now() / 1000);
		return this.sign(
			{
				iss: this.issuer,
				aud: this.clientId,
				iat: now,
				exp: now + 120,
				jti: crypto.randomUUID(),
				events: { "http://schemas.openid.net/event/backchannel-logout": {} },
				...who,
			},
			"logout+jwt",
		);
	}
}
