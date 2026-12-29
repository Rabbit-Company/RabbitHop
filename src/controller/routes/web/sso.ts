import type { Web } from "@rabbit-company/web";
import { createOidcHandlers, OidcError, type OidcIdentity } from "@rabbit-company/oidc";
import { checkCsrf, clientIp, field, formData, page, redirect } from "../../auth.ts";
import { config } from "../../config.ts";
import { audit } from "../../db/audit.ts";
import {
	deleteSsoProvider,
	endSsoSessions,
	findIdentity,
	getSsoProvider,
	identityOf,
	linkedUsers,
	linkIdentity,
	saveSsoProvider,
	SSO_AUTH_METHODS,
	unlinkIdentity,
	type SsoAuthMethod,
	type SsoProvider,
} from "../../db/sso.ts";
import { acceptInviteWithIdentity, completeMfa, createSession, findInvite, findSessionById, getUser, passwordHash } from "../../db/users.ts";
import type { Hub } from "../../hub.ts";
import { sessionCookie } from "../../lib/cookies.ts";
import { hashToken, verifyPassword } from "../../lib/crypto.ts";
import { setFlash } from "../../lib/flash.ts";
import { shell } from "../../ssr/layout.ts";
import { inviteGonePage } from "../../ssr/pages/accounts.ts";
import { hopPage, ssoErrorPage, ssoSettingsPage, toFormValues, type SsoFormValues } from "../../ssr/pages/sso.ts";
import {
	activeSso,
	buildSsoClient,
	forgetSso,
	keepLinkTicket,
	logoutUri,
	redirectUri,
	SSO_CALLBACK,
	SSO_INTENT,
	SSO_LOGOUT,
	ssoCookieSecret,
	takeLinkTicket,
} from "../../sso.ts";
import type { AppContext, AppState } from "../../types.ts";
import { closeBrowserSession } from "../api/agent.ts";
import { flash, needsSetup, popFlash, requireAuth, treeHosts } from "./common.ts";

const LINK = `${SSO_INTENT}link/`;
const INVITE = `${SSO_INTENT}invite/`;

/** How an identity reads in the audit log and to its owner: the address when the provider gave one, else its id there. */
const named = (identity: OidcIdentity) => identity.email ?? identity.preferredUsername ?? identity.subject;

/**
 * Single sign-on with one OpenID Connect provider. It never makes accounts: a login at the provider opens the account
 * that was linked to it, by its owner under Settings or by opening an invite.
 */
