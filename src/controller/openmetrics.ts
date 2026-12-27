import { discover, MAX_KEY, MAX_NEW, read, type Discovery, type Reading, type ScrapeTarget } from "../shared/scrape.ts";
import type { Condition } from "./alerts/engine.ts";
import { evaluate, formulaEndpoints, formulaSeries, formulaText, type Formula } from "../shared/formula.ts";
import {
	addSeries,
	listAlertRules,
	listEndpoints,
	listKeptMetrics,
	listSeries,
	pruneFormulas,
	type AlertRule,
	type Endpoint,
	type OpenMetricsStore,
	type StoredSeries,
} from "./db/openmetrics.ts";
import { AgentOffline, type Hub } from "./hub.ts";
import { logger } from "./lib/logger.ts";

export interface EndpointState {
	/** When the last read finished, in milliseconds. */
	lastAt: number | null;
	lastOkAt: number | null;
	error: string | null;
	/** Since when every read failed, in milliseconds. */
	failingSince: number | null;
	durationMs: number | null;
	/** Chosen series the endpoint did not serve in the last read. */
	missing: number;
	/** New series of metrics kept whole that the last read found but the limits left no room for. */
	unkept?: number;
}

/** The value a series last had, as stored: a gauge as read, a counter as its rate per second. */
export interface LatestValue {
	value: number;
	at: number;
}

const ANNOUNCE_MS = 5000;
/** A value older than this many reads counts as unknown, so an alert neither fires nor resolves on it. */
const STALE_READS = 3;

/** New series a read found, as far as they are well formed, as they come from an agent. */
export function foundSeries(raw: unknown): (Omit<StoredSeries, "id" | "endpointId"> & { value: number })[] {
	if (!Array.isArray(raw)) return [];
	const out: (Omit<StoredSeries, "id" | "endpointId"> & { value: number })[] = [];
	for (const item of raw.slice(0, MAX_NEW)) {
		if (!item || typeof item !== "object") continue;
		const f = item as Record<string, unknown>;
		if (typeof f.key !== "string" || f.key.length === 0 || f.key.length > MAX_KEY || typeof f.name !== "string" || !f.key.startsWith(f.name)) continue;
		const labels: Record<string, string> = {};
		if (f.labels && typeof f.labels === "object" && !Array.isArray(f.labels))
			for (const [k, v] of Object.entries(f.labels)) if (typeof v === "string") labels[k] = v;
		out.push({
			key: f.key,
			name: f.name,
			labels,
			kind: f.kind === "counter" ? "counter" : "gauge",
			help: typeof f.help === "string" ? f.help.slice(0, 500) : "",
			value: typeof f.value === "number" ? f.value : Number.NaN,
		});
	}
	return out;
}

/** Agents from before metrics answer with an unknown method. */
export function explainScrape(err: unknown): string {
	if (err instanceof AgentOffline) return "The agent is offline.";
	const message = (err as Error).message ?? String(err);
	return /Unknown method metrics\./.test(message) ? "Update the agent on this host to read metrics." : message;
}

export function targetOf(e: Endpoint): ScrapeTarget {
	// A read must end before the next one starts.
	return { url: e.url, auth: e.auth, insecure: e.insecure, timeoutMs: Math.min(10_000, Math.max(1000, e.intervalSeconds * 800)) };
}

const formatValue = (value: number) =>
	Math.abs(value) >= 1e6 || (Math.abs(value) < 0.01 && value !== 0) ? value.toExponential(2) : String(Number(value.toFixed(3)));

/**
 * Reads every enabled endpoint at its interval and stores the values of the series picked for it. The agent of the
 * endpoint's host reads it, so exporters that only listen on that host can be read. Endpoints without a host are
 * read by the controller.
 */
export class OpenMetrics {
	private readonly timers = new Map<number, ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>>();
	private readonly states = new Map<number, EndpointState>();
	private readonly endpoints = new Map<number, Endpoint>();
	private readonly series = new Map<number, StoredSeries[]>();
	/** The metrics each endpoint keeps whole, by family name. */
	private readonly whole = new Map<number, string[]>();
	private readonly busy = new Set<number>();
	/** The raw count a counter had at its last read, to work out its rate. */
	private readonly counters = new Map<number, { value: number; at: number }>();
	private readonly latest = new Map<number, LatestValue>();
	private announceTimer: ReturnType<typeof setTimeout> | null = null;
	private started = false;

	constructor(
		private readonly hub: Pick<Hub, "request" | "isOnline">,
		readonly store: OpenMetricsStore,
		private readonly publish: (topic: string, data: string) => void = () => {},
		private readonly fetcher: typeof fetch = fetch,
	) {}

	async start(): Promise<void> {
		this.started = true;
		await this.reload();
	}

	stop(): void {
		this.started = false;
		for (const timer of this.timers.values()) clearInterval(timer);
		this.timers.clear();
		if (this.announceTimer) clearTimeout(this.announceTimer);
	}

