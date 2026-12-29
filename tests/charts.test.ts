import { expect, test } from "bun:test";
import { legendClick, mergeView } from "../src/web/charts.ts";
import { compactNumber, compactSeconds, spanLabel, timeTicks } from "../src/web/chart.ts";
import { barSpan, barUnit, boardMarks, markOf, mergeBoard, statValue, toBars, unitSpec, type BoardMark } from "../src/web/openmetrics.ts";

const series = (t0: number, step: number, values: (number | null)[]) => ({
	t: values.map((_, i) => t0 + i * step),
	step,
	cpu: values,
	mem: values,
	memLimit: values.map(() => null),
	netRx: values,
	netTx: values,
	blkRead: values,
	blkWrite: values,
});

test("a zoomed window's finer buckets replace the coarse ones they cover", () => {
	const base = series(0, 60, [1, 2, 3, 4, 5]);
	const detail = series(60, 10, [20, 21, 22, 23, 24, 25, 30, null, 32, 33, 34, 35]);
	const view = mergeView(base, detail);
	expect(view.t).toEqual([0, ...detail.t, 180, 240]);
	expect(view.w).toEqual([60, ...detail.t.map(() => 10), 60, 60]);
	expect(view.cpu).toEqual([1, ...detail.cpu, 4, 5]);
	expect([view.from, view.to]).toEqual([0, 300]);
	expect(mergeView(base, null).cpu).toEqual([1, 2, 3, 4, 5]);
});

test("temperature and swap merge like the other values, and are empty for history that has none", () => {
	const base = { ...series(0, 60, [1, 2, 3]), temp: [50, 51, 52], swap: [5, 6, 7], swapTotal: [100, 100, 100] };
	const detail = { ...series(60, 30, [7, 8]), temp: [60, 61], swap: [8, 9], swapTotal: [100, 100] };
	const view = mergeView(base, detail);
	expect(view.temp).toEqual([50, 60, 61, 52]);
	expect(view.swap).toEqual([5, 8, 9, 7]);
	expect(mergeView(base, series(60, 30, [7, 8])).temp).toEqual([50, null, null, 52]);
	expect(mergeView(series(0, 60, [1, 2]), null).temp).toEqual([null, null]);
});

test("filesystems merge by mount, with gaps where a side has no line for one", () => {
	const fs = (mount: string, used: (number | null)[]) => ({ mount, used, size: used.map(() => 100) });
	const base = { ...series(0, 60, [1, 2, 3]), filesystems: [fs("/srv", [10, 11, 12]), fs("/", [50, 51, 52])] };
	const detail = { ...series(60, 30, [7, 8]), filesystems: [fs("/", [60, 61])] };
	const view = mergeView(base, detail);
	expect(view.fs.map((f) => f.mount)).toEqual(["/", "/srv"]);
	expect(view.fs[0]!.used).toEqual([50, 60, 61, 52]);
	expect(view.fs[1]!.used).toEqual([10, null, null, 12]);
	expect(mergeView(series(0, 60, [1]), null).fs).toEqual([]);
});

test("time ticks fall on whole steps and leave room for their labels", () => {
	const { values, step } = timeTicks(1_800_000_005, 1_800_000_005 + 3600, 600);
	expect(step).toBe(600);
	expect(values.every((v) => v % 600 === 0)).toBe(true);
	expect(timeTicks(0, 60, 600).step).toBe(10);
});

test("boards merge a zoomed window's finer buckets per panel line", () => {
	const board = (t0: number, step: number, values: (number | null)[]) => ({
		range: null,
		step,
		from: t0,
		to: t0 + values.length * step,
		t: values.map((_, i) => t0 + i * step),
		panels: [{ id: 7, unit: "number", lines: [{ label: "a", values }] }],
	});
	const base = board(0, 300, [1, 2, 3, 4]);
	const detail = board(300, 60, [10, 11, 12, 13, 14]);
	const view = mergeBoard(base, detail);
	expect(view.t).toEqual([0, 300, 360, 420, 480, 540, 600, 900]);
	expect(view.w).toEqual([300, 60, 60, 60, 60, 60, 300, 300]);
	expect(view.values.get(7)).toEqual([[1, 10, 11, 12, 13, 14, 3, 4]]);
	expect(mergeBoard(base, null).values.get(7)).toEqual([[1, 2, 3, 4]]);
});

