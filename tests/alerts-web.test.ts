import { afterAll, expect, test } from "bun:test";
import { setFiring } from "../src/controller/alerts/state.ts";
import { getChannel, listSilences, openAlert, ruleSettings } from "../src/controller/db/alerts.ts";
import { sql } from "../src/controller/db/index.ts";
import { createHost, enrollHost } from "../src/controller/db/hosts.ts";
import { FakeHttp } from "./fake-receivers.ts";
import { get, post, signIn, testApp } from "./helpers.ts";

const http = new FakeHttp();
afterAll(() => http.stop());

test("channels are added, tested and removed through the forms, and rules are saved", async () => {
	const { app } = testApp();
	const user = await signIn(app);
	const bad = await post(app, "/alerts/channels", { _csrf: user.csrf, name: "Hook", kind: "webhook", url: `${http.url}/in`, secret: "short" }, user.cookie);
	expect(bad.status).toBe(400);
	expect(await bad.text()).toContain("at least 16 characters");
	const res = await post(
		app,
		"/alerts/channels",
		{ _csrf: user.csrf, name: "Hook", kind: "webhook", url: `${http.url}/in`, secret: "a-long-shared-secret" },
		user.cookie,
	);
	expect(res.status).toBe(303);
	const id = Number(res.headers.get("Location")!.split("/").pop());
	await post(app, `/alerts/channels/${id}/test`, { _csrf: user.csrf }, user.cookie);
	expect(JSON.parse(http.received.at(-1)!.body)).toMatchObject({ event: "alert.test", alert: { title: "Alerts reach this channel" } });
	expect((await getChannel(id))!.lastSentAt).not.toBeNull();
	const page = await (await get(app, "/alerts", user.cookie)).text();
	expect(page).toContain("Firing now");
	expect(page).toContain("Hook");

	await post(
		app,
		"/alerts/rules",
		{
			_csrf: user.csrf,
			"enabled:host_cpu": "1",
			"threshold:host_cpu": "80",
			"minutes:host_cpu": "5",
			[`channel:host_cpu`]: String(id),
			"enabled:disk_full": "1",
		},
		user.cookie,
	);
	const settings = await ruleSettings();
	expect(settings.get("host_cpu")).toMatchObject({ enabled: true, threshold: 80, minutes: 5 });
	expect(settings.get("host_offline")!.enabled).toBe(false);
	expect(settings.get("disk_full")!.threshold).toBe(90);

	setFiring([1, 1, null]);
	expect(await (await get(app, "/", user.cookie)).text()).toContain('aria-label="3 alerts firing"');
	setFiring([]);

	await post(app, `/alerts/channels/${id}/delete`, { _csrf: user.csrf }, user.cookie);
	expect(await getChannel(id)).toBeNull();
});

