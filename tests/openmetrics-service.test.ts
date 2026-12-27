import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Alerting } from "../src/controller/alerts/engine.ts";
import { defaultSetting, RULES } from "../src/controller/alerts/rules.ts";
import { firingAlerts, saveRuleSetting } from "../src/controller/db/alerts.ts";
import { sql } from "../src/controller/db/index.ts";
import { createHost, deleteHost, enrollHost } from "../src/controller/db/hosts.ts";
import { createDeploy, createStack, finishDeploy } from "../src/controller/db/stacks.ts";
import {
	boardStacks,
	createBoard,
	createEndpoint,
	listPanels,
	listSeries,
	OpenMetricsStore,
	readRange,
	saveAlertRule,
	listAlertRules,
	keptMetrics,
	setKeptMetrics,
	savePanel,
	setSeries,
	updateEndpoint,
	type StoredSeries,
} from "../src/controller/db/openmetrics.ts";
import { AgentOffline, type Hub } from "../src/controller/hub.ts";
import { createHub } from "../src/controller/index.ts";
import { explainScrape, foundSeries, OpenMetrics } from "../src/controller/openmetrics.ts";
import { lineLabels } from "../src/controller/routes/web/openmetrics.ts";
import { get, ORIGIN, post, signIn, testApp, type SignedIn } from "./helpers.ts";

const RETENTION = { rawHours: 24, minuteDays: 14, hourDays: 365 };
const series = (key: string, kind: "gauge" | "counter") => ({ key, name: key.split("{")[0]!, labels: {}, kind, help: "" });
const bucket = (name: string, le: string) => ({ key: `${name}{le="${le}"}`, name, labels: { le }, kind: "counter" as const, help: "" });

/** An endpoint that serves whatever the test sets, read by the controller. */
function exporter() {
	const state = { body: "", status: 200 };
	const fetcher = (async () =>
		new Response(state.body, { status: state.status, headers: { "Content-Type": "text/plain; version=0.0.4" } })) as unknown as typeof fetch;
	return { state, fetcher };
}

const offlineHub = { isOnline: () => false, request: async () => Promise.reject(new AgentOffline()) } as unknown as Pick<Hub, "request" | "isOnline">;

