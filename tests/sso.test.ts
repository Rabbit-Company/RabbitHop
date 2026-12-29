import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { config } from "../src/controller/config.ts";
import { sql } from "../src/controller/db/index.ts";
import { getSsoProvider, identityOf } from "../src/controller/db/sso.ts";
import { createInvite, createInvitedUser, findSession, getUser, listSessions, setDisabled } from "../src/controller/db/users.ts";
import { forgetSso } from "../src/controller/sso.ts";
import { FakeOidc, type ProviderUser } from "./fake-oidc.ts";
import { cookieFrom, form, get, post, signIn, testApp, type SignedIn } from "./helpers.ts";

const DOMAIN = "https://hop.example";

describe("single sign-on", () => {
	const { app } = testApp();
	const before = config.server.domain;
	let provider: FakeOidc;
	let admin: SignedIn;

	/** A browser's cookie jar, as far as these flows need one. */
	const jar = (response: Response, earlier = "") => {
		const cookies = new Map(
			earlier
				.split("; ")
				.filter((c) => c.includes("="))
				.map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)] as const),
		);
		for (const header of response.headers.getSetCookie()) {
			const pair = header.split(";")[0]!;
			const name = pair.slice(0, pair.indexOf("="));
			const value = pair.slice(pair.indexOf("=") + 1);
			if (value === "" || /Max-Age=0/i.test(header)) cookies.delete(name);
			else cookies.set(name, value);
		}
		return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
	};
	const visit = (path: string, cookie = "") =>
		app.handle(new Request(path.startsWith("http") ? path : `${DOMAIN}${path}`, { headers: cookie ? { Cookie: cookie } : {} }));
	const settings = (fields: Record<string, string>) =>
		post(
			app,
			"/accounts/sso",
			{ _csrf: admin.csrf, label: "Test ID", issuer: provider.issuer, client_id: provider.clientId, enabled: "1", ...fields },
			admin.cookie,
		);
	/** A whole login at the provider: from the start address to the page the controller answers the way back with. */
	const through = async (start: string, who: ProviderUser, cookie = "") => {
		const begun = await visit(start, cookie);
		const location = begun.headers.get("Location") ?? "";
		if (!location.startsWith(provider.issuer)) throw new Error(`The login did not go to the provider but to ${location || begun.status}`);
		// The way back is a visit from another site: the browser brings the login cookie, not the session cookie.
		const carried = jar(begun);
		return { response: await visit(provider.approve(location, who), carried), location, carried };
	};
	const sessionOf = async (response: Response) => findSession(decodeURIComponent(cookieFrom(response).split("=")[1]!));
	/** Links a signed in account the way its Settings page does. */
	const link = async (user: SignedIn, who: ProviderUser) => {
		const hop = await (await post(app, "/settings/sso/link", { _csrf: user.csrf, current: user.password }, user.cookie)).text();
		const start = /url=(\/login\/sso\?link=[A-Za-z0-9_-]+)"/.exec(hop)?.[1];
		if (!start) throw new Error("No link ticket on the page");
		return { start, ...(await through(start, who, user.cookie)) };
	};

	beforeAll(async () => {
		config.server.domain = DOMAIN;
		provider = await FakeOidc.start();
		admin = await signIn(app);
		await sql`DELETE FROM sso_provider`;
		forgetSso();
	});
	afterAll(async () => {
		config.server.domain = before;
		await sql`DELETE FROM sso_provider`;
		forgetSso();
		provider.stop();
	});

	test("an admin sets the provider up, and settings that cannot work are not saved", async () => {
		const viewer = await signIn(app, { role: "viewer" });
		expect((await get(app, "/accounts/sso", viewer.cookie)).status).toBe(403);
		const page = await (await get(app, "/accounts/sso", admin.cookie)).text();
		expect(page).toContain("https://hop.example/login/sso/callback");
		expect(page).toContain("https://hop.example/login/sso/logout");
		expect(await (await get(app, "/login")).text()).not.toContain("Continue with");
		expect((await visit("/login/sso")).headers.get("Location")).toBe("/login");

		// A provider has to be reached over https, and it has to be one.
		const plain = await settings({ issuer: "http://id.example.com", client_secret: provider.clientSecret });
		expect(plain.status).toBe(400);
		expect(await plain.text()).toContain("Not saved.");
		const nothing = await settings({ issuer: `${provider.issuer}/nothing-here`, client_secret: provider.clientSecret });
		expect(nothing.status).toBe(400);
		expect(await getSsoProvider()).toBeNull();
		expect((await settings({ label: " ", client_secret: provider.clientSecret })).status).toBe(400);

		expect((await settings({ client_secret: provider.clientSecret })).status).toBe(303);
		expect(await getSsoProvider()).toMatchObject({
			issuer: provider.issuer,
			clientId: provider.clientId,
			clientSecret: provider.clientSecret,
			label: "Test ID",
			enabled: true,
		});
		const [stored] = await sql`SELECT client_secret FROM sso_provider`;
		expect(stored.client_secret).not.toContain(provider.clientSecret);
		expect(await (await get(app, "/accounts/sso", admin.cookie)).text()).not.toContain(provider.clientSecret);
		// An empty secret keeps the stored one.
		expect((await settings({ label: "Test ID 2" })).status).toBe(303);
		expect(await getSsoProvider()).toMatchObject({ label: "Test ID 2", clientSecret: provider.clientSecret });
		expect((await settings({})).status).toBe(303);
		expect(await (await get(app, "/login?next=%2Fhosts")).text()).toContain('<a class="button" href="/login/sso?next=%2Fhosts">Continue with Test ID</a>');
	});

	test("signing in at the provider opens no account by itself", async () => {
		const begun = await visit("/login/sso?next=/hosts");
		const asked = new URL(begun.headers.get("Location")!);
		expect(asked.origin + asked.pathname).toBe(`${provider.issuer}/authorize`);
		expect(asked.searchParams.get("redirect_uri")).toBe("https://hop.example/login/sso/callback");
		expect(asked.searchParams.get("code_challenge_method")).toBe("S256");
		expect(asked.searchParams.get("scope")).toContain("openid");
		expect(asked.searchParams.get("state")).toBeTruthy();
		expect(asked.searchParams.get("nonce")).toBeTruthy();
		expect(begun.headers.getSetCookie().join("\n")).toMatch(/__Host-rh_sso=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax; Secure/);

		const { response } = await through("/login/sso", { sub: "stranger", email: "stranger@example.com" });
		expect(response.status).toBe(403);
		expect(await response.text()).toContain("No account here signs in with stranger@example.com.");
		expect(response.headers.getSetCookie().some((c) => c.startsWith("dm_session="))).toBe(false);
		// An address alone is nobody: an account with that name is not opened by it.
		const { response: named } = await through("/login/sso", { sub: "someone-else", email: admin.username });
		expect(named.status).toBe(403);
	});

	test("an account linked under Settings signs in at the provider, with the password asked for first", async () => {
		const user = await signIn(app);
		const page = await (await get(app, "/settings", user.cookie)).text();
		expect(page).toContain("Link Test ID");
		const wrong = await post(app, "/settings/sso/link", { _csrf: user.csrf, current: "not it" }, user.cookie);
		expect(wrong.status).toBe(303);
		expect(await (await get(app, "/settings", user.cookie)).text()).toContain("The current password is wrong. Nothing was linked.");

		const linked = await link(user, { sub: "ana-1", email: "ana@example.com" });
		// The way back does not carry the session cookie, so the page sends the browser on by itself.
		expect(linked.response.status).toBe(200);
		expect(await linked.response.text()).toContain('<meta http-equiv="refresh" content="0;url=/settings" />');
		expect(await identityOf(user.id)).toMatchObject({ issuer: provider.issuer, subject: "ana-1", email: "ana@example.com" });
		const after = await (await get(app, "/settings", user.cookie)).text();
		expect(after).toContain("Linked to ana@example.com. You can sign in with it from now on.");
		expect(after).toContain("Linked to <strong>ana@example.com</strong>");
		// A ticket starts one login.
		expect((await visit(linked.start, user.cookie)).headers.get("Location")).toBe("/settings");

		const { response } = await through("/login/sso?next=/hosts", { sub: "ana-1", email: "ana@example.com", sid: "provider-session-1" });
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('<meta http-equiv="refresh" content="0;url=/hosts" />');
		const session = await sessionOf(response);
		expect(session).toMatchObject({ userId: user.id, mfaPending: false });
		expect((await get(app, "/settings", cookieFrom(response))).status).toBe(200);
		// The client proved itself to the provider and the login was bound to this browser.
		expect(provider.lastToken!.body.get("code_verifier")).toBeTruthy();

		// The same person cannot be two accounts.
		const second = await signIn(app);
		await link(second, { sub: "ana-1", email: "ana@example.com" });
		expect(await identityOf(second.id)).toBeNull();
		expect(await (await get(app, "/settings", second.cookie)).text()).toContain(
			"ana@example.com already signs in to another account here. Nothing was linked.",
		);
	});

	test("a login cannot be steered into linking, and a way back that was not asked for is refused", async () => {
		const user = await signIn(app);
		const [session] = await listSessions(user.id);
		// Asking for the way back that linking uses does not start one.
		expect((await visit(`/login/sso?next=/login/sso/link/${session!.id}`, user.cookie)).headers.get("Location")).toBe("/login");
		expect(
			(
				await visit(`/login/sso?iss=${encodeURIComponent(provider.issuer)}&target_link_uri=${encodeURIComponent(`${DOMAIN}/login/sso/link/${session!.id}`)}`)
			).headers.get("Location"),
		).toBe("/login");
		expect((await visit("/login/sso?link=made-up", user.cookie)).headers.get("Location")).toBe("/settings");
		expect(await identityOf(user.id)).toBeNull();

		const begun = await visit("/login/sso");
		const location = begun.headers.get("Location")!;
		// Another browser, without the login cookie, cannot finish it.
		const stolen = await visit(provider.approve(location, { sub: "ana-1" }));
		expect(stolen.status).toBe(400);
		// Neither can an answer to a login that was not started.
		const forged = new URL(provider.approve(location, { sub: "ana-1" }));
		forged.searchParams.set("state", "made-up");
		expect((await visit(forged.href, jar(begun))).status).toBe(400);
		const declined = await visit(provider.deny(location), jar(await visit("/login/sso")));
		expect(declined.status).toBe(400);
	});

	test("declining at the provider says so", async () => {
		const begun = await visit("/login/sso");
		const declined = await visit(provider.deny(begun.headers.get("Location")!), jar(begun));
		expect(declined.status).toBe(400);
		expect(await declined.text()).toContain("The sign in was cancelled at the provider.");
	});

	test("an invite can be accepted at the provider, and that account has no password here", async () => {
		const invited = await createInvitedUser({ username: `invited${Date.now()}`, role: "operator", allHosts: true, hostIds: [] });
		const { token } = await createInvite(invited.id, "invite", admin.id);
		expect((await getUser(invited.id))!.pending).toBe(true);
		const page = await (await get(app, `/invite/${token}`)).text();
		expect(page).toContain(`<a class="button" href="/invite/${token}/sso">Continue with Test ID</a>`);

		// Someone who is another account already cannot take the invite.
		const taken = await through(`/invite/${token}/sso`, { sub: "ana-1", email: "ana@example.com" });
		expect(taken.response.status).toBe(409);
		expect((await getUser(invited.id))!.pending).toBe(true);

		const { response } = await through(`/invite/${token}/sso`, { sub: "bor-1", email: "bor@example.com" });
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('<meta http-equiv="refresh" content="0;url=/" />');
		expect(await sessionOf(response)).toMatchObject({ userId: invited.id, mfaPending: false });
		expect(await getUser(invited.id)).toMatchObject({ pending: false, hasPassword: false, role: "operator" });
		// The link is used up, and there is no password to guess.
		expect((await get(app, `/invite/${token}`)).status).toBe(404);
		expect((await through(`/invite/${token}/sso`, { sub: "cene-1" }).catch(() => null))?.response.status ?? 404).toBe(404);
		expect((await post(app, "/login", { username: invited.username, password: "", next: "/" })).status).toBe(401);

		const cookie = cookieFrom(response);
		const csrf = (await sessionOf(response))!.csrf;
		const own = await (await get(app, "/settings", cookie)).text();
		expect(own).toContain("This account was set up with single sign-on and has no password or authenticator here.");
		expect(own).toContain("It is this account's only way in, so it cannot be unlinked here.");
		expect(own).not.toContain('action="/settings/password"');
		expect((await post(app, "/settings/sso/unlink", { _csrf: csrf }, cookie)).status).toBe(303);
		expect(await identityOf(invited.id)).not.toBeNull();
		expect(await (await get(app, "/accounts", admin.cookie)).text()).toContain("single sign-on");

		// A reset link sets a password. It is not accepted at the provider, and it unlinks the account.
		const reset = await createInvite(invited.id, "reset", admin.id);
		expect(await identityOf(invited.id)).toBeNull();
		expect((await visit(`/invite/${reset.token}/sso`)).status).toBe(404);
		expect(await (await get(app, `/invite/${reset.token}`)).text()).not.toContain("Continue with");
		expect((await through("/login/sso", { sub: "bor-1" })).response.status).toBe(403);
	});

	test("the provider ends the sessions it opened, and only those", async () => {
		const user = await signIn(app);
		await link(user, { sub: "dana-1", email: "dana@example.com" });
		const first = cookieFrom((await through("/login/sso", { sub: "dana-1", sid: "sid-a" })).response);
		const second = cookieFrom((await through("/login/sso", { sub: "dana-1", sid: "sid-b" })).response);
		const logout = (token: string) =>
			app.handle(
				new Request(`${DOMAIN}/login/sso/logout`, {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
					body: form({ logout_token: token }),
				}),
			);

		// A token from anyone else ends nothing.
		expect((await logout("not.a.token")).status).toBe(400);
		const one = await provider.logoutToken({ sid: "sid-a" });
		expect((await logout(one)).ok).toBe(true);
		expect((await get(app, "/settings", first)).status).toBe(303);
		expect((await get(app, "/settings", second)).status).toBe(200);
		expect((await get(app, "/settings", user.cookie)).status).toBe(200);
		// Each token counts once.
		expect((await logout(one)).status).toBe(400);

		expect((await logout(await provider.logoutToken({ sub: "dana-1" }))).ok).toBe(true);
		expect((await get(app, "/settings", second)).status).toBe(303);
		// The session that signed in with the password is not the provider's to end.
		expect((await get(app, "/settings", user.cookie)).status).toBe(200);
	});

	test("unlinking, a disabled account and a provider that is turned off all close the door", async () => {
		const user = await signIn(app);
		await link(user, { sub: "eva-1", email: "eva@example.com" });
		const viaProvider = cookieFrom((await through("/login/sso", { sub: "eva-1" })).response);

		await setDisabled(user.id, true);
		expect((await through("/login/sso", { sub: "eva-1" })).response.status).toBe(403);
		await setDisabled(user.id, false);
		expect((await through("/login/sso", { sub: "eva-1" })).response.status).toBe(200);

		expect((await post(app, "/settings/sso/unlink", { _csrf: user.csrf }, user.cookie)).status).toBe(303);
		expect(await identityOf(user.id)).toBeNull();
		// The sessions the provider opened end with the link. The one that asked stays.
		expect((await get(app, "/settings", viaProvider)).status).toBe(303);
		expect((await get(app, "/settings", user.cookie)).status).toBe(200);
		expect((await through("/login/sso", { sub: "eva-1" })).response.status).toBe(403);

		await link(user, { sub: "eva-1", email: "eva@example.com" });
		expect((await settings({ enabled: "" })).status).toBe(303);
		expect((await visit("/login/sso")).headers.get("Location")).toBe("/login");
		expect(await (await get(app, "/login")).text()).not.toContain("Continue with");
		expect(await (await get(app, "/settings", user.cookie)).text()).toContain("The provider is off right now.");
		expect((await post(app, "/accounts/sso/remove", { _csrf: admin.csrf }, admin.cookie)).status).toBe(303);
		expect(await getSsoProvider()).toBeNull();
		// The link stays, for when the provider is set up again.
		expect(await identityOf(user.id)).not.toBeNull();
	});
});
