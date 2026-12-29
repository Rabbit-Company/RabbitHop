import type { Web } from "@rabbit-company/web";
import { WebAuthnError, type AuthenticationResponseJSON, type RegistrationResponseJSON, type Transport } from "@rabbit-company/webauthn";
import { checkCsrf, clientIp, currentAuth, formData, NO_STORE, redirect, safeNext, type Auth } from "../../auth.ts";
import { config } from "../../config.ts";
import { audit } from "../../db/audit.ts";
import { addPasskey, deletePasskey, findPasskey, listPasskeys, MAX_PASSKEYS, usedPasskey, type Passkey } from "../../db/passkeys.ts";
import { completeMfa, createSession, getUser, passwordHash } from "../../db/users.ts";
import { keepChallenge, takeChallenge } from "../../lib/challenges.ts";
import { sessionCookie } from "../../lib/cookies.ts";
import { safeEqual, verifyPassword } from "../../lib/crypto.ts";
import { passkeySupport, userHandle, userHandleText } from "../../passkeys.ts";
import type { AppContext, AppState } from "../../types.ts";
import { flash, intParam, requireAuth } from "./common.ts";

function json(data: unknown, status = 200, cookies: string[] = []): Response {
	const headers = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": NO_STORE });
	for (const cookie of cookies) headers.append("Set-Cookie", cookie);
	return new Response(JSON.stringify(data), { status, headers });
}

const refuse = (status: number, error: string) => json({ error }, status);