test("alerts are silenced and unsilenced through the forms, by operators for the hosts they see", async () => {
	await sql`DELETE FROM alert_silences`;
	await sql`DELETE FROM alerts`;
	const { app } = testApp();
	const admin = await signIn(app);
	const mine = await createHost("quiet-1");
	await enrollHost(mine.token, "quiet-1");
	const other = await createHost("quiet-2");
	await enrollHost(other.token, "quiet-2");
	const alert = (await openAlert({
		rule: "host_cpu",
		target: `host:${mine.host.id}`,
		hostId: mine.host.id,
		severity: "warning",
		title: "quiet-1: CPU at 97%",
		detail: null,
		link: null,
	}))!;

	const before = await (await get(app, "/alerts", admin.cookie)).text();
	expect(before).toContain("Silence 1 h");
	expect(before).toContain('<option value="">Every host</option>');

	// One firing alert, for an hour.
	expect((await post(app, "/alerts/silences", { _csrf: admin.csrf, alert: String(alert.id), minutes: "60" }, admin.cookie)).status).toBe(303);
	let silences = await listSilences();
	expect(silences).toHaveLength(1);
	expect(silences[0]).toMatchObject({ hostId: mine.host.id, rule: "host_cpu", target: `host:${mine.host.id}`, username: admin.username });
	expect(Date.parse(silences[0]!.endsAt) - Date.parse(silences[0]!.startsAt)).toBe(3_600_000);
	const after = await (await get(app, "/alerts", admin.cookie)).text();
	expect(after).toContain("silenced until");
	expect(after).toContain("Host CPU high on quiet-1");
	expect(after).not.toContain("Silence 1 h");
	expect(await (await get(app, "/", admin.cookie)).text()).not.toContain("alerts firing");

	// A whole host, planned for later, and the host page says so once it runs.
	const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 16);
	await post(app, `/alerts/silences/${silences[0]!.id}/delete`, { _csrf: admin.csrf }, admin.cookie);
	expect(await listSilences()).toEqual([]);
	await post(
		app,
		"/alerts/silences",
		{ _csrf: admin.csrf, host: String(mine.host.id), rule: "", minutes: "120", starts: soon, reason: "  Replacing   a disk " },
		admin.cookie,
	);
	silences = await listSilences();
	expect(silences[0]).toMatchObject({ hostId: mine.host.id, rule: null, target: null, reason: "Replacing a disk" });
	expect(Date.parse(silences[0]!.startsAt)).toBeGreaterThan(Date.now() + 2 * 86_400_000);
	expect(await (await get(app, "/alerts", admin.cookie)).text()).toContain("Every rule on quiet-1");
	expect(await (await get(app, `/hosts/${mine.host.id}`, admin.cookie)).text()).not.toContain("alerts silenced until");
	await post(app, "/alerts/silences", { _csrf: admin.csrf, host: String(mine.host.id), minutes: "15" }, admin.cookie);
	expect(await (await get(app, `/hosts/${mine.host.id}`, admin.cookie)).text()).toContain("alerts silenced until");

	const refused: Record<string, string>[] = [
		{ minutes: "0" },
		{ minutes: "60", host: "999999" },
		{ minutes: "60", rule: "no_such_rule" },
		{ minutes: "60", starts: "yesterday" },
		{ minutes: "60", starts: "2001-01-01T10:00" },
		{ minutes: "60", starts: "2099-01-01T10:00" },
		{ minutes: "60", alert: "999999" },
	];
	for (const bad of refused) {
		const res = await post(app, "/alerts/silences", { _csrf: admin.csrf, ...bad }, admin.cookie);
		expect([400, 404]).toContain(res.status);
	}

	// An operator limited to one host silences that host only, and a viewer silences nothing.
	const operator = await signIn(app, { role: "operator", hosts: [mine.host.id] });
	const page = await (await get(app, "/alerts", operator.cookie)).text();
	expect(page).not.toContain('<option value="">Every host</option>');
	expect(page).not.toContain("quiet-2");
	expect((await post(app, "/alerts/silences", { _csrf: operator.csrf, minutes: "60" }, operator.cookie)).status).toBe(400);
	expect((await post(app, "/alerts/silences", { _csrf: operator.csrf, host: String(other.host.id), minutes: "60" }, operator.cookie)).status).toBe(400);
	expect((await post(app, "/alerts/silences", { _csrf: operator.csrf, host: String(mine.host.id), minutes: "60" }, operator.cookie)).status).toBe(303);
	await post(app, "/alerts/silences", { _csrf: admin.csrf, host: String(other.host.id), minutes: "60" }, admin.cookie);
	const hidden = (await listSilences()).find((s) => s.hostId === other.host.id)!;
	expect((await post(app, `/alerts/silences/${hidden.id}/delete`, { _csrf: operator.csrf }, operator.cookie)).status).toBe(404);
	const viewer = await signIn(app, { role: "viewer" });
	expect((await post(app, "/alerts/silences", { _csrf: viewer.csrf, host: String(mine.host.id), minutes: "60" }, viewer.cookie)).status).toBe(403);
	expect((await post(app, `/alerts/silences/${hidden.id}/delete`, { _csrf: viewer.csrf }, viewer.cookie)).status).toBe(403);
	await sql`DELETE FROM alert_silences`;
	await sql`DELETE FROM alerts`;
});
