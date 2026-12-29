import type { SsoAuthMethod, SsoProvider } from "../../db/sso.ts";
import { html, type SafeHtml } from "../html.ts";
import { bare } from "../layout.ts";

/**
 * A page that sends the browser on by itself. A login that comes back from the provider is a visit from another site,
 * and the session cookie is only sent on visits that start here, so the next page has to be asked for by this one.
 */
export function hopPage(to: string, text = "Signing you in."): string {
	return bare(
		"One moment",
		html`<h1>One moment</h1>
			<p class="muted">${text}</p>
			<p><a class="button primary" href="${to}">Continue</a></p>`,
		null,
		to,
	);
}

export function ssoErrorPage(message: string): string {
	return bare(
		"Sign in failed",
		html`<h1>That sign in did not work</h1>
			<p>${message}</p>
			<p><a class="button" href="/login">Back to sign in</a></p>`,
	);
}

const METHODS: [SsoAuthMethod, string][] = [
	["", "Whatever the provider offers"],
	["client_secret_basic", "Client secret in the header (client_secret_basic)"],
	["client_secret_post", "Client secret in the form (client_secret_post)"],
	["none", "No secret, a public client with PKCE"],
];

export interface SsoFormValues {
	label: string;
	issuer: string;
	clientId: string;
	authMethod: SsoAuthMethod;
	enabled: boolean;
}

/** The page where admins set up the OpenID Connect provider people can sign in with. */
export function ssoSettingsPage(input: {
	values: SsoFormValues;
	/** Whether a provider is saved, and whether it has a client secret. */
	saved: boolean;
	hasSecret: boolean;
	/** How many accounts sign in with it. */
	linked: number;
	redirectUri: string;
	logoutUri: string;
	/** Why the saved settings cannot be used right now, such as a DOMAIN without https. */
	problem: string | null;
	csrf: string;
}): SafeHtml {
	const v = input.values;
	return html`<div class="stack">
		${
			input.problem
				? html`<section class="panel stack">
						<p><strong>Single sign-on is not working.</strong> ${input.problem}</p>
					</section>`
				: ""
		}
		<form method="post" action="/accounts/sso" class="stack">
			<input type="hidden" name="_csrf" value="${input.csrf}" />
			<div class="columns columns-start">
				<section class="panel stack">
					<h2>Provider</h2>
					<p class="muted small">
						Any OpenID Connect provider works, such as Authentik, Authelia, Keycloak, Pocket ID, Zitadel, Entra ID or Google. People then sign in there in place
						of their password and authenticator code here.
					</p>
					<label
						>Name on the button
						<input name="label" required maxlength="40" value="${v.label}" placeholder="Authentik" />
						<small>The sign in page says "Continue with" and this name.</small></label
					>
					<label
						>Issuer
						<input name="issuer" required type="url" value="${v.issuer}" placeholder="https://id.example.com/application/o/rabbithop/" spellcheck="false" />
						<small>The address the provider names as its issuer. Its settings are read from /.well-known/openid-configuration under it.</small></label
					>
					<label>Client ID <input name="client_id" required value="${v.clientId}" spellcheck="false" autocomplete="off" /></label>
					<label
						>Client secret
						<input name="client_secret" type="password" autocomplete="new-password" placeholder="${input.hasSecret ? "Stored. Type to replace it." : ""}" />
						<small>Stored encrypted. ${input.hasSecret ? "Leave empty to keep the stored one." : "Leave empty for a public client."}</small></label
					>
					<label
						>Client authentication
						<select name="auth_method">
							${METHODS.map(([value, label]) => html`<option value="${value}" ${v.authMethod === value ? "selected" : ""}>${label}</option>`)}
						</select>
						<small>Pick the one registered at the provider when it answers "invalid_client" although the secret is right. Authelia needs this.</small></label
					>
					<label class="check"><input type="checkbox" name="enabled" value="1" ${v.enabled ? "checked" : ""} /> Offer it on the sign in page</label>
				</section>
				<section class="panel stack">
					<h2>At the provider</h2>
					<p class="muted small">Register RabbitHop there as a web application with the authorization code grant, and give it these addresses.</p>
					<label
						>Redirect URI
						<div class="command">
							<pre class="mono wrap" id="sso-redirect">${input.redirectUri}</pre>
							<button class="button small" type="button" data-copy="sso-redirect">Copy</button>
						</div>
					</label>
					<label
						>Back-channel logout URI
						<div class="command">
							<pre class="mono wrap" id="sso-logout">${input.logoutUri}</pre>
							<button class="button small" type="button" data-copy="sso-logout">Copy</button>
						</div>
						<small>Optional. With it, signing out at the provider ends the sessions here that came from it.</small>
					</label>
					<h2>Who can sign in</h2>
					<p class="muted small">
						Only accounts that exist here. Nobody gets an account by signing in at the provider. An account is linked by its owner under Settings, or when an
						invite link is opened: the invite then offers the provider in place of a password. Role and hosts stay what you set here.
					</p>
					<p class="muted small">
						Such a sign in is not asked for a code here, so the provider is the only lock. Require a second step there.
						${input.linked > 0 ? html`<strong>${input.linked} ${input.linked === 1 ? "account signs" : "accounts sign"} in with it now.</strong>` : ""}
					</p>
				</section>
			</div>
			<div class="actions">
				<button class="button primary" type="submit">Save</button>
				<a class="button" href="/accounts">Cancel</a>
			</div>
		</form>
		${
			input.saved
				? html`<form method="post" action="/accounts/sso/remove" class="inline">
						<input type="hidden" name="_csrf" value="${input.csrf}" />
						<button class="button danger" type="submit">Remove the provider</button>
						<span class="muted small"
							>Accounts stay linked, so saving the same provider again lets them back in. Accounts without a password need a reset link.</span
						>
					</form>`
				: ""
		}
	</div>`;
}

export function toFormValues(provider: SsoProvider | null): SsoFormValues {
	return {
		label: provider?.label ?? "",
		issuer: provider?.issuer ?? "",
		clientId: provider?.clientId ?? "",
		authMethod: provider?.authMethod ?? "",
		enabled: provider?.enabled ?? true,
	};
}
