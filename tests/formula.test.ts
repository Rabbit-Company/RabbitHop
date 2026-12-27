import { expect, test } from "bun:test";
import {
	evaluate,
	evaluateArrays,
	formulaIsCounter,
	formulaSeries,
	formulaText,
	histogramQuantile,
	parseFormula,
	percentileLabel,
	type SeriesLike,
} from "../src/shared/formula.ts";

const s = (id: number, name: string, labels: Record<string, string> = {}, kind = "counter", endpointId = 1): SeriesLike => ({
	id,
	endpointId,
	name,
	labels,
	kind,
});

test("percentiles of a histogram read as Prometheus works them out", () => {
	// 100 observations: 50 at or under 0.1, 90 under 0.5, all under 1.
	const buckets = [
		{ le: 0.1, value: 50 },
		{ le: 0.5, value: 90 },
		{ le: 1, value: 100 },
		{ le: Infinity, value: 100 },
	];
	expect(histogramQuantile(0.5, buckets)).toBeCloseTo(0.1);
	expect(histogramQuantile(0.25, buckets)).toBeCloseTo(0.05);
	expect(histogramQuantile(0.7, buckets)).toBeCloseTo(0.3);
	expect(histogramQuantile(0.95, buckets)).toBeCloseTo(0.75);
	// The rank in the +Inf bucket gives the highest bound below it.
	expect(
		histogramQuantile(0.99, [
			{ le: 1, value: 90 },
			{ le: Infinity, value: 100 },
		]),
	).toBe(1);
	// Without +Inf or observations there is no answer.
	expect(
		histogramQuantile(0.5, [
			{ le: 1, value: 5 },
			{ le: 2, value: 6 },
		]),
	).toBeNull();
	expect(
		histogramQuantile(0.5, [
			{ le: 1, value: 0 },
			{ le: Infinity, value: 0 },
		]),
	).toBeNull();
	// A bucket read a little lower than the one before still counts as at least as many.
	expect(
		histogramQuantile(0.5, [
			{ le: 0.1, value: 60 },
			{ le: 0.5, value: 58 },
			{ le: Infinity, value: 100 },
		]),
	).toBeCloseTo(0.1 * (50 / 60));
});

test("formulas add up series, divide them and read histograms across label sets", () => {
	const all = [
		s(1, "http_requests_total", { code: "200" }),
		s(2, "http_requests_total", { code: "500" }),
		s(3, "invoices", { status: "paid" }, "gauge"),
		s(4, "lat_bucket", { route: "/a", le: "0.1" }),
		s(5, "lat_bucket", { route: "/a", le: "+Inf" }),
		s(6, "lat_bucket", { route: "/b", le: "0.1" }),
		s(7, "lat_bucket", { route: "/b", le: "+Inf" }),
		s(8, "http_requests_total", { code: "200" }, "counter", 2),
	];
	const values: Record<number, number | null> = { 1: 9, 2: 1, 3: 4, 4: 10, 5: 10, 6: 0, 7: 10, 8: 1000 };
	const at = (id: number) => values[id];
	const requests = { endpoint: 1, name: "http_requests_total", labels: {} };
	expect(evaluate({ of: requests }, all, at)).toBe(10);
	expect(evaluate({ of: { ...requests, labels: { code: "500" } }, by: requests }, all, at)).toBe(0.1);
	// Bucket rates of both routes add up: 10 of 20 under 0.1, so the median sits at its top.
	const latency = { endpoint: 1, name: "lat_bucket", labels: {} };
	expect(evaluate({ of: latency, q: 0.5 }, all, at)).toBeCloseTo(0.1);
	expect(evaluate({ of: { ...latency, labels: { route: "/a" } }, q: 0.5 }, all, at)).toBeCloseTo(0.05);
	expect(formulaSeries({ of: latency, q: 0.5 }, all).map((x) => x.id)).toEqual([4, 5, 6, 7]);
	// Missing values are left out of a sum, and nothing to divide by gives no value.
	expect(evaluate({ of: requests }, all, (id) => (id === 1 ? 9 : null))).toBe(9);
	expect(evaluate({ of: requests, by: { ...requests, labels: { code: "404" } } }, all, at)).toBeNull();
	expect(
		evaluateArrays(
			{ of: requests },
			all,
			new Map([
				[1, [1, null]],
				[2, [2, null]],
			]),
			2,
		),
	).toEqual([3, null]);

	expect(formulaIsCounter({ of: requests }, all)).toBe(true);
	expect(formulaIsCounter({ of: requests, by: requests }, all)).toBe(false);
	expect(formulaIsCounter({ of: { endpoint: 1, name: "invoices", labels: {} } }, all)).toBe(false);
	expect(formulaText({ of: latency, q: 0.95 }, all)).toBe("p95 of all lat");
	expect(formulaText({ of: { ...requests, labels: { code: "500" } }, by: requests }, all)).toBe(
		'http_requests_total{code="500"} divided by all http_requests_total',
	);
	expect(percentileLabel(0.999)).toBe("p99.9");
});

test("only sound formulas are read back", () => {
	const of = { endpoint: 1, name: "lat_bucket", labels: { route: "/a" } };
	expect(parseFormula(JSON.stringify({ of, q: 0.95 }))).toEqual({ of, by: null, q: 0.95 });
	expect(parseFormula({ of, q: 0.42 })).toBeNull();
	expect(parseFormula({ of: { ...of, name: "lat" }, q: 0.95 })).toBeNull();
	expect(parseFormula({ of, by: of, q: 0.95 })).toBeNull();
	expect(parseFormula({ of: { ...of, labels: { "bad key": "x" } } })).toBeNull();
	expect(parseFormula(`{"of":{"endpoint":1,"name":"x","labels":{"__proto__":"y"}}}`)).toBeNull();
	expect(parseFormula({ of: { ...of, endpoint: "1" } })).toBeNull();
	expect(parseFormula("{not json")).toBeNull();
});
