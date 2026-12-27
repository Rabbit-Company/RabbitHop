import { discover, read, type Discovery, type Reading, type ScrapeTarget } from "../shared/scrape.ts";
import type { Condition } from "./alerts/engine.ts";
import { evaluate, formulaEndpoints, formulaSeries, formulaText, type Formula } from "../shared/formula.ts";
import {
	listAlertRules,
	listEndpoints,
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
}

/** The value a series last had, as stored: a gauge as read, a counter as its rate per second. */
export interface LatestValue {
	value: number;
	at: number;
}

const ANNOUNCE_MS = 5000;
/** A value older than this many reads counts as unknown, so an alert neither fires nor resolves on it. */
const STALE_READS = 3;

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
		const ids = new Set(endpoints.map((e) => e.id));
		for (const id of this.endpoints.keys()) {
			if (ids.has(id)) continue;
			this.unschedule(id);
			this.endpoints.delete(id);
			this.series.delete(id);
			this.states.delete(id);
		}
		const kept = new Set(all.map((s) => s.id));
		for (const id of this.counters.keys()) if (!kept.has(id)) this.counters.delete(id);
		for (const id of this.latest.keys()) if (!kept.has(id)) this.latest.delete(id);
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
		if (e.hostId === null) return read(target, keys, this.fetcher);
		return this.hub.request(e.hostId, "metrics.read", { ...target, keys }, target.timeoutMs + 5000);
	}

	/** Reads one endpoint now and stores what it served. */
	async readNow(id: number, now = Date.now()): Promise<EndpointState | null> {
		const e = this.endpoints.get(id);
		if (!e || this.busy.has(id)) return this.state(id);
		const series = this.series.get(id) ?? [];
		this.busy.add(id);
		const state: EndpointState = this.states.get(id) ?? { lastAt: null, lastOkAt: null, error: null, failingSince: null, durationMs: null, missing: 0 };
		try {
			const reading = await this.fetch(
				e,
				series.map((s) => s.key),
			);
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
			Object.assign(state, { lastAt: at, lastOkAt: at, error: null, failingSince: null, durationMs: reading.durationMs, missing });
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
