/**
 * Calculated lines and rules: the sum of the series a selector matches, divided by another sum, or a percentile of a
 * histogram. Series are matched by name and labels, so a new label value joins in and a board can move between
 * installs.
 */

/** The series of one endpoint with this name whose labels include all of these. */
export interface Selector {
	endpoint: number;
	name: string;
	labels: Record<string, string>;
}

export interface Formula {
	/** The series added up, or the `_bucket` series of a histogram when q is set. */
	of: Selector;
	/** Divides by the sum of these series. */
	by?: Selector | null;
	/** The percentile of a histogram, from 0 to 1, such as 0.95. */
	q?: number | null;
}

/** Percentiles offered, as fractions. */
export const PERCENTILES = [0.5, 0.75, 0.9, 0.95, 0.99, 0.999] as const;

export interface SeriesLike {
	id: number;
	endpointId: number;
	name: string;
	labels: Record<string, string>;
	kind: string;
}

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:.]{0,199}$/;
const MAX_LABELS = 20;

export function matches(selector: Selector, s: SeriesLike): boolean {
	if (s.endpointId !== selector.endpoint || s.name !== selector.name) return false;
	for (const [k, v] of Object.entries(selector.labels)) if (s.labels[k] !== v) return false;
	return true;
}

export function matching(selector: Selector, all: SeriesLike[]): SeriesLike[] {
	return all.filter((s) => matches(selector, s));
}

/** The series a formula reads, once each. */
export function formulaSeries(f: Formula, all: SeriesLike[]): SeriesLike[] {
	const out = new Map<number, SeriesLike>();
	for (const s of matching(f.of, all)) if (!isNullish(f.q) ? "le" in s.labels : true) out.set(s.id, s);
	if (f.by) for (const s of matching(f.by, all)) out.set(s.id, s);
	return [...out.values()];
}

/** Endpoints a formula reads from. */
export function formulaEndpoints(f: Formula): number[] {
	return [...new Set([f.of.endpoint, ...(f.by ? [f.by.endpoint] : [])])];
}

/** A plain sum of counters is still a rate, so bars and totals count it up. A ratio or a percentile is not. */
export function formulaIsCounter(f: Formula, all: SeriesLike[]): boolean {
	if (f.by || !isNullish(f.q)) return false;
	const parts = matching(f.of, all);
	return parts.length > 0 && parts.every((s) => s.kind === "counter");
}

function isNullish(v: unknown): v is null | undefined {
	return v === null || v === undefined;
}

/** The upper bound of a bucket, with +Inf as Infinity, or null when it does not read as a number. */
export function bucketBound(le: string | undefined): number | null {
	if (le === undefined) return null;
	if (le === "+Inf" || le === "Inf" || le === "+inf") return Infinity;
	const n = Number(le);
	return Number.isFinite(n) ? n : null;
}

/**
 * The q percentile of a histogram from its cumulative buckets, as Prometheus' histogram_quantile works it out: the
 * bucket where the rank falls, read as spread evenly between its bounds. Null without a +Inf bucket or observations.
 */
export function histogramQuantile(q: number, buckets: { le: number; value: number }[]): number | null {
	if (!(q >= 0 && q <= 1)) return null;
	const sorted = [...buckets].sort((a, b) => a.le - b.le);
	if (sorted.length < 2 || sorted[sorted.length - 1]!.le !== Infinity) return null;
	// Rates of buckets read at slightly different times can go down a little. Counts below never exceed those above.
	let top = 0;
	const counts = sorted.map((b) => (top = Math.max(top, b.value)));
	const total = counts[counts.length - 1]!;
	if (!(total > 0)) return null;
	const rank = q * total;
	let i = counts.findIndex((c) => c >= rank);
	if (i < 0) i = counts.length - 1;
	if (i === counts.length - 1) return sorted[sorted.length - 2]!.le;
	const upper = sorted[i]!.le;
	if (i === 0 && upper <= 0) return upper;
	const lower = i === 0 ? 0 : sorted[i - 1]!.le;
	const below = i === 0 ? 0 : counts[i - 1]!;
	const inside = counts[i]! - below;
	return inside > 0 ? lower + (upper - lower) * ((rank - below) / inside) : upper;
}