	/** Reads endpoints and their series again after a change, and schedules them anew. */
	async reload(): Promise<void> {
		await pruneFormulas();
		const endpoints = await listEndpoints();
		const all = await listSeries();
		const kept = await listKeptMetrics();
		this.whole.clear();
		for (const [id, names] of kept) this.whole.set(id, names);
		const ids = new Set(endpoints.map((e) => e.id));
		for (const id of this.endpoints.keys()) {
			if (ids.has(id)) continue;
			this.unschedule(id);
			this.endpoints.delete(id);
			this.series.delete(id);
			this.states.delete(id);
		}
		const stored = new Set(all.map((s) => s.id));
		for (const id of this.counters.keys()) if (!stored.has(id)) this.counters.delete(id);
		for (const id of this.latest.keys()) if (!stored.has(id)) this.latest.delete(id);
		for (const e of endpoints) {
			const before = this.endpoints.get(e.id);
			// Another address or host may be another exporter, whose counts say nothing about the last ones.
			if (before && (before.url !== e.url || before.hostId !== e.hostId))
				for (const s of this.series.get(e.id) ?? []) {
					this.counters.delete(s.id);
					this.latest.delete(s.id);
				}
			this.endpoints.set(e.id, e);
			this.series.set(
				e.id,
				all.filter((s) => s.endpointId === e.id),
			);
			const changed = !before || before.intervalSeconds !== e.intervalSeconds || before.enabled !== e.enabled;
			if (this.started && (changed || !this.timers.has(e.id))) this.schedule(e);
		}
	}

	private unschedule(id: number): void {
		const timer = this.timers.get(id);
		if (timer) clearInterval(timer);
		this.timers.delete(id);
	}

	private schedule(e: Endpoint): void {
		this.unschedule(e.id);
		if (!e.enabled) return;
		const every = e.intervalSeconds * 1000;
		// Spread over the interval, so endpoints with the same interval are not all read at once.
		const first = setTimeout(
			() => {
				void this.readNow(e.id);
				this.timers.set(
					e.id,
					setInterval(() => void this.readNow(e.id), every),
				);
			},
			Math.floor(Math.random() * Math.min(every, 10_000)),
		);
		this.timers.set(e.id, first);
	}

	state(id: number): EndpointState | null {
		return this.states.get(id) ?? null;
	}

	latestValue(seriesId: number): LatestValue | null {
		return this.latest.get(seriesId) ?? null;
	}

	/** What a rule watches: one series, or a formula over the series it matches. Null when its series are gone. */
	private watched(rule: Pick<AlertRule, "seriesId" | "formula">): { formula: Formula; parts: StoredSeries[]; series: StoredSeries | null } | null {
		const all = [...this.series.values()].flat();
		if (rule.seriesId !== null) {
			const s = all.find((x) => x.id === rule.seriesId);
			return s ? { formula: { of: { endpoint: s.endpointId, name: s.name, labels: s.labels } }, parts: [s], series: s } : null;
		}
		if (!rule.formula) return null;
		return { formula: rule.formula, parts: formulaSeries(rule.formula, all) as StoredSeries[], series: null };
	}

	/** The latest value of what a rule watches, worked out from the latest values of its series. */
	latestOf(rule: Pick<AlertRule, "seriesId" | "formula">): LatestValue | null {
		const w = this.watched(rule);
		if (!w || w.parts.length === 0) return null;
		const value = evaluate(w.formula, w.parts, (id) => this.latest.get(id)?.value);
		if (value === null) return null;
		return { value, at: Math.max(...w.parts.map((p) => this.latest.get(p.id)?.at ?? 0)) };
	}

	/** Words for what a rule watches, such as p95 of http_request_duration_seconds. */
	describe(formula: Formula): string {
		return formulaText(formula, [...this.series.values()].flat());
	}

	/** Everything the endpoint serves, for the picker. */
	async discover(e: Endpoint): Promise<Discovery> {
		const target = targetOf({ ...e, intervalSeconds: 30 });
		if (e.hostId === null) return discover(target, this.fetcher);
		return this.hub.request(e.hostId, "metrics.discover", target, target.timeoutMs + 10_000);
	}

	private async fetch(e: Endpoint, keys: string[]): Promise<Reading> {
		const target = targetOf(e);
		const metrics = this.whole.get(e.id) ?? [];
		if (e.hostId === null) return read(target, keys, this.fetcher, metrics);
		// Agents from before metrics kept whole leave the names out and find nothing new.
		return this.hub.request(e.hostId, "metrics.read", { ...target, keys, ...(metrics.length > 0 ? { metrics } : {}) }, target.timeoutMs + 5000);
	}

