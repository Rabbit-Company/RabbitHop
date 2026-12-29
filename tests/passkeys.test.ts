import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { config } from "../src/controller/config.ts";
import { listPasskeys } from "../src/controller/db/passkeys.ts";
import { createInvite, findSession, setDisabled } from "../src/controller/db/users.ts";
import { passkeySupportFor } from "../src/controller/passkeys.ts";
import { FakePasskey } from "./fake-passkey.ts";
import { cookieFrom, get, post, signIn, testApp } from "./helpers.ts";

const DOMAIN = "https://hop.example";

describe("passkeys", () => {
	const { app } = testApp();
	const before = config.server.domain;
	beforeAll(() => {
		config.server.domain = DOMAIN;
	});
	afterAll(() => {
		config.server.domain = before;
	});

	const call = (path: string, body: Record<string, unknown>, cookie?: string) =>
		app.handle(
			new Request(`${DOMAIN}${path}`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: DOMAIN, ...(cookie ? { Cookie: cookie } : {}) },
				body: JSON.stringify(body),
			}),
		);
	const answer = async (response: Response) => (await response.json()) as Record<string, any>;
	/** Adds a passkey to a signed in account, the way the Settings page does. */
	const add = async (user: { cookie: string; csrf: string; password: string }, passkey: FakePasskey, name: string) => {
		const asked = await answer(await call("/settings/passkeys/options", { _csrf: user.csrf, password: user.password }, user.cookie));
		return call("/settings/passkeys", { _csrf: user.csrf, id: asked.id, response: await passkey.register(asked.options), name }, user.cookie);
	};
	/** Signs in with nothing but a passkey. */
	const login = async (passkey: FakePasskey, change: { origin?: string } = {}) => {
		const asked = await answer(await call("/login/passkey/options", {}));
		return call("/login/passkey", { id: asked.id, response: await passkey.authenticate(asked.options, change), next: "/hosts" });
	};

	test("browsers offer passkeys only at a name over https, so other controllers say why they have none", async () => {
		expect(passkeySupportFor("https://hop.example").webauthn?.rpId).toBe("hop.example");
		expect(passkeySupportFor("https://hop.example:8443").webauthn?.origins.has("https://hop.example:8443")).toBe(true);
		expect(passkeySupportFor("http://localhost:3000").webauthn?.rpId).toBe("localhost");
		expect(passkeySupportFor("http://hop.lan:3000").reason).toContain("need https");
		expect(passkeySupportFor("https://192.168.1.20").reason).toContain("need a name, not an address");
		expect(passkeySupportFor("http://[fd00::5]:3000").reason).toContain("need a name, not an address");

		config.server.domain = "http://hop.lan:3000";
		try {
			expect((await call("/login/passkey/options", {})).status).toBe(404);
			expect(await (await get(app, "/login")).text()).not.toContain("passkey");
			const user = await signIn(app);
			const settings = await (await get(app, "/settings", user.cookie)).text();
			expect(settings).toContain("Passkeys need https. DOMAIN is http://hop.lan:3000");
			expect(settings).not.toContain('data-passkey="register"');
		} finally {
			config.server.domain = DOMAIN;
		}
	});

	test("adding a passkey takes the password, and the passkey then signs in on its own", async () => {
		const user = await signIn(app);
		const passkey = await FakePasskey.create(DOMAIN);
		expect(await (await get(app, "/settings", user.cookie)).text()).toContain("No passkey yet.");
		expect(await (await get(app, "/login")).text()).toContain('data-passkey="login"');

		// Without the password, a session someone left open cannot add a way in of its own.
		const refused = await call("/settings/passkeys/options", { _csrf: user.csrf, password: "not the password" }, user.cookie);
		expect(refused.status).toBe(403);
		expect((await call("/settings/passkeys/options", { _csrf: "wrong", password: user.password }, user.cookie)).status).toBe(403);
		expect((await call("/settings/passkeys/options", { _csrf: user.csrf, password: user.password })).status).toBe(401);

		const asked = await answer(await call("/settings/passkeys/options", { _csrf: user.csrf, password: user.password }, user.cookie));
		expect(asked.options.rp).toEqual({ id: "hop.example", name: "RabbitHop" });
		expect(asked.options.user.name).toBe(user.username);
		expect(asked.options.attestation).toBe("none");
		const registration = await passkey.register(asked.options);
		const added = await call("/settings/passkeys", { _csrf: user.csrf, id: asked.id, response: registration, name: "  MacBook   Air " }, user.cookie);
		expect(added.status).toBe(200);
		expect(await answer(added)).toEqual({ redirect: "/settings" });
		// The same answer does not count twice.
		expect((await call("/settings/passkeys", { _csrf: user.csrf, id: asked.id, response: registration, name: "again" }, user.cookie)).status).toBe(400);
		const settings = await (await get(app, "/settings", user.cookie)).text();
		expect(settings).toContain("Added the passkey MacBook Air. It signs you in on its own.");
		expect(settings).toContain("MacBook Air");
		expect(await listPasskeys(user.id)).toMatchObject([{ name: "MacBook Air", credentialId: passkey.id, signCount: 1, lastUsedAt: null }]);
		// The device is asked not to make a second one for the same account.
		const again = await answer(await call("/settings/passkeys/options", { _csrf: user.csrf, password: user.password }, user.cookie));
		expect(again.options.excludeCredentials).toEqual([{ type: "public-key", id: passkey.id, transports: ["internal"] }]);

		const asking = await answer(await call("/login/passkey/options", {}));
		expect(asking.options).toMatchObject({ rpId: "hop.example", allowCredentials: [], userVerification: "required" });
		const assertion = await passkey.authenticate(asking.options);
		const signed = await call("/login/passkey", { id: asking.id, response: assertion, next: "/hosts" });
		expect(signed.status).toBe(200);
		expect(await answer(signed)).toEqual({ redirect: "/hosts" });
		const cookie = cookieFrom(signed);
		// A whole session, with no code asked for.
		expect((await findSession(decodeURIComponent(cookie.split("=")[1]!)))!.mfaPending).toBe(false);
		expect((await get(app, "/settings", cookie)).status).toBe(200);
		expect((await listPasskeys(user.id))[0]).toMatchObject({ signCount: 2 });
		expect((await listPasskeys(user.id))[0]!.lastUsedAt).not.toBeNull();
		// Neither does an answer that was used.
		expect((await call("/login/passkey", { id: asking.id, response: assertion, next: "/" })).status).toBe(400);
		// A way back that leaves the site is not followed.
		const off = await answer(await call("/login/passkey/options", {}));
		const away = await call("/login/passkey", { id: off.id, response: await passkey.authenticate(off.options), next: "https://evil.example/" });
		expect(await answer(away)).toEqual({ redirect: "/" });
	});

	test("an answer made for another site, a copied key and an unknown or disabled account do not sign in", async () => {
		const user = await signIn(app);
		const passkey = await FakePasskey.create(DOMAIN);
		expect((await add(user, passkey, "Phone")).status).toBe(200);

		// A page that looks like RabbitHop gets an answer that names its own address.
		const phished = await login(passkey, { origin: "https://hop.example.evil.test" });
		expect(phished.status).toBe(401);
		expect((await answer(phished)).error).toContain("Passkeys only work at https://hop.example");

		expect((await login(passkey)).status).toBe(200);
		// A copy of the key starts counting from where it was copied.
		passkey.counter = 0;
		const copied = await login(passkey);
		expect(copied.status).toBe(401);
		expect((await answer(copied)).error).toContain("older count");

		const stranger = await FakePasskey.create(DOMAIN);
		const unknown = await login(stranger);
		expect(unknown.status).toBe(401);
		expect((await answer(unknown)).error).toBe("This passkey does not belong to an account here.");

		passkey.counter = 100;
		await setDisabled(user.id, true);
		expect((await login(passkey)).status).toBe(401);
		await setDisabled(user.id, false);
		expect((await login(passkey)).status).toBe(200);
	});

	test("a key that does not check its holder is the second step after the password, not a sign in of its own", async () => {
		const user = await signIn(app);
		const other = await signIn(app);
		const key = await FakePasskey.create(DOMAIN, false);
		const added = await add(user, key, "YubiKey");
		expect(added.status).toBe(200);
		expect(await (await get(app, "/settings", user.cookie)).text()).toContain("It did not check who holds it, so it works as the second step");

		const alone = await login(key);
		expect(alone.status).toBe(401);
		expect((await answer(alone)).error).toContain("Sign in with your password and use it as the second step");

		// Nothing to do the second step for.
		expect((await call("/login/2fa/passkey/options", { _csrf: "x" })).status).toBe(401);
		// A signed in session is not waiting for one either.
		expect((await call("/login/2fa/passkey/options", { _csrf: user.csrf }, user.cookie)).status).toBe(401);

		const password = await post(app, "/login", { username: user.username, password: user.password, next: "/alerts" });
		expect(password.status).toBe(303);
		const waiting = cookieFrom(password);
		const page = await (await get(app, "/login/2fa?next=%2Falerts", waiting)).text();
		expect(page).toContain('data-passkey="second"');
		const csrf = /name="_csrf" value="([^"]+)"/.exec(page)![1]!;
		expect((await get(app, "/alerts", waiting)).status).toBe(303);

		expect((await call("/login/2fa/passkey/options", { _csrf: "wrong" }, waiting)).status).toBe(403);
		const asked = await answer(await call("/login/2fa/passkey/options", { _csrf: csrf }, waiting));
		expect(asked.options.allowCredentials).toEqual([{ type: "public-key", id: key.id, transports: ["internal"] }]);
		// The key of someone else does not finish this sign in.
		const theirs = await FakePasskey.create(DOMAIN);
		expect((await add(other, theirs, "Theirs")).status).toBe(200);
		const wrong = await call("/login/2fa/passkey", { _csrf: csrf, id: asked.id, response: await theirs.authenticate(asked.options), next: "/alerts" }, waiting);
		expect(wrong.status).toBe(401);
		expect((await get(app, "/alerts", waiting)).status).toBe(303);

		const second = await answer(await call("/login/2fa/passkey/options", { _csrf: csrf }, waiting));
		const done = await call("/login/2fa/passkey", { _csrf: csrf, id: second.id, response: await key.authenticate(second.options), next: "/alerts" }, waiting);
		expect(done.status).toBe(200);
		expect(await answer(done)).toEqual({ redirect: "/alerts" });
		expect((await get(app, "/alerts", waiting)).status).toBe(200);

		// An account without a passkey is only asked for its code.
		const plain = cookieFrom(await post(app, "/login", { username: other.username, password: other.password, next: "/" }));
		expect(await (await get(app, "/login/2fa", plain)).text()).toContain('data-passkey="second"');
		const none = await signIn(app);
		const noneWaiting = cookieFrom(await post(app, "/login", { username: none.username, password: none.password, next: "/" }));
		expect(await (await get(app, "/login/2fa", noneWaiting)).text()).not.toContain("data-passkey");
	});

	test("a removed passkey stops signing in, and a reset link removes them all", async () => {
		const admin = await signIn(app);
		const user = await signIn(app);
		const first = await FakePasskey.create(DOMAIN);
		const second = await FakePasskey.create(DOMAIN);
		expect((await add(user, first, "Laptop")).status).toBe(200);
		expect((await add(user, second, "Phone")).status).toBe(200);
		const [laptop] = await listPasskeys(user.id);

		// Only its owner removes it.
		expect((await post(app, `/settings/passkeys/${laptop!.id}/delete`, { _csrf: admin.csrf }, admin.cookie)).status).toBe(303);
		expect(await listPasskeys(user.id)).toHaveLength(2);
		expect((await post(app, `/settings/passkeys/${laptop!.id}/delete`, { _csrf: user.csrf }, user.cookie)).status).toBe(303);
		expect((await listPasskeys(user.id)).map((p) => p.name)).toEqual(["Phone"]);
		expect((await login(first)).status).toBe(401);
		expect((await login(second)).status).toBe(200);

		await createInvite(user.id, "reset", admin.id);
		expect(await listPasskeys(user.id)).toEqual([]);
		expect((await login(second)).status).toBe(401);
	});
});
