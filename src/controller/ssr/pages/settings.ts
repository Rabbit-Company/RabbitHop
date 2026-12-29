import type { Clock, SizeUnit, Theme } from "../../../shared/display.ts";
import { localTimeZone, outputTime } from "../../../shared/output-time.ts";
import type { NetworkUnit } from "../../../shared/units.ts";
import { RANGES, type Range } from "../../db/metrics.ts";
import type { Passkey } from "../../db/passkeys.ts";
import type { Identity } from "../../db/sso.ts";
import type { Preferences, SessionInfo } from "../../db/users.ts";
import { ago, dateTime } from "../format.ts";
import { html, raw, type SafeHtml } from "../html.ts";

type Choice<T> = [value: T, label: string, hint: string];

const THEME_CHOICES: Choice<Theme>[] = [
	["system", "System", "Light or dark, following this device."],
	["light", "Light", "Always light."],
	["dark", "Dark", "Always dark."],
];

const NETWORK_CHOICES: Choice<NetworkUnit>[] = [
	["bits", "Bits per second", "Like 250 Mbps, the way internet providers advertise line speeds."],
	["bytes", "Bytes per second", "Like 30 MB/s, the way file transfers and downloads show progress."],
];

const SIZE_CHOICES: Choice<SizeUnit>[] = [
	["binary", "1 GB = 1024 MB", "Like Docker and Windows show memory and disk."],
	["iec", "1 GiB = 1024 MiB", "The same sizes with binary labels, like free -h and htop."],
	["decimal", "1 GB = 1000 MB", "Like disk makers and cloud consoles count."],
];

const CLOCK_CHOICES: Choice<Clock>[] = [
	["24h", "24 hour", "Like 14:30."],
	["12h", "12 hour", "Like 2:30 PM."],
];

function choices<T extends string>(name: string, legend: string, list: Choice<T>[], current: T): SafeHtml {
	return html`<fieldset class="kinds">
		<legend>${legend}</legend>
		${list.map(
			([value, label, hint]) =>
				html`<label class="kind-option"
					><input type="radio" name="${name}" value="${value}" ${value === current ? "checked" : ""} /><span
						><strong>${label}</strong><small>${hint}</small></span
					></label
				>`,
		)}
	</fieldset>`;
}

/** Every zone this runtime knows, with UTC first. */
function timeZones(): string[] {
	let zones: string[] = [];
	try {
		zones = Intl.supportedValuesOf("timeZone");
	} catch {
		// An older runtime without the list still offers the controller's zone and UTC.
	}
	return ["UTC", ...zones.filter((z) => z !== "UTC")];
}

function zoneSelect(current: string | null, clock: Clock): SafeHtml {
	const controller = localTimeZone();
	const now = new Date();
	return html`<label
		>Time zone
		<select name="time_zone">
			<option value="" ${current === null ? "selected" : ""}>Controller time zone (${controller})</option>
			${timeZones().map((z) => html`<option value="${z}" ${z === current ? "selected" : ""}>${z}</option>`)}
		</select>
		<small
			>Used for charts, logs, job output and every date on the pages. It is
			${outputTime(now, { timeZone: current ?? undefined, clock, seconds: false }).slice(11)} there now. Job output written before keeps the controller's
			clock.</small
		>
	</label>`;
}

function rangeSelect(current: Range): SafeHtml {
	return html`<label
		>Charts open on
		<select name="chart_range">
			${(Object.keys(RANGES) as Range[]).map((r) => html`<option value="${r}" ${r === current ? "selected" : ""}>the last ${r}</option>`)}
		</select>
		<small>The range buttons above a chart still switch it.</small>
	</label>`;
}

/** A short name for a browser, like Firefox on Linux, from its user agent. */
export function describeAgent(agent: string | null): string {
	if (!agent) return "Unknown browser";
	const browser = /Edg\//.test(agent)
		? "Edge"
		: /OPR\//.test(agent)
			? "Opera"
			: /Firefox\//.test(agent)
				? "Firefox"
				: /Chrome\//.test(agent)
					? "Chrome"
					: /Safari\//.test(agent)
						? "Safari"
						: /curl\//.test(agent)
							? "curl"
							: "Browser";
	const os = /Android/.test(agent)
		? "Android"
		: /iPhone|iPad/.test(agent)
			? "iOS"
			: /Windows/.test(agent)
				? "Windows"
				: /Mac OS X|Macintosh/.test(agent)
					? "macOS"
					: /Linux/.test(agent)
						? "Linux"
						: "";
	return os ? `${browser} on ${os}` : browser;
}