	/** Reads one endpoint now and stores what it served. */
	async readNow(id: number, now = Date.now()): Promise<EndpointState | null> {
		const e = this.endpoints.get(id);
		if (!e || this.busy.has(id)) return this.state(id);
		let series = this.series.get(id) ?? [];
		this.busy.add(id);
		const state: EndpointState = this.states.get(id) ?? { lastAt: null, lastOkAt: null, error: null, failingSince: null, durationMs: null, missing: 0 };
		try {
			const reading = await this.fetch(
				e,
				series.map((s) => s.key),
			);
			// New series of metrics kept whole are kept from now on, and this read is their first value.
			let unkept = 0;
			const found = foundSeries(reading.found);
			if (found.length > 0 && this.endpoints.has(id)) {
				const { added, left } = await addSeries(
					id,
					found.map(({ value: _, ...f }) => f),
				);
				unkept = left;
				if (left > 0 && !state.unkept) logger.info(`Metrics endpoint ${e.name} serves ${left} new series of metrics it keeps whole, over its limit.`);
				if (added > 0) {
					series = await listSeries(id);
					this.series.set(id, series);
					for (const f of found) if (reading.values[f.key] === undefined) reading.values[f.key] = f.value;
				}
			}
			const at = Date.now();
			const ts = Math.floor(now / 1000);
			let missing = 0;
			for (const s of series) {
				const raw = reading.values[s.key];
				if (raw === undefined || !Number.isFinite(raw)) {
					missing++;
					continue;
				}
				let value = raw;
				if (s.kind === "counter") {
					const before = this.counters.get(s.id);
					this.counters.set(s.id, { value: raw, at: now });
					if (!before || now <= before.at) continue;
					const seconds = (now - before.at) / 1000;
					// A counter that went down was reset, such as by a restart of the exporter: it counted up from zero since.
					value = raw >= before.value ? (raw - before.value) / seconds : raw / seconds;
				}
				this.store.add(s.id, ts, value);
				this.latest.set(s.id, { value, at: now });
			}
			Object.assign(state, { lastAt: at, lastOkAt: at, error: null, failingSince: null, durationMs: reading.durationMs, missing, unkept });
		} catch (err) {
			const message = explainScrape(err);
			if (state.error !== message) logger.debug(`Metrics endpoint ${e.name} cannot be read: ${message}`);
			Object.assign(state, { lastAt: Date.now(), error: message, failingSince: state.failingSince ?? Date.now(), durationMs: null });
		} finally {
			this.busy.delete(id);
		}
		this.states.set(id, state);
		this.announce();
		return state;
	}

	/** Pages that list endpoints refresh at most every few seconds, however many endpoints are read. */
	private announce(): void {
		if (this.announceTimer) return;
		this.announceTimer = setTimeout(() => {
			this.announceTimer = null;
			this.publish("openmetrics", JSON.stringify({ type: "changed", topic: "openmetrics" }));
		}, ANNOUNCE_MS);
		this.announceTimer.unref?.();
	}

	/**
	 * What the alert rules see now. A rule whose series has no fresh value is unknown: it neither fires nor resolves
	 * until the endpoint can be read again, which the endpoint rule reports instead.
	 */
	async alertConditions(link: (path: string) => string, now = Date.now()): Promise<{ conditions: Condition[]; unknown: Set<string> }> {
		const conditions: Condition[] = [];
		const unknown = new Set<string>();
		for (const e of this.endpoints.values()) {
			if (!e.enabled) continue;
			const target = `om-endpoint:${e.id}`;
			const state = this.states.get(e.id);
			if (e.hostId !== null && !this.hub.isOnline(e.hostId)) {
				unknown.add(target);
				continue;
			}
			if (state?.error)
				conditions.push({
					rule: "metrics_endpoint",
					target,
					hostId: e.hostId,
					title: `Metrics endpoint ${e.name} cannot be read`,
					detail: state.error,
					link: link(`/metrics/endpoints/${e.id}`),
				});
		}
		for (const rule of await listAlertRules()) {
			const target = `om-rule:${rule.id}`;
			const w = rule.enabled ? this.watched(rule) : null;
			if (!w) continue;
			const endpoints = formulaEndpoints(w.formula).map((id) => this.endpoints.get(id));
			const e = endpoints[0];
			if (!e || endpoints.some((x) => !x || !x.enabled)) continue;
			// Only fresh values count. Without any, the rule waits for its endpoints, which their own rule reports.
			const fresh = (s: StoredSeries) => {
				const latest = this.latest.get(s.id);
				const every = this.endpoints.get(s.endpointId)?.intervalSeconds ?? e.intervalSeconds;
				return latest && now - latest.at <= Math.max(60_000, every * 1000 * STALE_READS) ? latest.value : null;
			};
			const values = new Map(w.parts.map((s) => [s.id, fresh(s)]));
			const value = [...values.values()].some((v) => v !== null) ? evaluate(w.formula, w.parts, (id) => values.get(id)) : null;
			if (value === null) {
				unknown.add(target);
				continue;
			}
			const firing = rule.op === "above" ? value > rule.threshold : value < rule.threshold;
			if (!firing) continue;
			const s = w.series;
			conditions.push({
				rule: "metric_rule",
				target,
				hostId: e.hostId,
				title: `${rule.name}: ${formatValue(value)} is ${rule.op} ${formatValue(rule.threshold)}`,
				detail: s ? `${s.key}${s.kind === "counter" ? " per second" : ""} on ${e.name}` : `${this.describe(w.formula)} on ${e.name}`,
				link: link(`/metrics/alerts/${rule.id}`),
				minutes: rule.minutes,
				severity: rule.severity,
			});
		}
		return { conditions, unknown };
	}
}