async function body(ctx: AppContext): Promise<Record<string, unknown>> {
	try {
		const value = await ctx.req.json();
		return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

const csrfOk = (auth: Auth, token: unknown) => typeof token === "string" && token.length > 0 && safeEqual(token, auth.session.csrf);

const descriptors = (list: Passkey[]) => list.map((p) => ({ id: p.credentialId, transports: p.transports as Transport[] }));

/** What to say when a passkey's answer does not hold up. The reasons are few and people can act on only some of them. */
function explain(err: unknown): string {
	if (!(err instanceof WebAuthnError)) throw err;
	if (err.code === "user-not-verified") {
		return "This key did not check who you are with a PIN, fingerprint or face. Sign in with your password and use it as the second step.";
	}
	if (err.code === "origin-mismatch" || err.code === "rp-mismatch") return `Passkeys only work at ${config.server.domain}. Open RabbitHop there.`;
	if (err.code === "counter-regressed") return "This key answered with an older count than last time, as a copy of it would. It was not accepted.";
	if (err.code === "unsupported-algorithm") return "This key signs in a way RabbitHop does not read.";
	return "The passkey could not be checked. Try again.";
}

/**
 * Passkeys: a sign in of their own, where the device checks who is holding it, a second step after the password in
 * place of the authenticator code, and adding and removing them under Settings.
 */
export function passkeyRoutes(app: Web<AppState>): void {
	const meta = (ctx: AppContext) => ({ ip: clientIp(ctx), userAgent: ctx.req.headers.get("User-Agent") });

	app.post("/login/passkey/options", async () => {
		const { webauthn, reason } = passkeySupport();
		if (!webauthn) return refuse(404, reason);
		// No account is named, so the browser offers the passkeys it holds for this site. The device has to check its holder,
		// because this one step stands in for both the password and the code.
		const { options, challenge } = webauthn.authenticationOptions({ userVerification: "required" });
		return json({ id: keepChallenge("login", challenge, null), options });
	});

	app.post("/login/passkey", async (ctx) => {
		const { webauthn, reason } = passkeySupport();
		if (!webauthn) return refuse(404, reason);
		const input = await body(ctx);
		const pending = takeChallenge(input.id, "login");
		if (!pending) return refuse(400, "This sign in took too long. Try again.");
		const response = input.response as AuthenticationResponseJSON | undefined;
		const passkey = typeof response?.id === "string" ? await findPasskey(response.id) : null;
		const user = passkey ? await getUser(passkey.userId) : null;
		if (!passkey || !user || user.disabled || user.pending) {
			await audit({ userId: user?.id ?? null, action: "login.passkey", ok: false, ip: clientIp(ctx) });
			return refuse(401, "This passkey does not belong to an account here.");
		}
		let result;
		try {
			result = await webauthn.verifyAuthentication(response!, {
				challenge: pending.challenge,
				credential: { id: passkey.credentialId, publicKey: passkey.publicKey, signCount: passkey.signCount },
				userVerification: "required",
				userHandle: userHandleText(user.id),
			});
		} catch (err) {
			const message = explain(err);
			await audit({ userId: user.id, action: "login.passkey", target: passkey.name, ok: false, detail: (err as WebAuthnError).code, ip: clientIp(ctx) });
			return refuse(401, message);
		}
		await usedPasskey(passkey.id, result.signCount, result.backedUp);
		const token = await createSession(user.id, meta(ctx));
		await completeMfa(token);
		await audit({ userId: user.id, action: "login", detail: `passkey ${passkey.name}`, ip: clientIp(ctx) });
		return json({ redirect: safeNext(typeof input.next === "string" ? input.next : null) }, 200, [sessionCookie(token, config.auth.sessionDays * 86_400)]);
	});

	/** The session that has its password right and waits for the second step. */
	const waiting = async (ctx: AppContext, token: unknown): Promise<Auth | Response> => {
		const auth = await currentAuth(ctx, { allowMfaPending: true });
		if (!auth || !auth.session.mfaPending) return refuse(401, "Sign in with your password first.");
		if (!csrfOk(auth, token)) return refuse(403, "This page expired. Reload it and try again.");
		return auth;
	};

	app.post("/login/2fa/passkey/options", async (ctx) => {
		const { webauthn, reason } = passkeySupport();
		if (!webauthn) return refuse(404, reason);
		const auth = await waiting(ctx, (await body(ctx))._csrf);
		if (auth instanceof Response) return auth;
		const list = await listPasskeys(auth.user.id);
		if (list.length === 0) return refuse(400, "This account has no passkey. Enter the code from your authenticator app.");
		// The password was right already, so a key that only proves it is there is enough.
		const { options, challenge } = webauthn.authenticationOptions({ allowCredentials: descriptors(list), userVerification: "discouraged" });
		return json({ id: keepChallenge("second", challenge, auth.user.id), options });
	});

	app.post("/login/2fa/passkey", async (ctx) => {
		const { webauthn, reason } = passkeySupport();
		if (!webauthn) return refuse(404, reason);
		const input = await body(ctx);
		const auth = await waiting(ctx, input._csrf);
		if (auth instanceof Response) return auth;
		const pending = takeChallenge(input.id, "second");
		if (!pending || pending.userId !== auth.user.id) return refuse(400, "This sign in took too long. Try again.");
		const response = input.response as AuthenticationResponseJSON | undefined;
		const passkey = typeof response?.id === "string" ? await findPasskey(response.id) : null;
		if (!passkey || passkey.userId !== auth.user.id) {
			await audit({ userId: auth.user.id, action: "login.passkey", ok: false, ip: clientIp(ctx) });
			return refuse(401, "This passkey does not belong to your account.");
		}
		let result;
		try {
			result = await webauthn.verifyAuthentication(response!, {
				challenge: pending.challenge,
				credential: { id: passkey.credentialId, publicKey: passkey.publicKey, signCount: passkey.signCount },
				userVerification: "discouraged",
				userHandle: userHandleText(auth.user.id),
			});
		} catch (err) {
			const message = explain(err);
			await audit({ userId: auth.user.id, action: "login.passkey", target: passkey.name, ok: false, detail: (err as WebAuthnError).code, ip: clientIp(ctx) });
			return refuse(401, message);
		}
		await usedPasskey(passkey.id, result.signCount, result.backedUp);
		await completeMfa(auth.token);
		await audit({ userId: auth.user.id, action: "login", detail: `password and passkey ${passkey.name}`, ip: clientIp(ctx) });
		return json({ redirect: safeNext(typeof input.next === "string" ? input.next : null) }, 200, [sessionCookie(auth.token, config.auth.sessionDays * 86_400)]);
	});

	/** The signed in account behind a request from the Settings page. */
	const signedIn = async (ctx: AppContext, token: unknown): Promise<Auth | Response> => {
		const auth = await currentAuth(ctx);
		if (!auth) return refuse(401, "You are signed out. Reload the page and sign in.");
		if (!csrfOk(auth, token)) return refuse(403, "This page expired. Reload it and try again.");
		return auth;
	};

	app.post("/settings/passkeys/options", async (ctx) => {
		const { webauthn, reason } = passkeySupport();
		if (!webauthn) return refuse(404, reason);
		const input = await body(ctx);
		const auth = await signedIn(ctx, input._csrf);
		if (auth instanceof Response) return auth;
		// A passkey signs in without the password from then on, so adding one takes the password, like a new authenticator does.
		const hash = await passwordHash(auth.user.id);
		if (!hash || !(await verifyPassword(typeof input.password === "string" ? input.password : "", hash))) {
			await audit({ userId: auth.user.id, action: "account.passkey.add", ok: false, ip: clientIp(ctx) });
			return refuse(403, "The current password is wrong. No passkey was added.");
		}
		const list = await listPasskeys(auth.user.id);
		if (list.length >= MAX_PASSKEYS) return refuse(400, `An account holds at most ${MAX_PASSKEYS} passkeys. Remove one first.`);
		const { options, challenge } = webauthn.registrationOptions({
			user: { id: userHandle(auth.user.id), name: auth.user.username },
			excludeCredentials: descriptors(list),
			// Kept on the device where it can be, so it signs in without a username. A plain security key still works as the second step.
			residentKey: "preferred",
			userVerification: "preferred",
		});
		return json({ id: keepChallenge("register", challenge, auth.user.id), options });
	});

	app.post("/settings/passkeys", async (ctx) => {
		const { webauthn, reason } = passkeySupport();
		if (!webauthn) return refuse(404, reason);
		const input = await body(ctx);
		const auth = await signedIn(ctx, input._csrf);
		if (auth instanceof Response) return auth;
		const pending = takeChallenge(input.id, "register");
		if (!pending || pending.userId !== auth.user.id) return refuse(400, "Adding the passkey took too long. Try again.");
		const name = (typeof input.name === "string" ? input.name : "").replace(/\s+/g, " ").trim().slice(0, 60) || "Passkey";
		let credential;
		try {
			credential = await webauthn.verifyRegistration(input.response as RegistrationResponseJSON, { challenge: pending.challenge });
		} catch (err) {
			return refuse(400, explain(err));
		}
		if ((await listPasskeys(auth.user.id)).length >= MAX_PASSKEYS) return refuse(400, `An account holds at most ${MAX_PASSKEYS} passkeys. Remove one first.`);
		const id = await addPasskey({
			userId: auth.user.id,
			credentialId: credential.id,
			publicKey: credential.publicKey,
			signCount: credential.signCount,
			transports: credential.transports,
			name,
			backedUp: credential.backedUp,
		});
		if (id === null) return refuse(400, "This passkey is already added.");
		await audit({ userId: auth.user.id, action: "account.passkey.add", target: name, ip: clientIp(ctx) });
		flash(auth, {
			kind: "ok",
			text: credential.userVerified
				? `Added the passkey ${name}. It signs you in on its own.`
				: `Added ${name}. It did not check who holds it, so it works as the second step after your password.`,
		});
		return json({ redirect: "/settings" });
	});

	app.post("/settings/passkeys/:pid/delete", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const name = await deletePasskey(auth.user.id, intParam(ctx.params.pid));
		if (name === null) flash(auth, { kind: "error", text: "That passkey was already removed." });
		else {
			await audit({ userId: auth.user.id, action: "account.passkey.remove", target: name, ip: clientIp(ctx) });
			flash(auth, { kind: "ok", text: `Removed the passkey ${name}. It no longer signs in.` });
		}
		return redirect("/settings");
	});
}