function sessionsPanel(csrf: string, sessions: SessionInfo[], current: string): SafeHtml {
	const others = sessions.filter((s) => s.id !== current).length;
	return html`<section class="panel stack">
		<h2>Signed in sessions</h2>
		<p class="muted small">Every browser signed in to your account. End any you do not recognize, then change your password.</p>
		<div class="table-wrap">
			<table class="table">
				<thead>
					<tr>
						<th>Browser</th>
						<th>Address</th>
						<th>Signed in</th>
						<th>Expires</th>
						<th class="right"><span class="visually-hidden">Actions</span></th>
					</tr>
				</thead>
				<tbody>
					${sessions.map(
						(s) =>
							html`<tr>
								<td>
									<span title="${s.userAgent ?? ""}">${describeAgent(s.userAgent)}</span>
									${s.id === current ? html` <span class="chip chip-ok">This browser</span>` : ""}
								</td>
								<td class="mono">${s.ip ?? "unknown"}</td>
								<td class="nowrap" title="${dateTime(s.createdAt)}">${ago(s.createdAt)}</td>
								<td class="nowrap">${dateTime(s.expiresAt)}</td>
								<td class="right">
									${
										s.id === current
											? ""
											: html`<form method="post" action="/settings/sessions/end">
													<input type="hidden" name="_csrf" value="${csrf}" />
													<input type="hidden" name="id" value="${s.id}" />
													<button class="button small" type="submit">Sign out</button>
												</form>`
									}
								</td>
							</tr>`,
					)}
				</tbody>
			</table>
		</div>
		${
			others > 0
				? html`<form method="post" action="/settings/sessions/end-others">
						<input type="hidden" name="_csrf" value="${csrf}" />
						<button class="button" type="submit">Sign out ${others === 1 ? "the other session" : `all ${others} other sessions`}</button>
					</form>`
				: html`<p class="muted small">No other sessions.</p>`
		}
	</section>`;
}

function securityPanel(csrf: string, hasPassword: boolean): SafeHtml {
	if (!hasPassword) {
		return html`<section class="panel stack">
			<h2>Password and authenticator</h2>
			<p class="muted small">
				This account was set up with single sign-on and has no password or authenticator here. An admin can send a reset link, which sets both and unlinks the
				single sign-on.
			</p>
		</section>`;
	}
	return html`<section class="panel stack">
			<h2>Password</h2>
			<form method="post" action="/settings/password" class="stack">
				<input type="hidden" name="_csrf" value="${csrf}" />
				<input type="text" name="username" autocomplete="username" hidden />
				<label>Current password <input name="current" type="password" required autocomplete="current-password" /></label>
				<label
					>New password <input name="password" type="password" required minlength="12" autocomplete="new-password" />
					<small>At least 12 characters. Your other sessions are signed out.</small></label
				>
				<label>New password again <input name="confirm" type="password" required minlength="12" autocomplete="new-password" /></label>
				<div><button class="button primary" type="submit">Change password</button></div>
			</form>
		</section>
		<section class="panel stack">
			<h2>Authenticator app</h2>
			<p class="muted small">Move your codes to a new phone or app. The old app stops working once the new one is confirmed.</p>
			<div><a class="button" href="/settings/authenticator">Set up a new authenticator</a></div>
		</section>`;
}

export interface PasskeySettings {
	list: Passkey[];
	/** Why this controller has no passkeys, such as an address without https. Null when it has them. */
	problem: string | null;
}

function passkeysPanel(csrf: string, input: PasskeySettings, hasPassword: boolean): SafeHtml {
	return html`<section class="panel stack" data-passkey-scope>
		<h2>Passkeys</h2>
		<p class="muted small">
			A passkey signs you in with the fingerprint, face or PIN of a device, without your password and code. A security key that does not check who holds it
			works as the second step after your password, in place of the code. Your password and authenticator keep working.
		</p>
		${
			input.list.length === 0
				? html`<p class="empty-inline">No passkey yet.</p>`
				: html`<div class="table-wrap">
						<table class="table">
							<thead>
								<tr>
									<th>Name</th>
									<th>Added</th>
									<th>Last used</th>
									<th class="right"><span class="visually-hidden">Actions</span></th>
								</tr>
							</thead>
							<tbody>
								${input.list.map(
									(p) =>
										html`<tr>
											<td>
												${p.name}
												${p.backedUp ? html` <span class="chip" title="Kept by a password manager or the account of the device, so it survives losing one device.">synced</span>` : ""}
											</td>
											<td class="nowrap" title="${dateTime(p.createdAt)}">${ago(p.createdAt)}</td>
											<td class="nowrap">
												${p.lastUsedAt ? html`<span title="${dateTime(p.lastUsedAt)}">${ago(p.lastUsedAt)}</span>` : html`<span class="muted">never</span>`}
											</td>
											<td class="right">
												<form method="post" action="/settings/passkeys/${p.id}/delete">
													<input type="hidden" name="_csrf" value="${csrf}" />
													<button class="button small danger" type="submit">Remove</button>
												</form>
											</td>
										</tr>`,
								)}
							</tbody>
						</table>
					</div>`
		}
		${
			input.problem !== null
				? html`<p class="muted small">${input.problem}</p>`
				: !hasPassword
					? html`<p class="muted small">
							Adding a passkey takes the account's password, and this account has none. Use the passkeys of your single sign-on provider.
						</p>`
					: html`<form class="stack" data-passkey="register" data-csrf="${csrf}" hidden>
								<div class="field-row">
									<label
										>Name
										<input name="passkey_name" required maxlength="60" placeholder="MacBook, phone, YubiKey" autocomplete="off" />
									</label>
									<label>Current password <input name="current" type="password" required autocomplete="current-password" /></label>
								</div>
								<div><button class="button" type="submit">Add a passkey</button></div>
								<p class="inline-error" data-passkey-error role="alert" hidden></p>
							</form>
							<p class="muted small" data-passkey-unsupported>This browser offers no passkeys on this page.</p>`
		}
	</section>`;
}

