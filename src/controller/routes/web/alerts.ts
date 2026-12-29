import type { Web } from "@rabbit-company/web";
import { channelValues, deliver, parseChannel } from "../../alerts/channels.ts";
import { refreshFiring, type Alerting } from "../../alerts/engine.ts";
import { isRuleId, RULE, RULES, thresholdRange, type RuleSetting } from "../../alerts/rules.ts";
import { MAX_SILENCE_MINUTES } from "../../alerts/silences.ts";
import { checkCsrf, clientIp, field, formData, page, redirect, type Auth } from "../../auth.ts";
import { audit } from "../../db/audit.ts";
import {
	createChannel,
	createSilence,
	deleteChannel,
	deleteSilence,
	firingAlerts,
	getAlert,
	getChannel,
	getSilence,
	listChannels,
	listSilences,
	recentAlerts,
	recordDelivery,
	ruleSettings,
	saveRuleSetting,
	updateChannel,
} from "../../db/alerts.ts";
import type { Hub } from "../../hub.ts";
import { listHosts } from "../../db/hosts.ts";
import { badRequest, notFound } from "../../lib/errors.ts";
import { zonedTime } from "../../../shared/output-time.ts";
import { cleanText } from "../../../shared/validate.ts";
import type { SafeHtml } from "../../ssr/html.ts";
import { shell, type Crumb, type Flash } from "../../ssr/layout.ts";
import { alertsPage, channelForm, channelPage } from "../../ssr/pages/alerts.ts";
import type { AppState } from "../../types.ts";
import { flash, intParam, popFlash, requireAuth, treeHosts } from "./common.ts";
import { seesAlert, seesAllHosts, seesHost, visible } from "../../permissions.ts";

const ALERTS: Crumb = { label: "Alerts", href: "/alerts" };

