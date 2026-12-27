import { describe, expect, test } from "bun:test";
import {
	createBoard,
	createEndpoint,
	deleteEndpoint,
	getEndpoint,
	listPanels,
	listSeries,
	movePanel,
	OpenMetricsStore,
	readPanelWindow,
	readRange,
	saveAlertRule,
	listAlertRules,
	savePanel,
	setSeries,
} from "../src/controller/db/openmetrics.ts";
import { sql } from "../src/controller/db/index.ts";

const gauge = (key: string) => ({ key, name: key.split("{")[0]!, labels: {}, kind: "gauge" as const, help: "" });

describe("metrics storage", () => {
	test("endpoints keep their sign in encrypted", async () => {
		const id = await createEndpoint({
			name: "store-secret",
			url: "http://x/metrics",
			hostId: null,
			intervalSeconds: 30,
			auth: { kind: "basic", user: "me", password: "hunter2" },
			insecure: true,
			enabled: true,
		});
		const [row] = await sql`SELECT auth_secret FROM om_endpoints WHERE id = ${id}`;
		expect(row.auth_secret).not.toContain("hunter2");
		expect(await getEndpoint(id)).toMatchObject({ auth: { kind: "basic", user: "me", password: "hunter2" }, insecure: true, hostId: null });
		await deleteEndpoint(id);
		expect(await getEndpoint(id)).toBeNull();
	});

	test("values are stored, rolled up into minutes and hours, and read in buckets", async () => {
		const endpoint = await createEndpoint({
			name: "store-values",
			url: "http://x/m",
			hostId: null,
			intervalSeconds: 10,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		await setSeries(endpoint, [gauge("temp"), gauge("load")]);
		const [temp, load] = (await listSeries(endpoint)).sort((a, b) => (a.key < b.key ? 1 : -1));
		expect(temp!.key).toBe("temp");
		const store = new OpenMetricsStore({ rawHours: 24, minuteDays: 14, hourDays: 365 });
		const start = 1_800_000_000 - (1_800_000_000 % 3600);
		// Two minutes of readings every 10 seconds: 1..12 for temp, and a steady 5 for load.
		for (let i = 0; i < 12; i++) {
			store.add(temp!.id, start + i * 10, i + 1);
			store.add(load!.id, start + i * 10, 5);
		}
		store.add(temp!.id, start + 5, Number.NaN);
		await store.flush();
		const now = start + 600;
		const recent = await readPanelWindow([temp!.id, load!.id], start, start + 120, 10, undefined, now);
		expect(recent.step).toBe(10);
		expect(recent.series[0]!.avg.slice(0, 3)).toEqual([1, 2, 3]);
		await store.rollup(now);
		const minutes = await sql`SELECT ts, avg, min, max, samples FROM om_1m WHERE series_id = ${temp!.id} ORDER BY ts`;
		expect(minutes.map((r: any) => [Number(r.ts) - start, Number(r.avg), Number(r.min), Number(r.max), Number(r.samples)])).toEqual([
			[0, 3.5, 1, 6, 6],
			[60, 9.5, 7, 12, 6],
		]);
		await store.rollup(start + 3600 + 60);
		const [hour] = await sql`SELECT avg, min, max, samples FROM om_1h WHERE series_id = ${temp!.id}`;
		expect([Number(hour.avg), Number(hour.min), Number(hour.max), Number(hour.samples)]).toEqual([6.5, 1, 12, 12]);
		// Read back from the minute table once raw rows are older than their retention.
		const old = await readPanelWindow([temp!.id], start, start + 120, 10, { rawHours: 0, minuteDays: 14, hourDays: 365 }, now);
		expect(old.step).toBe(60);
		expect(old.series[0]!.avg).toEqual([3.5, 9.5]);
		expect(old.series[0]!.max).toEqual([6, 12]);
		// A range is never finer than how often its series are read.
		const range = await readRange([temp!.id], "1h", 60, now);
		expect(range.step).toBe(60);
		await store.prune(start + 400 * 86_400);
		const [left] = await sql`SELECT COUNT(*) AS n FROM om_raw WHERE series_id = ${temp!.id}`;
		expect(Number(left.n)).toBe(0);
	});

	test("removing a series removes its values, panel lines and alert rules; values for a removed series are skipped", async () => {
		const endpoint = await createEndpoint({
			name: "store-cascade",
			url: "http://x/m",
			hostId: null,
			intervalSeconds: 10,
			auth: { kind: "none" },
			insecure: false,
			enabled: true,
		});
		await setSeries(endpoint, [gauge("a"), gauge("b")]);
		const [a, b] = await listSeries(endpoint);
		const board = await createBoard("store-board");
		const first = await savePanel(board, null, {
			title: "One",
			unit: "number",
			width: "half",
			series: [
				{ seriesId: a!.id, label: "" },
				{ seriesId: b!.id, label: "B" },
			],
		});
		const second = await savePanel(board, null, { title: "Two", unit: "bytes", width: "full", series: [{ seriesId: b!.id, label: "" }] });
		await saveAlertRule(null, { name: "a high", seriesId: a!.id, formula: null, op: "above", threshold: 1, minutes: 0, severity: "warning", enabled: true });
		const store = new OpenMetricsStore();
		store.add(a!.id, 1_800_000_000, 1);
		const changed = await setSeries(endpoint, [gauge("b")]);
		expect(changed).toEqual({ added: 0, removed: 1 });
		await store.flush();
		const [count] = await sql`SELECT COUNT(*) AS n FROM om_raw WHERE series_id = ${a!.id}`;
		expect(Number(count.n)).toBe(0);
		expect((await listPanels(board)).find((p) => p.id === first)!.series).toEqual([{ seriesId: b!.id, label: "B" }]);
		expect((await listAlertRules()).some((r) => r.seriesId === a!.id)).toBe(false);
		await movePanel(board, second, -1);
		expect((await listPanels(board)).map((p) => p.title)).toEqual(["Two", "One"]);
		await deleteEndpoint(endpoint);
		expect((await listPanels(board)).every((p) => p.series.length === 0)).toBe(true);
	});
});