export function ssoRoutes(app: Web<AppState>, hub: Hub): void {
	const meta = (ctx: AppContext, identity: OidcIdentity) => ({
		ip: clientIp(ctx),
		userAgent: ctx.req.headers.get("User-Agent"),
		// Marks the session as one the provider opened, with the provider's own id for it when it gave one.
		ssoSid: identity.sessionId ?? "",
	});
	const signedIn = (token: string, to: string) => page(hopPage(to), 200, [sessionCookie(token, config.auth.sessionDays * 86_400)]);

	const handlers = createOidcHandlers<AppContext>({
		client: async () => (await activeSso())?.client ?? null,
		secret: ssoCookieSecret(),
		cookieName: "rh_sso",
		returnToParam: "next",
		onLogin: async ({ identity, returnTo }, _request, ctx) => {
			const who = { issuer: identity.issuer, subject: identity.subject, email: identity.email };
			if (returnTo.startsWith(LINK)) {
				// The session that asked for the link is named in the sealed cookie. Its own cookie is not sent on a visit from the provider.
				const sessionId = returnTo.slice(LINK.length);
				const session = await findSessionById(sessionId);
				const user = session ? await getUser(session.userId) : null;
				if (!session || !user || user.disabled) return page(ssoErrorPage("You were signed out in the meantime. Sign in and link the account again."), 400);
				if (await linkIdentity(user.id, who)) {
					await audit({ userId: user.id, action: "account.sso.link", target: named(identity), ip: clientIp(ctx) });
					setFlash(sessionId, { kind: "ok", text: `Linked to ${named(identity)}. You can sign in with it from now on.` });
				} else {
					await audit({ userId: user.id, action: "account.sso.link", target: named(identity), ok: false, ip: clientIp(ctx) });
					setFlash(sessionId, { kind: "error", text: `${named(identity)} already signs in to another account here. Nothing was linked.` });
				}
				return page(hopPage("/settings", "Back to your settings."));
			}
			if (returnTo.startsWith(INVITE)) {
				const accepted = await acceptInviteWithIdentity(returnTo.slice(INVITE.length), who);
				if (accepted === null) return page(inviteGonePage(), 404);
				if (accepted === "taken") {
					return page(
						ssoErrorPage(`${named(identity)} already signs in to another account here. Sign in with it, or ask the admin which account is yours.`),
						409,
					);
				}
				const token = await createSession(accepted, meta(ctx, identity));
				await completeMfa(token);
				await audit({ userId: accepted, action: "account.invite.accept", target: named(identity), detail: "single sign-on", ip: clientIp(ctx) });
				return signedIn(token, "/");
			}
			const linked = await findIdentity(identity.issuer, identity.subject);
			const user = linked ? await getUser(linked.userId) : null;
			if (!user || user.disabled) {
				await audit({ userId: user?.id ?? null, action: "login.sso", target: named(identity).slice(0, 120), ok: false, ip: clientIp(ctx) });
				return page(
					ssoErrorPage(
						`No account here signs in with ${named(identity)}. Sign in with your password and link it under Settings, or ask an admin for an invite.`,
					),
					403,
				);
			}
			const token = await createSession(user.id, meta(ctx, identity));
			await completeMfa(token);
			await audit({ userId: user.id, action: "login", detail: `single sign-on as ${named(identity)}`.slice(0, 200), ip: clientIp(ctx) });
			return signedIn(token, returnTo);
		},
		onError: (error) => {
			const cancelled = error.code === "provider_error" && error.providerError === "access_denied";
			return page(ssoErrorPage(cancelled ? "The sign in was cancelled at the provider." : error.message), 400);
		},
		onLogout: async (logout, _request, ctx) => {
			const ended = await endSsoSessions(logout);
			for (const csrf of ended) closeBrowserSession(csrf);
			if (ended.length > 0) {
				await audit({
					userId: null,
					action: "logout.sso",
					target: (logout.subject ?? logout.sessionId ?? "").slice(0, 120),
					detail: `${ended.length} session(s) ended`,
					ip: clientIp(ctx),
				});
			}
		},
	});

	/** Starts a login whose way back is set here, not by whoever made the request. */
	const start = (ctx: AppContext, next: string) => {
		const url = new URL("/login/sso", ctx.req.url);
		url.searchParams.set("next", next);
		return handlers.login(new Request(url, { headers: ctx.req.headers }), ctx);
	};

	app.get("/login/sso", async (ctx) => {
		if (await needsSetup()) return redirect("/setup");
		if (!(await activeSso())) return redirect("/login");
		const url = new URL(ctx.req.url);
		const session = takeLinkTicket(url.searchParams.get("link"));
		if (session !== null) return start(ctx, `${LINK}${session}`);
		if (url.searchParams.has("link")) return redirect("/settings");
		// Linking and invites are only ever started above and below. A request that names their way back is not one of them.
		const inside = (value: string | null) => {
			if (value === null) return false;
			try {
				return new URL(value, config.server.domain).pathname.startsWith(SSO_INTENT);
			} catch {
				return true;
			}
		};
		if (inside(url.searchParams.get("next")) || inside(url.searchParams.get("target_link_uri"))) return redirect("/login");
		return handlers.login(ctx.req, ctx);
	});

	app.get(SSO_CALLBACK, (ctx) => handlers.callback(ctx.req, ctx));
	app.post(SSO_LOGOUT, (ctx) => handlers.logout(ctx.req, ctx));

	app.get("/invite/:token/sso", async (ctx) => {
		const token = ctx.params.token ?? "";
		const invite = await findInvite(token);
		// A reset link sets a new password. Only a first invite can choose the provider in its place.
		if (!invite || invite.kind !== "invite" || !/^[A-Za-z0-9_-]+$/.test(token)) return page(inviteGonePage(), 404);
		if (!(await activeSso())) return redirect(`/invite/${token}`);
		return start(ctx, `${INVITE}${token}`);
	});

	app.post("/settings/sso/link", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const back = (text: string) => {
			flash(auth, { kind: "error", text });
			return redirect("/settings");
		};
		const active = await activeSso();
		if (!active) return back("Single sign-on is not set up.");
		// A linked sign in opens the account without its password from then on, so linking takes the password.
		const hash = await passwordHash(auth.user.id);
		if (!hash || !(await verifyPassword(field(form, "current"), hash))) {
			await audit({ userId: auth.user.id, action: "account.sso.link", ok: false, ip: clientIp(ctx) });
			return back("The current password is wrong. Nothing was linked.");
		}
		return page(hopPage(`/login/sso?link=${keepLinkTicket(hashToken(auth.token))}`, `Taking you to ${active.provider.label}.`));
	});

	app.post("/settings/sso/unlink", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const identity = await identityOf(auth.user.id);
		if (!identity) flash(auth, { kind: "error", text: "This account is not linked." });
		else if (!auth.user.hasPassword) {
			flash(auth, { kind: "error", text: "This account has no password, so the link is its only way in. An admin can send a reset link first." });
		} else {
			for (const csrf of await unlinkIdentity(auth.user.id, hashToken(auth.token))) closeBrowserSession(csrf);
			await audit({ userId: auth.user.id, action: "account.sso.unlink", target: identity.email ?? identity.subject, ip: clientIp(ctx) });
			flash(auth, { kind: "ok", text: "Unlinked. This account signs in with its password again." });
		}
		return redirect("/settings");
	});

	const settings = async (ctx: AppContext, values?: SsoFormValues, error?: string) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const provider = await getSsoProvider();
		let problem: string | null = null;
		if (provider?.enabled && !error) {
			try {
				buildSsoClient(provider);
			} catch (err) {
				if (!(err instanceof OidcError)) throw err;
				problem = err.message;
			}
		}
		return page(
			shell(
				{
					title: "Single sign-on",
					crumbs: [{ label: "Datacenter", href: "/" }, { label: "Accounts", href: "/accounts" }, { label: "Single sign-on" }],
					section: "accounts",
					auth,
					tree: await treeHosts(hub),
					flash: error ? { kind: "error", text: error } : popFlash(auth),
				},
				ssoSettingsPage({
					values: values ?? toFormValues(provider),
					saved: provider !== null,
					hasSecret: (provider?.clientSecret ?? "") !== "",
					linked: (await linkedUsers()).size,
					redirectUri: redirectUri(),
					logoutUri: logoutUri(),
					problem,
					csrf: auth.session.csrf,
				}),
			),
			error ? 400 : 200,
		);
	};

	app.get("/accounts/sso", (ctx) => settings(ctx));

	app.post("/accounts/sso", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const before = await getSsoProvider();
		const method = field(form, "auth_method") as SsoAuthMethod;
		const values: SsoFormValues = {
			label: field(form, "label").replace(/\s+/g, " ").trim().slice(0, 40),
			issuer: field(form, "issuer").trim(),
			clientId: field(form, "client_id").trim(),
			authMethod: SSO_AUTH_METHODS.includes(method) ? method : "",
			enabled: field(form, "enabled") === "1",
		};
		if (!values.label || !values.issuer || !values.clientId) return settings(ctx, values, "The name, the issuer and the client ID are all needed.");
		const typed = field(form, "client_secret");
		const provider: SsoProvider = { ...values, clientSecret: typed !== "" ? typed : (before?.clientSecret ?? "") };
		try {
			const client = buildSsoClient(provider);
			// Reads the provider's own description of itself, so a wrong issuer shows now and not at the first sign in.
			if (provider.enabled) await client.metadata();
		} catch (err) {
			if (!(err instanceof OidcError)) throw err;
			return settings(ctx, values, `Not saved. ${err.message}`);
		}
		await saveSsoProvider(provider);
		forgetSso();
		await audit({
			userId: auth.user.id,
			action: "sso.settings",
			target: provider.issuer.slice(0, 200),
			detail: provider.enabled ? "on" : "off",
			ip: clientIp(ctx),
		});
		flash(auth, {
			kind: "ok",
			text: provider.enabled
				? `Saved. The sign in page offers "Continue with ${provider.label}".`
				: "Saved. Single sign-on is off, so nobody can sign in with it.",
		});
		return redirect("/accounts/sso");
	});

	app.post("/accounts/sso/remove", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const before = await getSsoProvider();
		await deleteSsoProvider();
		forgetSso();
		if (before) await audit({ userId: auth.user.id, action: "sso.remove", target: before.issuer.slice(0, 200), ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: "Removed the provider. Nobody can sign in with it." });
		return redirect("/accounts/sso");
	});
}