export interface SsoSettings {
	/** The name of the provider, when one is set up and on. */
	label: string | null;
	identity: Identity | null;
}

function host(issuer: string): string {
	try {
		return new URL(issuer).host;
	} catch {
		return issuer;
	}
}

function ssoPanel(csrf: string, input: SsoSettings, hasPassword: boolean): SafeHtml {
	if (input.label === null && input.identity === null) return html``;
	const name = input.label ?? "single sign-on";
	return html`<section class="panel stack">
		<h2>Single sign-on</h2>
		${
			input.identity
				? html`<p>
							Linked to <strong>${input.identity.email ?? input.identity.subject}</strong> at ${host(input.identity.issuer)}
							<span class="muted" title="${dateTime(input.identity.linkedAt)}">${ago(input.identity.linkedAt)}</span>.
							${input.label === null ? html`<span class="muted">The provider is off right now.</span>` : ""}
						</p>
						${
							hasPassword
								? html`<form method="post" action="/settings/sso/unlink">
										<input type="hidden" name="_csrf" value="${csrf}" />
										<button class="button" type="submit">Unlink</button>
									</form>`
								: html`<p class="muted small">It is this account's only way in, so it cannot be unlinked here.</p>`
						}`
				: html`<p class="muted small">
							Link this account to ${name} to sign in there, without your password and code here. Your password and authenticator keep working.
						</p>
						<form method="post" action="/settings/sso/link" class="stack">
							<input type="hidden" name="_csrf" value="${csrf}" />
							<input type="text" name="username" autocomplete="username" hidden />
							<label>Current password <input name="current" type="password" required autocomplete="current-password" /></label>
							<div><button class="button" type="submit">Link ${name}</button></div>
						</form>`
		}
	</section>`;
}

/** Choices that change how pages read for the signed in user, and the account's sign in security. */
export function settingsPage(input: {
	csrf: string;
	prefs: Preferences;
	sessions: SessionInfo[];
	currentSession: string;
	hasPassword: boolean;
	passkeys: PasskeySettings;
	sso: SsoSettings;
}): SafeHtml {
	const p = input.prefs;
	return html`<div class="stack">
		<form method="post" action="/settings" class="stack">
			<input type="hidden" name="_csrf" value="${input.csrf}" />
			<section class="panel stack">
				<h2>Display</h2>
				<p class="muted small">These apply to your account only.</p>
				${choices("theme", "Theme", THEME_CHOICES, p.theme)} ${choices("network_unit", "Network traffic", NETWORK_CHOICES, p.networkUnit)}
				<p class="muted small">Disk reads and writes stay in bytes per second.</p>
				${choices("size_unit", "Memory and disk sizes", SIZE_CHOICES, p.sizeUnit)}
			</section>
			<section class="panel stack">
				<h2>Time and charts</h2>
				${zoneSelect(p.timeZone, p.clock)} ${choices("clock", "Clock", CLOCK_CHOICES, p.clock)} ${rangeSelect(p.chartRange)}
			</section>
			<div><button class="button primary" type="submit">Save settings</button></div>
		</form>
		<h2>Security</h2>
		${securityPanel(input.csrf, input.hasPassword)} ${passkeysPanel(input.csrf, input.passkeys, input.hasPassword)}
		${ssoPanel(input.csrf, input.sso, input.hasPassword)} ${sessionsPanel(input.csrf, input.sessions, input.currentSession)}
	</div>`;
}

/** A new authenticator key, confirmed with the current password and a code from the new app. */
export function authenticatorPage(input: { csrf: string; secret: string; qr: string }): SafeHtml {
	return html`<form method="post" action="/settings/authenticator" class="stack">
		<input type="hidden" name="_csrf" value="${input.csrf}" />
		<input type="hidden" name="secret" value="${input.secret}" />
		<section class="panel stack">
			<h2>Scan the new code</h2>
			<fieldset class="totp-setup">
				<legend>Authenticator app</legend>
				<div class="qr">${raw(input.qr)}</div>
				<div class="stack">
					<p class="muted">Scan the code, or type this key into the app.</p>
					<code class="secret">${input.secret.match(/.{1,4}/g)?.join(" ")}</code>
					<label>Code from the new app <input name="code" inputmode="numeric" autocomplete="one-time-code" required pattern="[0-9 ]{6,7}" /></label>
					<label>Current password <input name="current" type="password" required autocomplete="current-password" /></label>
				</div>
			</fieldset>
			<p class="muted small">Until you confirm, your current app keeps working.</p>
		</section>
		<div class="actions">
			<button class="button primary" type="submit">Use the new authenticator</button>
			<a class="button" href="/settings">Cancel</a>
		</div>
	</form>`;
}