test("panel units read the way they are stored", () => {
	expect(unitSpec("ratio")).toMatchObject({ kind: "percent", scale: 100 });
	expect(unitSpec("ratio").format(42.5)).toBe("42.5%");
	expect(unitSpec("persec").format(1234)).toBe("1.23k/s");
	expect(unitSpec("seconds").format(0.25)).toBe("250 ms");
	expect(unitSpec("bitrate").format(125_000)).toBe("1 Mbps");
	expect(unitSpec("number").format(null)).toBe("no data");
	expect(unitSpec("unknown").kind).toBe("number");
	expect([2.86, 1234.4, 0.316, 0].map(unitSpec("count").format)).toEqual(["3", "1,234", "0.32", "0"]);
	expect([0, 0.5, 999, 1500, 2_500_000, -3000].map(compactNumber)).toEqual(["0", "0.5", "999", "1.5k", "2.5M", "-3k"]);
	expect([0.0042, 4.5, 300, 10_800].map(compactSeconds)).toEqual(["4.2 ms", "4.5 s", "5 min", "3 h"]);
});

test("bars count what a counter added in each bar and average the rest", () => {
	// Five minute buckets over two hours: invoices at 0.1 a second in the first hour, 0.2 in the second, one bucket missing.
	const t = Array.from({ length: 24 }, (_, i) => 7200 + i * 300);
	const w = t.map(() => 300);
	const invoices = t.map((_, i) => (i === 5 ? null : i < 12 ? 0.1 : 0.2));
	const queue = t.map((_, i) => (i < 12 ? 4 : 8));
	const hourly = toBars(
		{ t, w },
		[
			{ counter: true, values: invoices },
			{ counter: false, values: queue },
		],
		3600,
	);
	expect(hourly.t).toEqual([7200, 10_800]);
	expect(hourly.w).toEqual([3600, 3600]);
	expect(hourly.values[0]!.map((v) => Math.round(v!))).toEqual([330, 720]);
	expect(hourly.values[1]).toEqual([4, 8]);
	// Automatic bars are the buckets themselves, a count for each.
	const auto = toBars({ t, w }, [{ counter: true, values: invoices }], 0);
	expect(auto.t).toEqual(t);
	expect(auto.values[0]![0]).toBeCloseTo(30);
	expect(auto.values[0]![5]).toBeNull();
});

test("day bars start at midnight in the viewer's time zone, and wider buckets stay whole", () => {
	// Hourly buckets over two days, one invoice a second. Midnight one hour ahead of UTC is 23:00 UTC.
	const t = Array.from({ length: 48 }, (_, i) => 86_400 * 10 + i * 3600);
	const days = toBars({ t, w: t.map(() => 3600) }, [{ counter: true, values: t.map(() => 1) }], 86_400, () => -3600);
	expect(days.t).toEqual([86_400 * 10 - 3600, 86_400 * 11 - 3600, 86_400 * 12 - 3600]);
	expect(days.values[0]).toEqual([82_800, 86_400, 3600]);
	const coarse = toBars({ t: [0, 7200], w: [7200, 7200] }, [{ counter: true, values: [1, 2] }], 3600);
	expect(coarse.t).toEqual([0, 7200]);
	expect(coarse.values[0]).toEqual([7200, 14_400]);
	expect([60, 300, 3600, 7200, 86_400].map(barSpan)).toEqual(["1 min", "5 min", "1 hour", "2 hours", "1 day"]);
	expect([barUnit("persec", true), barUnit("rate", true), barUnit("bitrate", true), barUnit("persec", false), barUnit("percent", true)]).toEqual([
		"count",
		"bytes",
		"bytes",
		"persec",
		"percent",
	]);
});

test("a bar's tooltip names the time it covers", () => {
	const t = 86_400 * 10 + 13 * 3600;
	expect(spanLabel(t, 3600)).toBe("1970-01-11 13:00 to 14:00");
	expect(spanLabel(t, 300)).toBe("1970-01-11 13:00 to 13:05");
	expect(spanLabel(86_400 * 10, 86_400)).toBe("1970-01-11");
	expect(spanLabel(86_400 * 10, 2 * 86_400)).toBe("1970-01-11 to 1970-01-12");
});