describe("metrics service", () => {
	beforeAll(async () => {
		await sql`DELETE FROM om_endpoints`;
		await sql`DELETE FROM om_boards`;
		await sql`DELETE FROM alerts`;
		for (const rule of RULES) await saveRuleSetting(rule.id, defaultSetting(rule.id));
	});
	afterAll(async () => {
		await sql`DELETE FROM om_endpoints`;
		await sql`DELETE FROM om_boards`;
		await sql`DELETE FROM alerts`;
	});

	test("counters become a rate per second, gauges are kept as read, and a reset counts up from zero", async () => {
		const { state, fetcher } = exporter();
		const id = await createEndpoint({
			name: "svc-local",
			url: "http://exporter.test/metrics",
			hostId: null,
			intervalSeconds: 10,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		await setSeries(id, [series("requests_total", "counter"), series("temperature", "gauge"), series("gone", "gauge")]);
		const store = new OpenMetricsStore(RETENTION);
		const om = new OpenMetrics(offlineHub, store, () => {}, fetcher);
		await om.reload();
		const byKey = new Map((await listSeries(id)).map((s) => [s.key, s.id]));
		const t0 = Math.floor(Date.now() / 1000 / 60) * 60_000 - 600_000;

		state.body = "# TYPE requests counter\nrequests_total 100\n# TYPE temperature gauge\ntemperature 21.5\n";
		const first = await om.readNow(id, t0);
		expect(first).toMatchObject({ error: null, missing: 1 });
		// The first reading of a counter has nothing to compare with.
		expect(om.latestValue(byKey.get("requests_total")!)).toBeNull();
		expect(om.latestValue(byKey.get("temperature")!)).toEqual({ value: 21.5, at: t0 });

		state.body = "# TYPE requests counter\nrequests_total 150\n# TYPE temperature gauge\ntemperature 22\n";
		await om.readNow(id, t0 + 10_000);
		expect(om.latestValue(byKey.get("requests_total")!)?.value).toBe(5);

		// The exporter restarted, so the counter started again from zero.
		state.body = "# TYPE requests counter\nrequests_total 30\n";
		await om.readNow(id, t0 + 20_000);
		expect(om.latestValue(byKey.get("requests_total")!)?.value).toBe(3);
		expect(om.state(id)?.missing).toBe(2);

		await store.flush();
		const data = await readRange([byKey.get("requests_total")!, byKey.get("temperature")!], "1h", 10, Math.floor((t0 + 30_000) / 1000));
		const rates = data.series[0]!.avg.filter((v) => v !== null);
		expect(rates).toEqual([5, 3]);
		expect(data.series[1]!.avg.filter((v) => v !== null)).toEqual([21.5, 22]);

		state.status = 503;
		state.body = "down";
		const failed = await om.readNow(id, t0 + 30_000);
		expect(failed?.error).toContain("503");
		expect(failed?.failingSince).not.toBeNull();
		expect(failed?.lastOkAt).not.toBeNull();
		om.stop();
	});

	test("a metric kept whole keeps the series it serves later, as far as the limit leaves room", async () => {
		const { state, fetcher } = exporter();
		const id = await createEndpoint({
			name: "svc-whole",
			url: "http://exporter.test/whole",
			hostId: null,
			intervalSeconds: 10,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		await setSeries(id, [{ key: 'req_total{status="2xx"}', name: "req_total", labels: { status: "2xx" }, kind: "counter", help: "" }]);
		await setKeptMetrics(id, ["req", "temp"]);
		const om = new OpenMetrics(offlineHub, new OpenMetricsStore(RETENTION), () => {}, fetcher);
		await om.reload();
		const t0 = Math.floor(Date.now() / 1000 / 60) * 60_000 - 600_000;

		state.body = '# TYPE req counter\nreq_total{status="2xx"} 10\n# TYPE other gauge\nother 1\n';
		await om.readNow(id, t0);
		expect((await listSeries(id)).map((s) => s.key)).toEqual(['req_total{status="2xx"}']);

		// The first server error and a new gauge appear, and are kept from this read on.
		state.body =
			'# TYPE req counter\nreq_total{status="2xx"} 20\nreq_total{status="5xx"} 4\nreq_created{status="5xx"} 1\n# TYPE temp gauge\ntemp 7\n# TYPE other gauge\nother 1\n';
		await om.readNow(id, t0 + 10_000);
		const byKey = new Map((await listSeries(id)).map((s) => [s.key, s]));
		expect([...byKey.keys()].sort()).toEqual(['req_total{status="2xx"}', 'req_total{status="5xx"}', "temp"]);
		expect(byKey.get('req_total{status="5xx"}')).toMatchObject({ name: "req_total", labels: { status: "5xx" }, kind: "counter" });
		expect(om.latestValue(byKey.get("temp")!.id)?.value).toBe(7);
		state.body = '# TYPE req counter\nreq_total{status="2xx"} 30\nreq_total{status="5xx"} 6\n# TYPE temp gauge\ntemp 7\n';
		await om.readNow(id, t0 + 20_000);
		expect(om.latestValue(byKey.get('req_total{status="5xx"}')!.id)?.value).toBe(0.2);

		// A full endpoint keeps what fits and says how many did not.
		await setSeries(id, [
			...[...byKey.values()].map(({ id: _, endpointId: __, ...s }) => s),
			...Array.from({ length: 196 }, (_, i) => series(`filler_${i}`, "gauge")),
		]);
		await om.reload();
		state.body = '# TYPE req counter\nreq_total{status="3xx"} 1\nreq_total{status="4xx"} 1\nreq_total{status="1xx"} 1\n';
		const full = await om.readNow(id, t0 + 30_000);
		expect(full?.unkept).toBe(2);
		expect((await listSeries(id)).length).toBe(200);
		om.stop();
	});

	test("series an agent reports as found are checked before they are kept", () => {
		expect(
			foundSeries([
				{ key: 'a{x="1"}', name: "a", labels: { x: "1", bad: 2 }, kind: "counter", value: 3, help: "h" },
				{ key: "b", name: "c", labels: {}, kind: "gauge", value: 1 },
				{ key: 5, name: "a" },
				"junk",
				{ key: "d", name: "d", kind: "weird" },
			]),
		).toEqual([
			{ key: 'a{x="1"}', name: "a", labels: { x: "1" }, kind: "counter", help: "h", value: 3 },
			{ key: "d", name: "d", labels: {}, kind: "gauge", help: "", value: Number.NaN },
		]);
		expect(foundSeries("nope")).toEqual([]);
	});

	test("rules alert on fresh values only, and an offline agent makes its endpoint unknown", async () => {
		await sql`DELETE FROM om_endpoints`;
		const { state, fetcher } = exporter();
		const local = await createEndpoint({
			name: "svc-rules",
			url: "http://exporter.test/m",
			hostId: null,
			intervalSeconds: 10,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		await setSeries(local, [series("queue_depth", "gauge")]);
		const { host } = await createHost("svc-offline-host");
		const remote = await createEndpoint({
			name: "svc-remote",
			url: "http://localhost:9100/metrics",
			hostId: host.id,
			intervalSeconds: 30,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		await setSeries(remote, [series("up", "gauge")]);
		const [queue] = await listSeries(local);
		const [up] = await listSeries(remote);
		const above = await saveAlertRule(null, {
			name: "Queue too deep",
			seriesId: queue!.id,
			formula: null,
			op: "above",
			threshold: 100,
			minutes: 0,
			severity: "critical",
			enabled: true,
		});
		const below = await saveAlertRule(null, {
			name: "Exporter down",
			seriesId: up!.id,
			formula: null,
			op: "below",
			threshold: 1,
			minutes: 5,
			severity: "warning",
			enabled: true,
		});
		const om = new OpenMetrics(offlineHub, new OpenMetricsStore(RETENTION), () => {}, fetcher);
		await om.reload();
		const link = (p: string) => `https://ctl${p}`;
		const now = Date.now();

		// Nothing read yet: the rules are unknown and the offline host's endpoint too.
		let result = await om.alertConditions(link, now);
		expect(result.conditions).toEqual([]);
		expect([...result.unknown].sort()).toEqual([`om-endpoint:${remote}`, `om-rule:${above}`, `om-rule:${below}`].sort());

		state.body = "queue_depth 250\n";
		await om.readNow(local, now);
		result = await om.alertConditions(link, now + 1000);
		expect(result.conditions).toEqual([
			expect.objectContaining({
				rule: "metric_rule",
				target: `om-rule:${above}`,
				hostId: null,
				minutes: 0,
				severity: "critical",
				title: "Queue too deep: 250 is above 100",
				link: "https://ctl/metrics/alerts/" + above,
			}),
		]);

		// A value older than three reads, and at least a minute, no longer counts.
		result = await om.alertConditions(link, now + 61_000);
		expect(result.conditions).toEqual([]);
		expect(result.unknown.has(`om-rule:${above}`)).toBe(true);

		state.body = "queue_depth 5\n";
		await om.readNow(local, now + 62_000);
		expect((await om.alertConditions(link, now + 62_000)).conditions).toEqual([]);

		state.status = 500;
		await om.readNow(local, now + 72_000);
		result = await om.alertConditions(link, now + 72_000);
		expect(result.conditions.map((c) => `${c.rule} ${c.target}`)).toEqual([`metrics_endpoint om-endpoint:${local}`]);

		// A read by an agent that is offline says so.
		const remoteState = await om.readNow(remote, now);
		expect(remoteState?.error).toBe("The agent is offline.");
		om.stop();
	});

	test("rules watch percentiles of histograms and ratios of sums", async () => {
		await sql`DELETE FROM om_endpoints`;
		const { state, fetcher } = exporter();
		const id = await createEndpoint({
			name: "svc-formula",
			url: "http://exporter.test/f",
			hostId: null,
			intervalSeconds: 10,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		const bucket = (le: string) => ({ key: `lat_bucket{le="${le}"}`, name: "lat_bucket", labels: { le }, kind: "counter" as const, help: "" });
		const code = (c: string) => ({ key: `hits_total{code="${c}"}`, name: "hits_total", labels: { code: c }, kind: "counter" as const, help: "" });
		await setSeries(id, [bucket("0.1"), bucket("0.5"), bucket("+Inf"), code("200"), code("500")]);
		const base = { op: "above" as const, minutes: 0, severity: "warning" as const, enabled: true, seriesId: null };
		const p50 = await saveAlertRule(null, {
			...base,
			name: "Slow",
			threshold: 0.05,
			formula: { of: { endpoint: id, name: "lat_bucket", labels: {} }, q: 0.5 },
		});
		const errors = await saveAlertRule(null, {
			...base,
			name: "Errors",
			threshold: 0.2,
			formula: { of: { endpoint: id, name: "hits_total", labels: { code: "500" } }, by: { endpoint: id, name: "hits_total", labels: {} } },
		});
		const om = new OpenMetrics(offlineHub, new OpenMetricsStore(RETENTION), () => {}, fetcher);
		await om.reload();
		const now = Date.now();
		const body = (a: number, b: number, c: number, ok: number, bad: number) =>
			`lat_bucket{le="0.1"} ${a}\nlat_bucket{le="0.5"} ${b}\nlat_bucket{le="+Inf"} ${c}\nhits_total{code="200"} ${ok}\nhits_total{code="500"} ${bad}\n`;
		state.body = body(0, 0, 0, 0, 0);
		await om.readNow(id, now);
		expect((await om.alertConditions((p) => p, now)).unknown.has(`om-rule:${p50}`)).toBe(true);
		// In 10 seconds, 50 of 100 requests under 0.1 s, and 1 error in 4 requests.
		state.body = body(50, 90, 100, 3, 1);
		await om.readNow(id, now + 10_000);
		const result = await om.alertConditions((p) => p, now + 10_000);
		expect(result.conditions).toEqual([
			expect.objectContaining({
				target: `om-rule:${errors}`,
				title: "Errors: 0.25 is above 0.2",
				detail: 'hits_total{code="500"} divided by all hits_total on svc-formula',
			}),
			expect.objectContaining({ target: `om-rule:${p50}`, title: "Slow: 0.1 is above 0.05", detail: "p50 of lat on svc-formula" }),
		]);
		expect(om.latestOf({ seriesId: null, formula: { of: { endpoint: id, name: "lat_bucket", labels: {} }, q: 0.95 } })?.value).toBe(0.5);
		om.stop();
	});

	test("a new address forgets the counts of the old one, and endpoints removed with their host stop", async () => {
		await sql`DELETE FROM om_endpoints`;
		const { state, fetcher } = exporter();
		const { host } = await createHost("svc-moving-host");
		const e = {
			name: "svc-move",
			url: "http://one.test/m",
			hostId: null,
			intervalSeconds: 10,
			auth: { kind: "none" as const },
			insecure: false,
			enabled: true,
		};
		const id = await createEndpoint(e);
		await setSeries(id, [series("jobs_total", "counter")]);
		const [jobs] = await listSeries(id);
		const om = new OpenMetrics(offlineHub, new OpenMetricsStore(RETENTION), () => {}, fetcher);
		await om.reload();
		const t0 = Date.now();
		state.body = "# TYPE jobs counter\njobs_total 5000\n";
		await om.readNow(id, t0);
		await updateEndpoint(id, { ...e, url: "http://two.test/m" });
		await om.reload();
		// The other exporter counts from 10. Without forgetting, this would read as a reset of 10 in 10 seconds.
		state.body = "# TYPE jobs counter\njobs_total 10\n";
		await om.readNow(id, t0 + 10_000);
		expect(om.latestValue(jobs!.id)).toBeNull();
		state.body = "# TYPE jobs counter\njobs_total 30\n";
		await om.readNow(id, t0 + 20_000);
		expect(om.latestValue(jobs!.id)?.value).toBe(2);

		const onHost = await createEndpoint({ ...e, name: "svc-on-host", hostId: host.id });
		await om.start();
		expect(om.state(onHost)).toBeNull();
		await deleteHost(host.id);
		await om.reload();
		expect((await om.alertConditions((p) => p, Date.now())).unknown.has(`om-endpoint:${onHost}`)).toBe(false);
		expect(await om.readNow(onHost)).toBeNull();
		om.stop();
	});

	test("errors from agents read plainly", () => {
		expect(explainScrape(new AgentOffline())).toBe("The agent is offline.");
		expect(explainScrape(new Error("Unknown method metrics.read"))).toBe("Update the agent on this host to read metrics.");
		expect(explainScrape(new Error("HTTP 404"))).toBe("HTTP 404");
	});

	test("the engine uses the minutes and severity of each rule, and keeps alerts of unknown rules open", async () => {
		await sql`DELETE FROM alerts`;
		const alerting = new Alerting(createHub(), "https://ctl", Date.now() - 3_600_000);
		const condition = (minutes: number) => ({
			rule: "metric_rule" as const,
			target: "om-rule:991",
			hostId: null,
			title: "Latency: 2 is above 1",
			detail: "latency_seconds on api",
			link: "https://ctl/metrics/alerts/991",
			minutes,
			severity: "critical" as const,
		});
		let next: { conditions: ReturnType<typeof condition>[]; unknown: Set<string> } = { conditions: [condition(10)], unknown: new Set() };
		alerting.metricConditions = async () => next;
		// Hosts left by other test files raise alerts of their own. Only the metric rule matters here.
		const mine = <T extends { rule: string }>(list: T[]) => list.filter((a) => a.rule === "metric_rule");
		const run = async (at: number) => {
			const { opened, resolved } = await alerting.evaluate(at);
			return { opened: mine(opened), resolved: mine(resolved) };
		};
		const t0 = Date.now();
		expect((await run(t0)).opened).toEqual([]);
		// The rule's own 10 minutes, not the 5 of the Metric rules setting.
		expect((await run(t0 + 9 * 60_000)).opened).toEqual([]);
		const opened = (await run(t0 + 10 * 60_000)).opened;
		expect(opened).toEqual([expect.objectContaining({ rule: "metric_rule", target: "om-rule:991", severity: "critical" })]);

		// The endpoint cannot be read: the alert waits instead of resolving.
		next = { conditions: [], unknown: new Set(["om-rule:991"]) };
		expect((await run(t0 + 11 * 60_000)).resolved).toEqual([]);
		expect((await firingAlerts()).some((a) => a.target === "om-rule:991")).toBe(true);

		next = { conditions: [], unknown: new Set() };
		expect((await run(t0 + 12 * 60_000)).resolved.map((a) => a.target)).toEqual(["om-rule:991"]);

		// With Metric rules turned off, nothing opens.
		await saveRuleSetting("metric_rule", { ...defaultSetting("metric_rule"), enabled: false });
		next = { conditions: [condition(0)], unknown: new Set() };
		expect((await run(t0 + 13 * 60_000)).opened).toEqual([]);
		await saveRuleSetting("metric_rule", defaultSetting("metric_rule"));
	});

	test("lines of one metric are named by the labels that tell them apart", () => {
		const s = (key: string, labels: Record<string, string> = {}): StoredSeries => ({
			id: 1,
			endpointId: 1,
			key,
			name: key.split("{")[0]!,
			labels,
			kind: "gauge",
			help: "",
		});
		const ok = s('http_requests_total{code="200",method="GET"}', { code: "200", method: "GET" });
		const bad = s('http_requests_total{code="500",method="GET"}', { code: "500", method: "GET" });
		const post = s('http_requests_total{code="500",method="POST"}', { code: "500", method: "POST" });
		expect(
			lineLabels([
				{ series: ok, label: "" },
				{ series: bad, label: "" },
				{ series: post, label: "" },
			]),
		).toEqual(["200 | GET", "500 | GET", "500 | POST"]);
		expect(
			lineLabels([
				{ series: ok, label: "" },
				{ series: bad, label: "Errors" },
			]),
		).toEqual(["200", "Errors"]);
		expect(
			lineLabels([
				{ series: s("a"), label: "" },
				{ series: s('b{x="1"}', { x: "1" }), label: "" },
			]),
		).toEqual(["a", 'b{x="1"}']);
		expect(lineLabels([{ series: ok, label: "" }])).toEqual([ok.key]);
	});
});

describe("metrics pages", () => {
	const { app } = testApp();
	// Sign ins are rate limited, so later tests share one admin.
	let shared: SignedIn | undefined;
	const sharedAdmin = async () => (shared ??= await signIn(app));
	let server: ReturnType<typeof Bun.serve>;
	beforeAll(async () => {
		await sql`DELETE FROM om_endpoints`;
		await sql`DELETE FROM om_boards`;
		server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () =>
				new Response('# HELP jobs_done_total Jobs done.\n# TYPE jobs_done_total counter\njobs_done_total{queue="mail"} 12\n# TYPE workers gauge\nworkers 3\n', {
					headers: { "Content-Type": "text/plain; version=0.0.4" },
				}),
		});
	});
	afterAll(async () => {
		server.stop(true);
		await sql`DELETE FROM om_endpoints`;
		await sql`DELETE FROM om_boards`;
	});

	test("admins add endpoints, pick series and build boards that others can read but not change", async () => {
		const admin = await signIn(app);
		const url = `http://127.0.0.1:${server.port}/metrics`;

		const bad = await post(
			app,
			"/metrics/endpoints",
			{ _csrf: admin.csrf, name: "jobs", url: "ftp://x/metrics", host: "controller", interval: "30", auth: "none", enabled: "1" },
			admin.cookie,
		);
		expect(bad.status).toBe(400);
		expect(await bad.text()).toContain("http");
		const noToken = await post(
			app,
			"/metrics/endpoints",
			{ _csrf: admin.csrf, name: "jobs", url, host: "controller", interval: "30", auth: "bearer", enabled: "1" },
			admin.cookie,
		);
		expect(await noToken.text()).toContain("Enter the token.");
		const newline = await post(
			app,
			"/metrics/endpoints",
			{ _csrf: admin.csrf, name: "jobs", url, host: "controller", interval: "30", auth: "bearer", auth_secret: "abc\r\nX-Evil: 1", enabled: "1" },
			admin.cookie,
		);
		expect(await newline.text()).toContain("cannot hold line breaks");
		const colon = await post(
			app,
			"/metrics/endpoints",
			{ _csrf: admin.csrf, name: "jobs", url, host: "controller", interval: "30", auth: "basic", auth_user: "a:b", auth_secret: "pw", enabled: "1" },
			admin.cookie,
		);
		expect(await colon.text()).toContain("cannot hold a colon");
		const odd = await post(
			app,
			"/metrics/endpoints",
			{ _csrf: admin.csrf, name: "jobs", url, host: "controller", interval: "7", auth: "none", enabled: "1" },
			admin.cookie,
		);
		expect(odd.status).toBe(400);

		const created = await post(
			app,
			"/metrics/endpoints",
			{ _csrf: admin.csrf, name: "jobs", url, host: "controller", interval: "30", auth: "none", enabled: "1" },
			admin.cookie,
		);
		expect(created.status).toBe(303);
		const endpointPath = created.headers.get("location")!;
		expect(endpointPath).toMatch(/^\/metrics\/endpoints\/\d+$/);

		const picker = await (await get(app, endpointPath, admin.cookie)).text();
		expect(picker).toContain("jobs_done_total");
		expect(picker).toContain("jobs_done_total{queue=&quot;mail&quot;}");
		expect(picker).toContain("counter, kept per second");
		expect(picker).toContain("Jobs done.");

		const picked = await post(app, `${endpointPath}/series`, { _csrf: admin.csrf, keep: 'jobs_done_total{queue="mail"}' }, admin.cookie);
		expect(picked.status).toBe(303);
		const [stored] = await listSeries(Number(endpointPath.split("/").pop()));
		expect(stored).toMatchObject({
			key: 'jobs_done_total{queue="mail"}',
			name: "jobs_done_total",
			labels: { queue: "mail" },
			kind: "counter",
			help: "Jobs done.",
		});

		const board = await post(app, "/metrics/boards", { _csrf: admin.csrf, name: "Workers" }, admin.cookie);
		expect(board.status).toBe(303);
		const boardPath = board.headers.get("location")!;
		const duplicate = await post(app, "/metrics/boards", { _csrf: admin.csrf, name: "Workers" }, admin.cookie);
		expect(await duplicate.text()).toContain("already exists");
		const panel = await post(
			app,
			`${boardPath}/panels`,
			{ _csrf: admin.csrf, title: "Jobs", unit: "persec", width: "full", series: String(stored!.id), [`label:${stored!.id}`]: "Mail" },
			admin.cookie,
		);
		expect(panel.status).toBe(303);

		const oddBar = await post(
			app,
			`${boardPath}/panels`,
			{ _csrf: admin.csrf, title: "Jobs per hour", unit: "number", width: "half", style: "bars", bar: "7", series: String(stored!.id) },
			admin.cookie,
		);
		expect(await oddBar.text()).toContain("Pick how much time each bar covers.");
		const bars = await post(
			app,
			`${boardPath}/panels`,
			{ _csrf: admin.csrf, title: "Jobs per hour", unit: "number", width: "half", style: "stacked", bar: "3600", series: String(stored!.id) },
			admin.cookie,
		);
		expect(bars.status).toBe(303);
		const first = await get(app, "/metrics", admin.cookie);
		expect(first.status).toBe(303);
		expect(first.headers.get("location")).toBe(boardPath);
		const boardPage = await (await get(app, boardPath, admin.cookie)).text();
		expect(boardPage).toContain("om-panel-full");
		expect(boardPage).toContain("Add panel");
		const data = await (await get(app, `${boardPath}/data.json?range=1h`, admin.cookie)).json();
		expect(data.panels).toEqual([
			expect.objectContaining({ unit: "persec", style: "lines", bar: 0, lines: [expect.objectContaining({ label: "Mail", counter: true })] }),
			expect.objectContaining({ style: "stacked", bar: 3600 }),
		]);

		const viewer = await signIn(app, { role: "viewer" });
		const seen = await (await get(app, boardPath, viewer.cookie)).text();
		expect(seen).toContain("Jobs");
		expect(seen).not.toContain("Add panel");
		expect(seen).not.toContain("/metrics/endpoints");
		expect((await get(app, "/metrics/endpoints", viewer.cookie)).status).toBe(403);
		expect((await get(app, endpointPath, viewer.cookie)).status).toBe(403);
		expect((await get(app, `${boardPath}/panels/new`, viewer.cookie)).status).toBe(403);
		expect((await post(app, "/metrics/boards", { _csrf: viewer.csrf, name: "Mine" }, viewer.cookie)).status).toBe(403);

		// An account limited to some hosts does not see what the controller reads.
		const { host } = await createHost("om-limited-host");
		const limited = await signIn(app, { role: "viewer", hosts: [host.id] });
		const limitedData = await (await get(app, `${boardPath}/data.json?range=1h`, limited.cookie)).json();
		expect(limitedData.panels).toEqual([]);
		expect(await (await get(app, boardPath, limited.cookie)).text()).toContain("2 panels show hosts this account does not see.");

		// Long series names fit, though other forms stay small.
		const long = { _csrf: admin.csrf, keep: Array.from({ length: 200 }, (_, i) => `x_total{${"label".repeat(60)}="${i}"}`).join("\n") };
		expect((await post(app, `${endpointPath}/series`, long, admin.cookie)).status).not.toBe(413);
		expect((await post(app, "/metrics/boards", { _csrf: admin.csrf, name: "x".repeat(70_000) }, admin.cookie)).status).toBe(413);

		// Removing the series takes its panel line with it.
		expect((await post(app, `${endpointPath}/series`, { _csrf: admin.csrf }, admin.cookie)).status).toBe(303);
		expect(await listSeries(Number(endpointPath.split("/").pop()))).toEqual([]);
		const empty = await (await get(app, `${boardPath}/data.json?range=1h`, admin.cookie)).json();
		expect(empty.panels[0].lines).toEqual([]);
	});

	test("a panel that mixes hosts shows an account limited to some hosts only their lines", async () => {
		await sql`DELETE FROM om_endpoints`;
		const { host: a, token: ta } = await createHost("om-host-a");
		const { host: b, token: tb } = await createHost("om-host-b");
		await enrollHost(ta, "a");
		await enrollHost(tb, "b");
		const ea = await createEndpoint({
			name: "om-a",
			url: "http://localhost:1/m",
			hostId: a.id,
			intervalSeconds: 30,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		const eb = await createEndpoint({
			name: "om-b",
			url: "http://localhost:2/m",
			hostId: b.id,
			intervalSeconds: 30,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		await setSeries(ea, [series("load", "gauge")]);
		await setSeries(eb, [series("load", "gauge")]);
		const [sa] = await listSeries(ea);
		const [sb] = await listSeries(eb);
		const boardId = await createBoard("om-mixed");
		await savePanel(boardId, null, {
			title: "Load",
			unit: "number",
			width: "half",
			series: [
				{ seriesId: sa!.id, label: "A" },
				{ seriesId: sb!.id, label: "B" },
			],
		});

		const operator = await signIn(app, { role: "operator", hosts: [a.id] });
		const data = await (await get(app, `/metrics/boards/${boardId}/data.json?range=1h`, operator.cookie)).json();
		expect(data.panels[0].lines.map((l: { label: string }) => l.label)).toEqual(["A"]);
		const admin = await signIn(app);
		const all = await (await get(app, `/metrics/boards/${boardId}/data.json?range=1h`, admin.cookie)).json();
		expect(all.panels[0].lines.map((l: { label: string }) => l.label)).toEqual(["A", "B"]);
		// Operators cannot change endpoints or rules, even on their hosts.
		expect((await get(app, `/metrics/endpoints/${ea}/edit`, operator.cookie)).status).toBe(403);
		expect((await post(app, `/metrics/endpoints/${ea}/delete`, { _csrf: operator.csrf }, operator.cookie)).status).toBe(403);
		expect(
			(
				await post(
					app,
					"/metrics/alerts",
					{ _csrf: operator.csrf, name: "x", series: String(sa!.id), op: "above", threshold: "1", minutes: "1" },
					operator.cookie,
				)
			).status,
		).toBe(403);
	});
	test("boards mark changes of the stacks they pick, for accounts that see the host", async () => {
		await sql`DELETE FROM om_endpoints`;
		const { host: a, token: ta } = await createHost("om-mark-a");
		const { host: b, token: tb } = await createHost("om-mark-b");
		await enrollHost(ta, "mark-a");
		await enrollHost(tb, "mark-b");
		const stack = (hostId: number, name: string) =>
			createStack({
				hostId,
				name,
				directory: null,
				file: "compose.yaml",
				adopted: false,
				compose: "services: {}\n",
				env: "",
				message: "First",
				userId: null,
				deployed: false,
			});
		const shop = await stack(a.id, "shop");
		const mail = await stack(b.id, "mail");
		const other = await stack(a.id, "other");
		const ea = await createEndpoint({
			name: "om-mark",
			url: "http://localhost:1/m",
			hostId: a.id,
			intervalSeconds: 30,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		await setSeries(ea, [series("load", "gauge")]);
		const [load] = await listSeries(ea);

		const admin = await signIn(app);
		const form = await (await get(app, "/metrics/boards/new", admin.cookie)).text();
		expect(form).toContain("Mark changes of stacks");
		expect(form).toContain("mark-a");
		const created = await post(app, "/metrics/boards", { _csrf: admin.csrf, name: "Shop", stack: [String(shop.id), String(mail.id), "999999"] }, admin.cookie);
		expect(created.status).toBe(303);
		const boardPath = created.headers.get("location")!;
		const boardId = Number(boardPath.split("/").pop());
		expect(await boardStacks(boardId)).toEqual([shop.id, mail.id].sort((x, y) => x - y));
		expect(
			(await post(app, `${boardPath}/panels`, { _csrf: admin.csrf, title: "Load", unit: "number", width: "half", series: String(load!.id) }, admin.cookie))
				.status,
		).toBe(303);

		const deploy = await createDeploy(shop.id, 1, "deploy", null);
		await finishDeploy(deploy, "ok", "");
		const failed = await createDeploy(mail.id, null, "restart", null);
		await finishDeploy(failed, "failed", "");
		await finishDeploy(await createDeploy(shop.id, null, "pull", null), "ok", "");
		await finishDeploy(await createDeploy(other.id, null, "restart", null), "ok", "");

		expect(await (await get(app, boardPath, admin.cookie)).text()).toContain("Thin lines mark changes of stacks.");
		const data = await (await get(app, `${boardPath}/data.json?range=1h`, admin.cookie)).json();
		expect(data.marks).toEqual([
			expect.objectContaining({ id: failed, stack: "mail", host: "om-mark-b", action: "restart", status: "failed", version: null, by: null }),
			expect.objectContaining({ id: deploy, stack: "shop", host: "om-mark-a", action: "deploy", status: "ok", version: 1, message: "First" }),
		]);
		expect(Math.abs(data.marks[0].at - Date.now() / 1000)).toBeLessThan(60);
		const now = Math.floor(Date.now() / 1000);
		const before = await (await get(app, `${boardPath}/data.json?from=${now - 7200}&to=${now - 3600}`, admin.cookie)).json();
		expect(before.marks).toEqual([]);

		// An operator of one host sees that host's changes only.
		const operator = await signIn(app, { role: "operator", hosts: [a.id] });
		const limited = await (await get(app, `${boardPath}/data.json?range=1h`, operator.cookie)).json();
		expect(limited.marks.map((m: { stack: string }) => m.stack)).toEqual(["shop"]);

		// Saving the settings keeps what was ticked, and unticking stops the marks.
		const settings = await (await get(app, `${boardPath}/edit`, admin.cookie)).text();
		expect(settings).toMatch(new RegExp(`value="${shop.id}"\\s+checked`));
		expect((await post(app, boardPath, { _csrf: admin.csrf, name: "Shop", stack: String(mail.id) }, admin.cookie)).status).toBe(303);
		expect(await boardStacks(boardId)).toEqual([mail.id]);
		const after = await (await get(app, `${boardPath}/data.json?range=1h`, admin.cookie)).json();
		expect(after.marks.map((m: { stack: string }) => m.stack)).toEqual(["mail"]);
	});

	test("big number panels keep what they show, and a quarter width", async () => {
		const admin = await sharedAdmin();
		const ea = await createEndpoint({
			name: "om-stat",
			url: "http://localhost:3/m",
			hostId: null,
			intervalSeconds: 30,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		await setSeries(ea, [series("invoices_total", "counter")]);
		const [invoices] = await listSeries(ea);
		const boardId = await createBoard("om-stats");
		const saved = await post(
			app,
			`/metrics/boards/${boardId}/panels`,
			{ _csrf: admin.csrf, title: "Invoices", unit: "number", width: "quarter", style: "stat", stat: "total", series: String(invoices!.id) },
			admin.cookie,
		);
		expect(saved.status).toBe(303);
		const odd = await post(
			app,
			`/metrics/boards/${boardId}/panels`,
			{ _csrf: admin.csrf, title: "Odd", unit: "number", width: "tiny", style: "stat", stat: "most", series: String(invoices!.id) },
			admin.cookie,
		);
		expect(odd.status).toBe(303);
		expect((await listPanels(boardId)).map((p) => [p.style, p.width, p.stat])).toEqual([
			["stat", "quarter", "total"],
			["stat", "half", "last"],
		]);
		const page = await (await get(app, `/metrics/boards/${boardId}`, admin.cookie)).text();
		expect(page).toContain("om-panel-quarter");
		expect(page).toContain('data-om-style="stat"');
		expect(page).toContain('class="om-stat"');
		const data = await (await get(app, `/metrics/boards/${boardId}/data.json?range=24h`, admin.cookie)).json();
		expect(data.panels[0]).toMatchObject({ style: "stat", stat: "total" });
		expect(data.marks).toEqual([]);
		const edit = await (await get(app, `/metrics/boards/${boardId}/panels/${data.panels[0].id}`, admin.cookie)).text();
		expect(edit).toMatch(/value="total"\s+selected/);
		expect(edit).toMatch(/value="quarter"\s+selected/);
	});
	test("panels draw calculated lines: sums, ratios and percentiles worked out on the controller", async () => {
		const admin = await sharedAdmin();
		const id = await createEndpoint({
			name: "om-calc",
			url: "http://localhost:4/m",
			hostId: null,
			intervalSeconds: 10,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		const counter = (name: string, labels: Record<string, string>) => ({
			key: `${name}{${Object.entries(labels)
				.map(([k, v]) => `${k}="${v}"`)
				.join(",")}}`,
			name,
			labels,
			kind: "counter" as const,
			help: "",
		});
		await setSeries(id, [
			counter("req_total", { code: "200" }),
			counter("req_total", { code: "500" }),
			counter("lat_bucket", { le: "1" }),
			counter("lat_bucket", { le: "+Inf" }),
		]);
		const kept = await listSeries(id);
		const byKey = new Map(kept.map((x) => [x.key, x.id]));
		const store = new OpenMetricsStore(RETENTION);
		const t = Math.floor(Date.now() / 1000) - 120;
		store.add(byKey.get('req_total{code="200"}')!, t, 3);
		store.add(byKey.get('req_total{code="500"}')!, t, 1);
		store.add(byKey.get('lat_bucket{le="1"}')!, t, 8);
		store.add(byKey.get('lat_bucket{le="+Inf"}')!, t, 10);
		await store.flush();

		const boardId = await createBoard("om-calc-board");
		const path = `/metrics/boards/${boardId}/panels`;
		const all = JSON.stringify({ endpoint: id, name: "req_total", labels: {} });
		const errors = JSON.stringify({ endpoint: id, name: "req_total", labels: { code: "500" } });
		const latency = JSON.stringify({ endpoint: id, name: "lat_bucket", labels: {} });
		const form = await (await get(app, `${path}/new`, admin.cookie)).text();
		expect(form).toContain("Calculated lines");
		expect(form).toContain("All of req_total, 2 series added up");
		expect(form).toContain("om-calc, histograms");

		// Add line stays on the form, carrying the line along.
		const added = await post(app, path, { _csrf: admin.csrf, title: "", unit: "number", intent: "add", new_of: all, new_label: "All" }, admin.cookie);
		expect(added.status).toBe(200);
		const page = await added.text();
		expect(page).toContain("all req_total");
		expect(page).toContain(`name="calc" value="${Bun.escapeHTML(JSON.stringify({ of: JSON.parse(all), by: null, q: null }))}"`);
		const noPercentile = await post(app, path, { _csrf: admin.csrf, title: "x", unit: "number", intent: "add", new_of: latency }, admin.cookie);
		expect(await noPercentile.text()).toContain("Pick a percentile");
		const notHistogram = await post(app, path, { _csrf: admin.csrf, title: "x", unit: "number", new_of: all, new_q: "0.95" }, admin.cookie);
		expect(await notHistogram.text()).toContain("A percentile is worked out from a histogram");

		// Saving keeps the carried lines and adds the one filled in.
		const carried = [JSON.stringify({ of: JSON.parse(all), by: null, q: null }), JSON.stringify({ of: JSON.parse(latency), by: null, q: 0.5 })];
		const saved = await post(
			app,
			path,
			{
				_csrf: admin.csrf,
				title: "Requests",
				unit: "number",
				width: "full",
				calc: carried,
				"calc_label:0": "All",
				"calc_label:1": "",
				new_of: errors,
				new_by: all,
				new_label: "Error ratio",
			},
			admin.cookie,
		);
		expect(saved.status).toBe(303);
		const [panel] = await listPanels(boardId);
		expect(panel!.series).toEqual([]);
		expect(panel!.calcs.map((c) => c.label)).toEqual(["All", "", "Error ratio"]);
		const removed = await post(
			app,
			`${path}/${panel!.id}`,
			{ _csrf: admin.csrf, title: "Requests", unit: "number", calc: carried, intent: "remove:0" },
			admin.cookie,
		);
		expect(removed.status).toBe(200);
		expect(await removed.text()).not.toContain('value="All"');

		const data = await (await get(app, `/metrics/boards/${boardId}/data.json?range=1h`, admin.cookie)).json();
		const lines = data.panels[0].lines as { label: string; counter: boolean; values: (number | null)[] }[];
		expect(lines.map((l) => [l.label, l.counter])).toEqual([
			["All", true],
			["p50 of lat", false],
			["Error ratio", false],
		]);
		const at = (k: number) => lines[k]!.values.find((v) => v !== null);
		expect(at(0)).toBe(4);
		expect(at(1)).toBeCloseTo(0.625);
		expect(at(2)).toBe(0.25);

		// A rule watches a percentile, and the list says what it watches.
		const rule = await post(
			app,
			"/metrics/alerts",
			{
				_csrf: admin.csrf,
				name: "Slow requests",
				series: latency,
				q: "0.99",
				by: "",
				op: "above",
				threshold: "0.5",
				minutes: "5",
				severity: "warning",
				enabled: "1",
			},
			admin.cookie,
		);
		expect(rule.status).toBe(303);
		expect(await (await get(app, "/metrics/alerts", admin.cookie)).text()).toContain("p99 of lat");
		const plainRule = await post(
			app,
			"/metrics/alerts",
			{
				_csrf: admin.csrf,
				name: "Errors",
				series: String(byKey.get('req_total{code="500"}')),
				by: all,
				q: "",
				op: "above",
				threshold: "0.1",
				minutes: "5",
				severity: "warning",
				enabled: "1",
			},
			admin.cookie,
		);
		expect(plainRule.status).toBe(303);
		const rules = await (await get(app, "/metrics/alerts", admin.cookie)).text();
		expect(rules).toContain(Bun.escapeHTML('req_total{code="500"} divided by all req_total'));
		// Editing it shows the series it divides, so saving keeps it.
		const ruleId = rules.match(/href="\/metrics\/alerts\/(\d+)">Errors</)![1];
		const editing = await (await get(app, `/metrics/alerts/${ruleId}`, admin.cookie)).text();
		expect(editing).toMatch(new RegExp(`value="${byKey.get('req_total{code="500"}')}"\\s+selected`));

		// Removing the endpoint takes the calculated lines and rules that read from it.
		expect((await post(app, `/metrics/endpoints/${id}/delete`, { _csrf: admin.csrf }, admin.cookie)).status).toBe(303);
		expect((await listPanels(boardId))[0]!.calcs).toEqual([]);
		expect(await (await get(app, "/metrics/alerts", admin.cookie)).text()).not.toContain("Slow requests");
		expect(await sql`SELECT id FROM om_alert_rules WHERE name IN ('Slow requests', 'Errors')`).toEqual([]);
	});

	test("boards export to a file and import here or elsewhere, leaving out what is missing", async () => {
		const admin = await sharedAdmin();
		const id = await createEndpoint({
			name: "om-file",
			url: "http://localhost:5/m",
			hostId: null,
			intervalSeconds: 30,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		await setSeries(id, [series("load", "gauge"), series("jobs_total", "counter")]);
		const [jobs, load] = await listSeries(id);
		const boardId = await createBoard("om-file-board");
		await savePanel(boardId, null, {
			title: "Load",
			unit: "number",
			width: "quarter",
			style: "stat",
			stat: "total",
			series: [{ seriesId: load!.id, label: "Now" }],
			calcs: [{ label: "Jobs", formula: { of: { endpoint: id, name: "jobs_total", labels: {} } } }],
		});
		expect((await get(app, `/metrics/boards/${boardId}/export.json`, (await signIn(app, { role: "viewer" })).cookie)).status).toBe(403);
		const exported = await get(app, `/metrics/boards/${boardId}/export.json`, admin.cookie);
		expect(exported.headers.get("content-disposition")).toBe('attachment; filename="om-file-board.json"');
		const file = await exported.json();
		expect(file).toMatchObject({
			format: "rabbithop-board",
			version: 1,
			name: "om-file-board",
			panels: [
				{
					title: "Load",
					width: "quarter",
					style: "stat",
					stat: "total",
					lines: [{ label: "Now", endpoint: "om-file", series: "load" }],
					calcs: [{ label: "Jobs", of: { endpoint: "om-file", name: "jobs_total", labels: {} }, by: null, q: null }],
				},
			],
		});
		expect(jobs!.key).toBe("jobs_total");

		const upload = (body: string) => {
			const form = new FormData();
			form.set("_csrf", admin.csrf);
			form.set("file", new Blob([body], { type: "application/json" }), "board.json");
			return app.handle(new Request(`${ORIGIN}/metrics/boards/import`, { method: "POST", headers: { Origin: ORIGIN, Cookie: admin.cookie }, body: form }));
		};
		const again = await upload(JSON.stringify(file));
		expect(again.status).toBe(303);
		const copy = Number(again.headers.get("location")!.split("/").pop());
		const [panel] = await listPanels(copy);
		expect(panel).toMatchObject({ title: "Load", width: "quarter", style: "stat", stat: "total", series: [{ seriesId: load!.id, label: "Now" }] });
		expect(panel!.calcs).toEqual([{ label: "Jobs", formula: { of: { endpoint: id, name: "jobs_total", labels: {} }, by: null, q: null } }]);
		expect(await (await get(app, `/metrics/boards/${copy}`, admin.cookie)).text()).toContain("om-file-board 2");

		// Another install has other endpoints: what cannot be drawn is left out, and said so.
		file.panels.push({ title: "Gone", unit: "number", lines: [{ label: "", endpoint: "elsewhere", series: "x" }], calcs: [] });
		file.panels[0].lines.push({ label: "", endpoint: "om-file", series: "not_kept" });
		file.stacks = [{ host: "nowhere", stack: "shop" }];
		const partial = await upload(JSON.stringify(file));
		expect(partial.status).toBe(303);
		const shown = await (await get(app, partial.headers.get("location")!, admin.cookie)).text();
		expect(shown).toContain("Imported om-file-board 3 with 1 panel. Left out not_kept of Load, as om-file does not keep it");
		expect(shown).toContain("the panel Gone, as none of its lines can be drawn here");
		expect(shown).toContain("changes of the stack shop on nowhere, as it is not here");

		const bad = await upload("{nope");
		expect(bad.status).toBe(400);
		expect(await bad.text()).toContain("The file is not a board file.");
		expect(await (await upload(JSON.stringify({ format: "other" }))).text()).toContain("This is not a board file exported from RabbitHop.");
	});

	test("a metric kept whole in the picker keeps all its series, and imports keep what they read", async () => {
		const admin = await sharedAdmin();
		const body = { text: "" };
		const shop = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => new Response(body.text, { headers: { "Content-Type": "text/plain; version=0.0.4" } }),
		});
		try {
			body.text = [
				"# HELP shop_req Requests.",
				"# TYPE shop_req counter",
				'shop_req_total{status="2xx"} 5',
				'shop_req_total{status="4xx"} 1',
				"# TYPE shop_lat histogram",
				'shop_lat_bucket{le="0.1"} 1',
				'shop_lat_bucket{le="+Inf"} 2',
				"shop_lat_sum 0.3",
				"shop_lat_count 2",
				"# TYPE shop_temp gauge",
				'shop_temp{room="a"} 1',
				'shop_temp{room="b"} 2',
				"",
			].join("\n");
			const id = await createEndpoint({
				name: "om-whole",
				url: `http://127.0.0.1:${shop.port}/metrics`,
				hostId: null,
				intervalSeconds: 30,
				auth: { kind: "none" },
				insecure: false,
				enabled: true,
			});
			const save = await post(app, `/metrics/endpoints/${id}/series`, { _csrf: admin.csrf, whole: "shop_req", keep: 'shop_temp{room="a"}' }, admin.cookie);
			expect(save.status).toBe(303);
			expect((await listSeries(id)).map((s) => s.key).sort()).toEqual(['shop_req_total{status="2xx"}', 'shop_req_total{status="4xx"}', 'shop_temp{room="a"}']);
			expect(await keptMetrics(id)).toEqual(["shop_req"]);
			const page = await (await get(app, `/metrics/endpoints/${id}`, admin.cookie)).text();
			expect(page).toMatch(/value="shop_req" data-om-whole\s+checked/);
			expect(page).toContain("1 metric kept whole, with new series added as they appear");

			// Not kept whole any more: the series stay ticked as they were.
			await post(app, `/metrics/endpoints/${id}/series`, { _csrf: admin.csrf, keep: ['shop_req_total{status="2xx"}'] }, admin.cookie);
			expect(await keptMetrics(id)).toEqual([]);
			expect((await listSeries(id)).map((s) => s.key)).toEqual(['shop_req_total{status="2xx"}']);

			const upload = async (path: string, file: unknown) => {
				const form = new FormData();
				form.set("_csrf", admin.csrf);
				form.set("keep", "1");
				form.set("file", new Blob([JSON.stringify(file)], { type: "application/json" }), "file.json");
				const res = await app.handle(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { Origin: ORIGIN, Cookie: admin.cookie }, body: form }));
				expect(res.status).toBe(303);
				return { res, page: await (await get(app, res.headers.get("location")!, admin.cookie)).text() };
			};
			const sel = (name: string, labels: Record<string, string> = {}) => ({ endpoint: "om-whole", name, labels });
			const board = await upload("/metrics/boards/import", {
				format: "rabbithop-board",
				version: 1,
				name: "om-whole-board",
				stacks: [],
				panels: [
					{
						title: "Shop",
						unit: "number",
						lines: [{ label: "Room b", endpoint: "om-whole", series: 'shop_temp{room="b"}' }],
						calcs: [
							{ label: "Errors", of: sel("shop_req_total", { status: "5xx" }), by: sel("shop_req_total"), q: null },
							{ label: "p95", of: sel("shop_lat_bucket"), by: null, q: 0.95 },
							{ label: "Later", of: sel("shop_new_total"), by: null, q: null },
						],
					},
				],
			});
			expect(board.page).toContain("Imported om-whole-board with 1 panel. Om-whole does not serve shop_new_total yet.");
			expect(await keptMetrics(id)).toEqual(["shop_lat", "shop_req"]);
			const keys = (await listSeries(id)).map((s) => s.key).sort();
			expect(keys).toEqual([
				'shop_lat_bucket{le="+Inf"}',
				'shop_lat_bucket{le="0.1"}',
				"shop_lat_count",
				"shop_lat_sum",
				'shop_req_total{status="2xx"}',
				'shop_req_total{status="4xx"}',
				'shop_temp{room="b"}',
			]);
			const [panel] = await listPanels(Number(board.res.headers.get("location")!.split("/").pop()));
			expect(panel!.series).toHaveLength(1);
			expect(panel!.calcs).toHaveLength(3);

			const rules = await upload("/metrics/alerts/import", {
				format: "rabbithop-alert-rules",
				version: 1,
				rules: [{ name: "om-whole Room a", series: { endpoint: "om-whole", series: 'shop_temp{room="a"}' }, formula: null, op: "above", threshold: 5 }],
			});
			expect(rules.page).toContain("Imported 1 rule.");
			expect((await listSeries(id)).map((s) => s.key)).toContain('shop_temp{room="a"}');
		} finally {
			shop.stop(true);
		}
	});

	test("alert rules export to a file and import, leaving out missing endpoints and taken names", async () => {
		const admin = await sharedAdmin();
		const id = await createEndpoint({
			name: "om-rules-file",
			url: "http://localhost:6/m",
			hostId: null,
			intervalSeconds: 30,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		await setSeries(id, [series("om_rf_load", "gauge"), bucket("om_rf_lat_bucket", "1"), bucket("om_rf_lat_bucket", "+Inf")]);
		const load = (await listSeries(id)).find((s) => s.name === "om_rf_load")!;
		const lat = { endpoint: id, name: "om_rf_lat_bucket", labels: {} };
		await saveAlertRule(null, {
			name: "om-rf Load",
			seriesId: load.id,
			formula: null,
			op: "above",
			threshold: 4,
			minutes: 10,
			severity: "critical",
			enabled: true,
		});
		await saveAlertRule(null, {
			name: "om-rf Slow",
			seriesId: null,
			formula: { of: lat, by: null, q: 0.95 },
			op: "above",
			threshold: 0.5,
			minutes: 5,
			severity: "warning",
			enabled: false,
		});

		expect((await get(app, "/metrics/alerts/export.json", (await signIn(app, { role: "viewer" })).cookie)).status).toBe(403);
		const exported = await get(app, "/metrics/alerts/export.json", admin.cookie);
		expect(exported.headers.get("content-disposition")).toBe('attachment; filename="alert-rules.json"');
		const file = await exported.json();
		expect(file.format).toBe("rabbithop-alert-rules");
		const mine = file.rules.filter((r: { name: string }) => r.name.startsWith("om-rf "));
		expect(mine).toEqual([
			{
				name: "om-rf Load",
				series: { endpoint: "om-rules-file", series: "om_rf_load" },
				formula: null,
				op: "above",
				threshold: 4,
				minutes: 10,
				severity: "critical",
				enabled: true,
			},
			{
				name: "om-rf Slow",
				series: null,
				formula: { of: { endpoint: "om-rules-file", name: "om_rf_lat_bucket", labels: {} }, by: null, q: 0.95 },
				op: "above",
				threshold: 0.5,
				minutes: 5,
				severity: "warning",
				enabled: false,
			},
		]);

		const upload = async (body: string) => {
			const form = new FormData();
			form.set("_csrf", admin.csrf);
			form.set("file", new Blob([body], { type: "application/json" }), "rules.json");
			const res = await app.handle(
				new Request(`${ORIGIN}/metrics/alerts/import`, { method: "POST", headers: { Origin: ORIGIN, Cookie: admin.cookie }, body: form }),
			);
			expect(res.status).toBe(303);
			return await (await get(app, "/metrics/alerts", admin.cookie)).text();
		};
		// Importing the same rules again adds nothing, as their names are taken.
		const again = await upload(JSON.stringify({ ...file, rules: mine }));
		expect(again).toContain("Imported 0 rules. Left out om-rf Load, as a rule of that name exists, om-rf Slow, as a rule of that name exists.");

		const renamed = mine.map((r: { name: string }) => ({ ...r, name: r.name.replace("om-rf", "om-rf copy") }));
		renamed.push({ ...renamed[0], name: "om-rf Far", series: { endpoint: "elsewhere", series: "x" } });
		renamed.push({ ...renamed[1], name: "om-rf Not kept", formula: { ...renamed[1].formula, of: { ...renamed[1].formula.of, endpoint: "elsewhere" } } });
		const shown = await upload(JSON.stringify({ ...file, rules: renamed }));
		expect(shown).toContain("Imported 2 rules. Left out om-rf Far, as there is no endpoint named elsewhere, om-rf Not kept, as its endpoint is missing here.");
		const copies = (await listAlertRules()).filter((r) => r.name.startsWith("om-rf copy"));
		expect(copies.map(({ id: _, ...r }) => r)).toEqual([
			{ name: "om-rf copy Load", seriesId: load.id, formula: null, op: "above", threshold: 4, minutes: 10, severity: "critical", enabled: true },
			{
				name: "om-rf copy Slow",
				seriesId: null,
				formula: { of: lat, by: null, q: 0.95 },
				op: "above",
				threshold: 0.5,
				minutes: 5,
				severity: "warning",
				enabled: false,
			},
		]);

		expect(await upload("{nope")).toContain("The file is not a rules file.");
		expect(await upload(JSON.stringify({ format: "rabbithop-board", version: 1 }))).toContain("This is not an alert rules file exported from RabbitHop.");
	});
});
