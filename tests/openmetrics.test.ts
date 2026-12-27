import { describe, expect, test } from "bun:test";
import { Counter, Gauge, Histogram, Info, Registry, StateSet, Summary } from "@rabbit-company/openmetrics-client";
import { ExpositionError, kindOf, labelText, parseExposition, seriesKey } from "../src/shared/openmetrics.ts";
import { discover, MAX_BODY, MAX_KEY, read, scrapeProblem, type ScrapeTarget } from "../src/shared/scrape.ts";

/** What a real exporter serves, made by the OpenMetrics client library. */
function exporterText(): string {
	const registry = new Registry();
	const requests = new Counter({ name: "http_requests", help: "Requests served", labelNames: ["method", "path"], registry });
	requests.labels({ method: "GET", path: '/a "quoted"\npath\\x' }).inc(3);
	new Gauge({ name: "temperature", help: "Room temperature", unit: "celsius", registry }).set(-1.5);
	const latency = new Histogram({ name: "latency_seconds", help: "Latency", buckets: [0.1, 1], registry });
	latency.observe(0.05);
	latency.observe(0.5);
	new Summary({ name: "query", help: "Queries", quantiles: [0.5], registry }).observe(2);
	new Info({ name: "build", help: "Build", labelNames: ["version"], registry }).labels({ version: "1.5.0" }).set();
	new StateSet({ name: "state", help: "State", states: ["up", "down"], registry }).enableOnly("up");
	return registry.metricsText();
}

describe("parsing", () => {
	test("reads what an OpenMetrics library writes", () => {
		const { families, dropped } = parseExposition(exporterText());
		expect(dropped).toBe(0);
		const byName = new Map(families.map((f) => [f.name, f]));
		const requests = byName.get("http_requests")!;
		expect(requests).toMatchObject({ type: "counter", help: "Requests served" });
		const quoted = requests.samples.find((s) => s.name === "http_requests_total" && s.labels.method === "GET")!;
		expect(quoted.labels.path).toBe('/a "quoted"\npath\\x');
		expect(quoted.value).toBe(3);
		expect(byName.get("temperature_celsius")).toMatchObject({ type: "gauge", unit: "celsius", samples: [{ value: -1.5 }] });
		const buckets = byName.get("latency_seconds")!.samples.filter((s) => s.name === "latency_seconds_bucket");
		expect(buckets.map((s) => [s.labels.le, s.value])).toEqual([
			["0.1", 1],
			["1", 2],
			["+Inf", 2],
		]);
		expect(byName.get("query")!.samples.find((s) => s.labels.quantile === "0.5")?.value).toBe(2);
		expect(byName.get("build")).toMatchObject({ type: "info", samples: [{ name: "build_info", labels: { version: "1.5.0" }, value: 1 }] });
		expect(byName.get("state")!.samples.map((s) => [s.labels.state, s.value])).toEqual([
			["up", 1],
			["down", 0],
		]);
	});

	test("reads the Prometheus text format, with untyped metrics, special values and exemplars", () => {
		const text = [
			"# HELP node_load1 1m load average.",
			"# TYPE node_load1 gauge",
			"node_load1 0.42",
			'node_cpu_seconds_total{cpu="0",mode="idle"} 1.2e+06 1700000000000',
			'weird_metric{ a = "1" , b="2",} NaN',
			"up +Inf",
			"down -Inf",
			'with_exemplar_total 5 # {trace_id="abc"} 1.0',
			"",
			"# a comment that is not metadata",
		].join("\r\n");
		const { families } = parseExposition(text);
		const values = Object.fromEntries(families.flatMap((f) => f.samples.map((s) => [seriesKey(s.name, s.labels), s.value])));
		expect(values["node_load1"]).toBe(0.42);
		expect(values['node_cpu_seconds_total{cpu="0",mode="idle"}']).toBe(1_200_000);
		expect(Number.isNaN(values['weird_metric{a="1",b="2"}'])).toBe(true);
		expect(values.up).toBe(Number.POSITIVE_INFINITY);
		expect(values.down).toBe(Number.NEGATIVE_INFINITY);
		expect(values.with_exemplar_total).toBe(5);
		expect(families.find((f) => f.name === "node_load1")?.help).toBe("1m load average.");
	});

	test("refuses lines it cannot read, naming the line", () => {
		expect(() => parseExposition("good 1\nbad{x=1} 2")).toThrow(ExpositionError);
		expect(() => parseExposition("good 1\nbad{x=1} 2")).toThrow("Line 2");
		expect(() => parseExposition("metric not-a-number")).toThrow("not a number");
		expect(() => parseExposition('metric{a="open 1')).toThrow("not closed");
		expect(() => parseExposition("# TYPE x sometype\nx 1")).toThrow("Unknown type");
	});

	test("stops at the limit and counts what it left out", () => {
		const text = Array.from({ length: 10 }, (_, i) => `m{i="${i}"} ${i}`).join("\n");
		const parsed = parseExposition(text, 4);
		expect(parsed.families[0]!.samples).toHaveLength(4);
		expect(parsed.dropped).toBe(6);
	});

	test("the same series has the same key in any label order", () => {
		expect(seriesKey("m", { b: "2", a: "1" })).toBe(seriesKey("m", { a: "1", b: "2" }));
		expect(labelText({})).toBe("");
		expect(labelText({ a: 'x"y' })).toBe('{a="x\\"y"}');
		expect(kindOf("counter", "x_total")).toBe("counter");
		expect(kindOf("counter", "x_created")).toBe("gauge");
		expect(kindOf("histogram", "x_bucket")).toBe("counter");
		expect(kindOf("summary", "x")).toBe("gauge");
		expect(kindOf("gauge", "x")).toBe("gauge");
	});
});