export function alertRoutes(app: Web<AppState>, hub: Hub, alerting: Alerting): void {
	async function render(auth: Auth, options: { title: string; crumbs: Crumb[]; watch?: string[]; flash?: Flash | null }, content: SafeHtml, status = 200) {
		const tree = await treeHosts(hub);
		return page(shell({ ...options, section: "alerts", auth, tree, flash: options.flash === undefined ? popFlash(auth) : options.flash }, content), status);
	}

	app.get("/alerts", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const asked = Number(new URL(ctx.req.url).searchParams.get("host"));
		const hosts = visible(await listHosts(), (h) => h.id).map((h) => ({ id: h.id, name: h.name }));
		const content = alertsPage({
			firing: (await firingAlerts()).filter((a) => seesAlert(a.hostId)),
			recent: (await recentAlerts()).filter((a) => seesAlert(a.hostId)),
			silences: (await listSilences()).filter((s) => seesAlert(s.hostId)),
			hosts,
			everyHost: seesAllHosts(),
			silenceHost: hosts.some((h) => h.id === asked) ? asked : null,
			channels: await listChannels(),
			settings: await ruleSettings(),
			csrf: auth.session.csrf,
		});
		return render(auth, { title: "Alerts", crumbs: [{ label: "Datacenter", href: "/" }, { label: "Alerts" }], watch: ["alerts"] }, content);
	});

	/** A change of silences shows at once: in the header count and on every open Alerts page. */
	const silencesChanged = async () => {
		await refreshFiring();
		hub.publish("alerts", JSON.stringify({ type: "changed", topic: "alerts" }));
	};

	/**
	 * Silences alerts for a while: one firing alert when `alert` names it, else a host, a rule, or both, each of which
	 * may be left open to mean every one. An account limited to some hosts has to name one of them.
	 */
	app.post("/alerts/silences", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const minutes = Number(field(form, "minutes") || 60);
		if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_SILENCE_MINUTES) throw badRequest("Choose how long the silence lasts.");
		let hostId: number | null = null;
		let rule: string | null = null;
		let target: string | null = null;
		const alertId = field(form, "alert");
		if (alertId) {
			const alert = /^\d{1,15}$/.test(alertId) ? await getAlert(Number(alertId)) : null;
			if (!alert || alert.status !== "firing" || !seesAlert(alert.hostId)) throw notFound("This alert is not firing any more.");
			({ hostId, rule, target } = alert);
		} else {
			const host = field(form, "host");
			if (host) {
				hostId = /^[1-9]\d{0,15}$/.test(host) ? Number(host) : NaN;
				if (!Number.isSafeInteger(hostId) || !seesHost(hostId) || !(await listHosts()).some((h) => h.id === hostId)) throw badRequest("Choose a host.");
			} else if (!seesAllHosts()) throw badRequest("Choose a host.");
			rule = field(form, "rule") || null;
			if (rule !== null && !isRuleId(rule)) throw badRequest("Choose a rule.");
		}
		const startsText = field(form, "starts");
		const startsAt = startsText ? zonedTime(startsText, auth.user.prefs.timeZone ?? undefined) : new Date();
		if (!startsAt) throw badRequest("The start is not a date and time.");
		if (startsAt.getTime() > Date.now() + 366 * 86_400_000) throw badRequest("The start is more than a year away.");
		const endsAt = new Date(startsAt.getTime() + minutes * 60_000);
		if (endsAt.getTime() <= Date.now()) throw badRequest("This silence would be over already.");
		await createSilence({ hostId, rule: rule as never, target, reason: cleanText(field(form, "reason")), userId: auth.user.id, startsAt, endsAt });
		const what = [rule ? RULE[rule as keyof typeof RULE].label : "every rule", target ?? ""].filter(Boolean).join(" ");
		await audit({ userId: auth.user.id, hostId, action: "alerts.silence", target: what, detail: `${minutes} minutes`, ip: clientIp(ctx) });
		await silencesChanged();
		flash(auth, { kind: "ok", text: startsAt.getTime() > Date.now() ? "Planned the silence." : "Silenced. Alerts still show on this page." });
		return redirect("/alerts");
	});

	app.post("/alerts/silences/:sid/delete", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const silence = await getSilence(intParam(ctx.params.sid));
		if (!silence || !seesAlert(silence.hostId)) throw notFound("This silence does not exist.");
		await deleteSilence(silence.id);
		await audit({ userId: auth.user.id, hostId: silence.hostId, action: "alerts.silence.remove", target: silence.rule ?? "every rule", ip: clientIp(ctx) });
		await silencesChanged();
		flash(auth, { kind: "ok", text: "Removed the silence." });
		return redirect("/alerts");
	});

	app.post("/alerts/rules", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const channelIds = new Set((await listChannels()).map((c) => c.id));
		for (const r of RULES) {
			const number = (name: string, min: number, max: number, fallback: number | null) => {
				const raw = field(form, `${name}:${r.id}`);
				const n = Number(raw);
				return raw === "" || !Number.isFinite(n) ? fallback : Math.max(min, Math.min(max, Math.round(n)));
			};
			const picked = form
				.getAll(`channel:${r.id}`)
				.map(Number)
				.filter((id) => channelIds.has(id));
			const setting: RuleSetting = {
				enabled: field(form, `enabled:${r.id}`) === "1",
				threshold: r.threshold === null ? null : number("threshold", 1, thresholdRange(r).max, r.threshold),
				minutes: r.minutes === null ? null : number("minutes", 0, 1440, r.minutes),
				channels: picked.length === channelIds.size ? null : picked,
			};
			await saveRuleSetting(r.id, setting);
		}
		await audit({ userId: auth.user.id, action: "alerts.rules", ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: "Saved the rules." });
		return redirect("/alerts");
	});

	app.get("/alerts/channels/new", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return render(
			auth,
			{ title: "Add channel", crumbs: [{ label: "Datacenter", href: "/" }, ALERTS, { label: "New channel" }] },
			channelForm({ action: "/alerts/channels", csrf: auth.session.csrf, values: channelValues(null), editing: false }),
		);
	});

	app.post("/alerts/channels", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const parsed = parseChannel(form, null);
		const again = (error: string) =>
			render(
				auth,
				{ title: "Add channel", crumbs: [{ label: "Datacenter", href: "/" }, ALERTS, { label: "New channel" }], flash: null },
				channelForm({ action: "/alerts/channels", csrf: auth.session.csrf, values: parsed.values, error, editing: false }),
				400,
			);
		if (!parsed.config) return again(parsed.error!);
		let id: number;
		try {
			id = await createChannel(parsed.values.name!, parsed.config);
		} catch {
			return again("A channel with this name exists already.");
		}
		await audit({ userId: auth.user.id, action: "alerts.channel.create", target: parsed.values.name!, ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: "Added the channel. Send a test to see that it works." });
		return redirect(`/alerts/channels/${id}`);
	});

	async function showChannel(auth: Auth, id: number, extra: { values?: Record<string, string>; error?: string } = {}, status = 200) {
		const channel = await getChannel(id);
		if (!channel) throw notFound("This channel does not exist.");
		const form = channelForm({
			action: `/alerts/channels/${id}`,
			csrf: auth.session.csrf,
			values: extra.values ?? channelValues(channel.config, channel.name),
			error: extra.error,
			editing: true,
			enabled: channel.enabled,
		});
		return render(
			auth,
			{ title: channel.name, crumbs: [{ label: "Datacenter", href: "/" }, ALERTS, { label: channel.name }], flash: extra.error ? null : undefined },
			channelPage({ channel, form, csrf: auth.session.csrf }),
			status,
		);
	}

	app.get("/alerts/channels/:cid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return showChannel(auth, intParam(ctx.params.cid));
	});

	app.post("/alerts/channels/:cid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const id = intParam(ctx.params.cid);
		const channel = await getChannel(id);
		if (!channel) throw notFound("This channel does not exist.");
		const parsed = parseChannel(form, channel.config);
		if (!parsed.config) return showChannel(auth, id, { values: parsed.values, error: parsed.error }, 400);
		try {
			await updateChannel(id, parsed.values.name!, parsed.config, field(form, "enabled") === "1");
		} catch {
			return showChannel(auth, id, { values: parsed.values, error: "A channel with this name exists already." }, 400);
		}
		await audit({ userId: auth.user.id, action: "alerts.channel.update", target: parsed.values.name!, ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: "Saved." });
		return redirect(`/alerts/channels/${id}`);
	});

	app.post("/alerts/channels/:cid/test", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const channel = await getChannel(intParam(ctx.params.cid));
		if (!channel) throw notFound("This channel does not exist.");
		try {
			await deliver(channel.config, {
				kind: "test",
				severity: "info",
				title: "Alerts reach this channel",
				detail: `Sent by ${auth.user.username} from the channel settings.`,
				link: alerting.link("/alerts"),
				rule: "test",
				host: null,
				at: new Date().toISOString(),
			});
			await recordDelivery(channel.id, null);
			flash(auth, { kind: "ok", text: "Sent a test alert." });
		} catch (err) {
			await recordDelivery(channel.id, (err as Error).message);
			flash(auth, { kind: "error", text: `The test failed: ${(err as Error).message}` });
		}
		return redirect(`/alerts/channels/${channel.id}`);
	});

	app.post("/alerts/channels/:cid/delete", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const channel = await getChannel(intParam(ctx.params.cid));
		if (!channel) throw notFound("This channel does not exist.");
		await deleteChannel(channel.id);
		await audit({ userId: auth.user.id, action: "alerts.channel.remove", target: channel.name, ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: `Removed ${channel.name}.` });
		return redirect("/alerts");
	});
}