/** Matches a formula's series once, for working it out at many times. */
export function compile(f: Formula, all: SeriesLike[]): (valueOf: (id: number) => number | null | undefined) => number | null {
	const read = (valueOf: (id: number) => number | null | undefined, id: number) => {
		const v = valueOf(id);
		return v === null || v === undefined || !Number.isFinite(v) ? null : v;
	};
	if (!isNullish(f.q)) {
		const q = f.q;
		// Label sets of one histogram add up bucket by bucket, as sum by (le) does.
		const buckets = matching(f.of, all)
			.map((s) => ({ id: s.id, le: bucketBound(s.labels.le) }))
			.filter((b): b is { id: number; le: number } => b.le !== null);
		return (valueOf) => {
			const byBound = new Map<number, number>();
			for (const b of buckets) {
				const v = read(valueOf, b.id);
				if (v !== null) byBound.set(b.le, (byBound.get(b.le) ?? 0) + v);
			}
			return histogramQuantile(
				q,
				[...byBound].map(([le, value]) => ({ le, value })),
			);
		};
	}
	const top = matching(f.of, all).map((s) => s.id);
	const bottom = f.by ? matching(f.by, all).map((s) => s.id) : null;
	const sum = (ids: number[], valueOf: (id: number) => number | null | undefined) => {
		let total: number | null = null;
		for (const id of ids) {
			const v = read(valueOf, id);
			if (v !== null) total = (total ?? 0) + v;
		}
		return total;
	};
	return (valueOf) => {
		const a = sum(top, valueOf);
		if (!bottom) return a;
		const b = sum(bottom, valueOf);
		return a === null || b === null || b === 0 ? null : a / b;
	};
}

/** The value of a formula from the values of its series, null when they are missing. */
export function evaluate(f: Formula, all: SeriesLike[], valueOf: (id: number) => number | null | undefined): number | null {
	return compile(f, all)(valueOf);
}

/** A formula over arrays of values that share their times. */
export function evaluateArrays(f: Formula, all: SeriesLike[], values: Map<number, (number | null)[]>, length: number): (number | null)[] {
	const at = compile(f, all);
	const out: (number | null)[] = [];
	for (let i = 0; i < length; i++) out.push(at((id) => values.get(id)?.[i]));
	return out;
}

/** Like 95th, for p95 written out. */
export function percentileLabel(q: number): string {
	return `p${Number((q * 100).toPrecision(4))}`;
}

export function selectorText(selector: Selector, histogram = false): string {
	const name = histogram ? selector.name.replace(/_bucket$/, "") : selector.name;
	const labels = Object.entries(selector.labels)
		.filter(([k]) => k !== "le")
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([k, v]) => `${k}="${v}"`);
	return labels.length > 0 ? `${name}{${labels.join(",")}}` : name;
}

/** What a formula works out, such as p95 of http_request_duration_seconds or errors divided by requests. */
export function formulaText(f: Formula, all?: SeriesLike[]): string {
	const part = (selector: Selector, histogram = false) => {
		const text = selectorText(selector, histogram);
		const count = all ? new Set(matching(selector, all).map((s) => groupKey(s))).size : 0;
		return count > 1 ? `all ${text}` : text;
	};
	if (!isNullish(f.q)) return `${percentileLabel(f.q)} of ${part(f.of, true)}`;
	return f.by ? `${part(f.of)} divided by ${part(f.by)}` : part(f.of);
}

/** Bucket series of one label set of a histogram share this key. Other series have their own. */
function groupKey(s: SeriesLike): string {
	const labels = Object.entries(s.labels)
		.filter(([k]) => k !== "le")
		.sort(([a], [b]) => a.localeCompare(b));
	return JSON.stringify([s.name, labels]);
}

/** Reads a stored or submitted selector, or null when it is not one. */
export function parseSelector(raw: unknown): Selector | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (!Number.isSafeInteger(r.endpoint) || typeof r.name !== "string" || !NAME.test(r.name)) return null;
	if (!r.labels || typeof r.labels !== "object" || Array.isArray(r.labels)) return null;
	const entries = Object.entries(r.labels as Record<string, unknown>);
	if (entries.length > MAX_LABELS) return null;
	const labels: Record<string, string> = {};
	for (const [k, v] of entries) {
		// Names starting with __ are reserved in Prometheus, and __proto__ is not a label to keep in an object.
		if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,99}$/.test(k) || k.startsWith("__") || typeof v !== "string" || v.length > 500) return null;
		labels[k] = v;
	}
	return { endpoint: r.endpoint as number, name: r.name, labels };
}

/** Reads a stored or submitted formula, or null when it is not one. */
export function parseFormula(raw: unknown): Formula | null {
	let value = raw;
	if (typeof raw === "string") {
		if (raw.length > 20_000) return null;
		try {
			value = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	if (!value || typeof value !== "object") return null;
	const r = value as Record<string, unknown>;
	const of = parseSelector(r.of);
	if (!of) return null;
	const by = isNullish(r.by) ? null : parseSelector(r.by);
	if (!isNullish(r.by) && !by) return null;
	const q = isNullish(r.q) ? null : Number(r.q);
	if (q !== null && !(PERCENTILES as readonly number[]).includes(q)) return null;
	if (q !== null && (by || !of.name.endsWith("_bucket"))) return null;
	return { of, by, q };
}

export function formulaJson(f: Formula): string {
	return JSON.stringify({ of: f.of, by: f.by ?? null, q: f.q ?? null });
}