test("changes of stacks read as what happened, where, and how it ended", () => {
	const m = (over: Partial<BoardMark>): BoardMark => ({
		id: 1,
		at: 100,
		stack: "shop",
		host: "nas",
		action: "deploy",
		status: "ok",
		version: 12,
		message: "More workers",
		by: "ziga",
		...over,
	});
	expect(markOf(m({}))).toEqual({ at: 100, text: "Deployed version 12 of shop on nas", detail: ["More workers", "By ziga"], failed: false });
	expect(markOf(m({ action: "upgrade", version: 3, message: null, by: null })).text).toBe("Updated the images of shop on nas");
	expect(markOf(m({ action: "restart", status: "failed", message: "ignored" }))).toEqual({
		at: 100,
		text: "Restarted shop on nas, failed",
		detail: ["By ziga"],
		failed: true,
	});
	expect(markOf(m({ action: "down", status: "interrupted" }))).toMatchObject({ text: "Took down shop on nas, interrupted", failed: true });
	expect(markOf(m({ action: "start", status: "running" })).text).toBe("Started shop on nas, still running");

	// A zoomed window lists changes the range already has. Each shows once, oldest first.
	const base = { range: "24h", step: 300, from: 0, to: 1000, t: [], panels: [], marks: [m({ id: 2, at: 500 }), m({ id: 1, at: 100 })] };
	const detail = { ...base, marks: [m({ id: 2, at: 500 }), m({ id: 3, at: 400, action: "stop" })] };
	expect(boardMarks(base, detail).map((x) => x.at)).toEqual([100, 400, 500]);
	expect(boardMarks({ ...base, marks: undefined }, null)).toEqual([]);
});

test("a big number is the latest value, or how much a counter went up and the average of others", () => {
	const view = { t: [0, 60, 120, 180], w: [60, 60, 60, 60] };
	const counter = { counter: true, values: [1, 2, null, 0.5] };
	const gauge = { counter: false, values: [10, 20, null, 30] };
	expect(statValue(view, counter, "last", null)).toBe(0.5);
	expect(statValue(view, counter, "total", null)).toBe(60 + 120 + 30);
	expect(statValue(view, gauge, "total", null)).toBe(20);
	// A zoomed window counts the buckets whose middle it holds.
	expect(statValue(view, counter, "total", { min: 50, max: 130 })).toBe(120);
	expect(statValue(view, gauge, "last", { min: 0, max: 100 })).toBe(20);
	expect(statValue(view, { counter: true, values: [null, null, null, null] }, "total", null)).toBeNull();
	expect(statValue(view, gauge, "total", { min: 130, max: 170 })).toBeNull();
});

test("a click on a legend entry shows only its line, and a second click shows all again", () => {
	const lines = ["2xx", "3xx", "4xx", "5xx"];
	const only2xx = legendClick(lines, new Set(), "2xx", false);
	expect([...only2xx]).toEqual(["3xx", "4xx", "5xx"]);
	expect([...legendClick(lines, only2xx, "2xx", false)]).toEqual([]);
	// Another entry moves the chart to that line.
	expect([...legendClick(lines, only2xx, "4xx", false)]).toEqual(["2xx", "3xx", "5xx"]);
	// Labels gone from the chart are forgotten.
	expect([...legendClick(lines, new Set(["gone"]), "2xx", false)]).toEqual(["3xx", "4xx", "5xx"]);
});

test("Ctrl and click hides or shows one line, and never hides them all", () => {
	const lines = ["GET", "POST", "PUT"];
	const noPost = legendClick(lines, new Set(), "POST", true);
	expect([...noPost]).toEqual(["POST"]);
	expect([...legendClick(lines, noPost, "POST", true)]).toEqual([]);
	const onlyPut = legendClick(lines, new Set(["GET", "POST"]), "PUT", true);
	expect([...onlyPut]).toEqual([]);
	expect([...legendClick(lines, new Set(["GET"]), "POST", true)]).toEqual(["GET", "POST"]);
});