describe("fetching", () => {
	const target = (url: string, extra: Partial<ScrapeTarget> = {}): ScrapeTarget => ({
		url,
		auth: { kind: "none" },
		insecure: false,
		timeoutMs: 2000,
		...extra,
	});

	test("lists what an endpoint serves and reads the chosen series", async () => {
		let seen: string | null = null;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				seen = req.headers.get("authorization");
				return new Response(exporterText(), { headers: { "Content-Type": "application/openmetrics-text" } });
			},
		});
		try {
			const url = `http://127.0.0.1:${server.port}/metrics`;
			const found = await discover(target(url, { auth: { kind: "bearer", token: "secret-token" } }));
			expect(seen!).toBe("Bearer secret-token");
			const all = found.families.flatMap((f) => f.series);
			// Timestamps of counters are not worth keeping, so they are not offered.
			expect(all.some((s) => s.name.endsWith("_created"))).toBe(false);
			expect(all.find((s) => s.name === "latency_seconds_count")?.kind).toBe("counter");
			expect(all.find((s) => s.name === "temperature_celsius")?.kind).toBe("gauge");
			const reading = await read(target(url, { auth: { kind: "basic", user: "me", password: "pw" } }), [
				"temperature_celsius",
				"latency_seconds_count",
				"gone",
			]);
			expect(seen!).toBe(`Basic ${Buffer.from("me:pw").toString("base64")}`);
			expect(reading.values).toEqual({ temperature_celsius: -1.5, latency_seconds_count: 2 });
		} finally {
			await server.stop(true);
		}
	});

	test("a read finds the series of metrics kept whole that were not asked for", async () => {
		const text = [
			"# TYPE req counter",
			'req_total{status="2xx"} 5',
			'req_total{status="5xx"} 1',
			'req_created{status="5xx"} 1700000000',
			"# TYPE temp gauge",
			"temp 3",
			"# TYPE other gauge",
			"other 1",
		].join("\n");
		const fetcher = (async () => new Response(`${text}\n`)) as unknown as typeof fetch;
		const reading = await read(target("http://exporter.test/metrics"), ['req_total{status="2xx"}', "other"], fetcher, ["req", "temp"]);
		expect(reading.values).toEqual({ 'req_total{status="2xx"}': 5, other: 1 });
		expect(reading.found).toEqual([
			{ key: 'req_total{status="5xx"}', name: "req_total", labels: { status: "5xx" }, value: 1, kind: "counter", help: "" },
			{ key: "temp", name: "temp", labels: {}, value: 3, kind: "gauge", help: "" },
		]);
		// Without metrics kept whole, a read answers as agents always did.
		expect((await read(target("http://exporter.test/metrics"), ["other"], fetcher)).found).toBeUndefined();
	});

	test("series too long to store are not offered", async () => {
		const text = `# TYPE ok gauge\nok 1\n# TYPE huge gauge\nhuge{path="${"a".repeat(MAX_KEY)}"} 2\n`;
		const fetcher = (async () => new Response(text)) as unknown as typeof fetch;
		const found = await discover(target("http://exporter.test/metrics"), fetcher);
		expect(found.families.map((f) => f.name)).toEqual(["ok"]);
		expect(found.dropped).toBe(1);
	});

	test("says why an endpoint cannot be read", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const path = new URL(req.url).pathname;
				if (path === "/denied") return new Response("no", { status: 401 });
				if (path === "/moved") return Response.redirect("http://elsewhere/metrics", 302);
				if (path === "/huge") return new Response(new Uint8Array(MAX_BODY + 10).fill(65));
				if (path === "/slow") return new Promise<Response>((resolve) => setTimeout(() => resolve(new Response("m 1")), 3000));
				return new Response("broken{ 1");
			},
		});
		const base = `http://127.0.0.1:${server.port}`;
		try {
			await expect(read(target(`${base}/denied`), [])).rejects.toThrow("refused the sign in");
			await expect(read(target(`${base}/moved`), [])).rejects.toThrow("redirects to http://elsewhere/metrics");
			await expect(read(target(`${base}/huge`), [])).rejects.toThrow("more than 10 MB");
			await expect(read(target(`${base}/slow`, { timeoutMs: 1000 }), [])).rejects.toThrow("No answer within 1 seconds");
			await expect(read(target(`${base}/broken`), [])).rejects.toThrow("Line 1");
		} finally {
			await server.stop(true);
		}
		expect(scrapeProblem(target("ftp://x/metrics"))).toContain("http://");
		expect(scrapeProblem(target("http://user:pw@x/metrics"))).toContain("sign in fields");
		expect(scrapeProblem(target("not a url"))).toContain("not a URL");
	});
});
