import { cpuShare, bytes, celsius, networkRate, percent, rate } from "../shared/units.ts";
import { networkUnit } from "./prefs.ts";
import { formatTime, lastValue, LineChart, type ChartData, type TimeWindow } from "./chart.ts";

interface Series {
	range: string | null;
	step: number;
	from: number;
	to: number;
	t: number[];
	cpu: (number | null)[];
	mem: (number | null)[];
	memLimit: (number | null)[];
	netRx: (number | null)[];
	netTx: (number | null)[];
	blkRead: (number | null)[];
	blkWrite: (number | null)[];
	cpus: number | null;
	/** Only for the host. */
	filesystems?: FilesystemSeries[];
	/** Only for the host: the processor temperature in °C, the swap in use and its size. */
	temp?: (number | null)[];
	swap?: (number | null)[];
	swapTotal?: (number | null)[];
}

export interface FilesystemSeries {
	mount: string;
	used: (number | null)[];
	/** Used plus available. */
	size: (number | null)[];
}

/** What the charts draw: the range, with a zoomed window's finer buckets in place of the coarse ones they cover. */
export interface View {
	t: number[];
	w: number[];
	from: number;
	to: number;
	cpu: (number | null)[];
	mem: (number | null)[];
	memLimit: (number | null)[];
	netRx: (number | null)[];
	netTx: (number | null)[];
	blkRead: (number | null)[];
	blkWrite: (number | null)[];
	temp: (number | null)[];
	swap: (number | null)[];
	swapTotal: (number | null)[];
	fs: FilesystemSeries[];
}

export interface LiveSample {
	host: number;
	t: number;
	stats: Record<string, number | null> | null;
	filesystems?: { mount: string; used: number | null; size: number | null }[];
	containers: Record<string, Record<string, number | null>>;
}

/** Sent from a charts panel when its zoomed window settles, or with a null window when the zoom is reset. */
export const CHART_WINDOW_EVENT = "chart-window";

export interface ChartWindowDetail {
	host: number;
	/** The container name, or empty for the host. */
	target: string;
	/** In seconds. */
	window: TimeWindow | null;
}

const LIVE_RANGE = "1h";
const LIVE_SPAN = 3600;
const VALUES = ["cpu", "mem", "memLimit", "netRx", "netTx", "blkRead", "blkWrite"] as const;
/** Values only a host has. A container's history, and a host's from before its agent reported them, comes without. */
const HOST_VALUES = ["temp", "swap", "swapTotal"] as const;
/** Filesystems the disk chart draws a line for, one fixed color each. The table lists every one. */
export const DISK_LINES = 6;
/** How long a zoom or pan has to rest before the finer data for it is fetched. */
const DETAIL_DELAY = 300;

type Bucketed = Pick<Series, "t" | "step" | (typeof VALUES)[number] | (typeof HOST_VALUES)[number]> & {
	from?: number;
	to?: number;
	filesystems?: FilesystemSeries[];
};

/** Merges the range with the finer buckets of a zoomed window. Range buckets that overlap the window are left out. */
export function mergeView(base: Bucketed, detail: Bucketed | null): View {
	const from = base.from ?? base.t[0] ?? 0;
	const to = base.to ?? (base.t[base.t.length - 1] ?? 0) + base.step;
	const mounts = [...new Set([...(base.filesystems ?? []), ...(detail?.filesystems ?? [])].map((f) => f.mount))].sort((a, b) => a.localeCompare(b));
	const fs = mounts.map((mount) => ({ mount, used: [] as (number | null)[], size: [] as (number | null)[] }));
	const view: View = {
		t: [],
		w: [],
		from,
		to,
		cpu: [],
		mem: [],
		memLimit: [],
		netRx: [],
		netTx: [],
		blkRead: [],
		blkWrite: [],
		temp: [],
		swap: [],
		swapTotal: [],
		fs,
	};
	const lookup = (source: Bucketed) => new Map((source.filesystems ?? []).map((f) => [f.mount, f]));
	const baseFs = lookup(base);
	const detailFs = detail ? lookup(detail) : baseFs;
	const push = (source: Bucketed, i: number) => {
		view.t.push(source.t[i]!);
		view.w.push(source.step);
		for (const key of VALUES) view[key].push(source[key][i] ?? null);
		for (const key of HOST_VALUES) view[key].push(source[key]?.[i] ?? null);
		const found = source === base ? baseFs : detailFs;
		for (const f of fs) {
			const from = found.get(f.mount);
			f.used.push(from?.used[i] ?? null);
			f.size.push(from?.size[i] ?? null);
		}
	};
	const start = detail?.t[0];
	const end = detail ? (detail.t[detail.t.length - 1] ?? 0) + detail.step : 0;
	let i = 0;
	if (detail && start !== undefined) {
		for (; i < base.t.length && base.t[i]! + base.step <= start; i++) push(base, i);
		for (let j = 0; j < detail.t.length; j++) push(detail, j);
		while (i < base.t.length && base.t[i]! < end) i++;
	}
	for (; i < base.t.length; i++) push(base, i);
	return view;
}

class ChartsPanel {
	private base: Series | null = null;
	private detail: Series | null = null;
	private view: View | null = null;
	private window: TimeWindow | null = null;
	private readonly charts = new Map<string, LineChart>();
	private readonly host: number;
	private readonly target: string;
	private range: string;
	private loading = 0;
	private detailing = 0;
	private detailTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly resetButton: HTMLButtonElement | null;
	/** The window the page address asked for, applied once the range has loaded. */
	private initial: TimeWindow | null;

	constructor(private readonly root: HTMLElement) {
		this.host = Number(root.dataset.host);
		this.target = root.dataset.target ?? "";
		this.range = root.dataset.range ?? LIVE_RANGE;
		this.initial = initialWindow(root);
		this.resetButton = root.querySelector<HTMLButtonElement>("[data-chart-reset]");
		const events = { window: (source: LineChart, window: TimeWindow | null, done: boolean) => this.moved(source, window, done) };
		for (const figure of root.querySelectorAll<HTMLElement>("[data-chart]")) {
			const plot = figure.querySelector<HTMLElement>("[data-chart-plot]")!;
			this.charts.set(figure.dataset.chart!, new LineChart(plot, events));
		}
		root.addEventListener("click", (e) => {
			const target = e.target as HTMLElement;
			const link = target.closest<HTMLAnchorElement>("[data-range-link]");
			if (link && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
				e.preventDefault();
				this.setRange(link.dataset.rangeLink!, link.href);
				return;
			}
			if (target.closest("[data-chart-reset]")) this.moved(null, null, true);
			const full = target.closest<HTMLButtonElement>("[data-chart-full]");
			if (full) void this.fullscreen(full.closest<HTMLElement>("[data-chart]")!);
		});
		root.querySelector<HTMLDetailsElement>("[data-chart-table]")?.addEventListener("toggle", () => this.table());
		document.addEventListener("fullscreenchange", () => {
			for (const button of root.querySelectorAll<HTMLButtonElement>("[data-chart-full]")) {
				const on = document.fullscreenElement === button.closest("[data-chart]");
				button.setAttribute("aria-pressed", String(on));
				button.textContent = on ? "Exit full screen" : "Full screen";
			}
		});
		matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
			for (const chart of this.charts.values()) chart.restyle();
		});
		void this.load();
	}

	private async fullscreen(figure: HTMLElement): Promise<void> {
		if (document.fullscreenElement === figure) await document.exitFullscreen();
		else await figure.requestFullscreen().catch(() => {});
	}

	private setRange(range: string, href: string): void {
		if (range === this.range) return;
		this.range = range;
		for (const a of this.root.querySelectorAll<HTMLAnchorElement>("[data-range-link]")) {
			if (a.dataset.rangeLink === range) a.setAttribute("aria-current", "true");
			else a.removeAttribute("aria-current");
		}
		history.replaceState(null, "", href);
		if (this.window) this.announce(null);
		this.forget();
		void this.load();
	}

	private url(query: string): string {
		return `/hosts/${this.host}/metrics.json?${query}&target=${encodeURIComponent(this.target)}`;
	}

	private async fetchSeries(query: string): Promise<Series> {
		const response = await fetch(this.url(query), { credentials: "same-origin", headers: { Accept: "application/json" } });
		if (!response.ok) throw new Error(String(response.status));
		return (await response.json()) as Series;
	}

	private async load(): Promise<void> {
		const ticket = ++this.loading;
		this.root.classList.add("is-loading");
		try {
			const data = await this.fetchSeries(`range=${encodeURIComponent(this.range)}`);
			if (ticket !== this.loading) return;
			this.base = data;
			this.draw();
			const initial = this.initial;
			this.initial = null;
			if (initial) {
				const window = { min: Math.max(initial.min, data.from), max: Math.min(initial.max, data.to) };
				if (window.max > window.min) this.moved(null, window, true);
			}
		} catch {
			if (ticket !== this.loading) return;
			for (const chart of this.charts.values()) chart.message("The history could not be loaded. Reload the page to try again.");
		} finally {
			if (ticket === this.loading) this.root.classList.remove("is-loading");
		}
	}

	/** Drops the zoomed window and its finer data. */
	private forget(): void {
		clearTimeout(this.detailTimer);
		this.detailing++;
		this.window = null;
		this.detail = null;
		this.resetButton?.toggleAttribute("hidden", true);
	}

	/**
	 * One chart was zoomed or panned: the others follow, and once it rests the finer data for the window is fetched.
	 * A window that settles, or a reset, is announced as a chart-window event, so the logs can show the same span.
	 */
	private moved(source: LineChart | null, window: TimeWindow | null, done: boolean): void {
		if (done) this.announce(window);
		if (window === null) {
			this.forget();
			for (const chart of this.charts.values()) chart.setWindow(null);
			this.draw();
			return;
		}
		this.window = window;
		this.resetButton?.toggleAttribute("hidden", false);
		for (const chart of this.charts.values()) if (chart !== source) chart.setWindow(window);
		if (!done) return;
		clearTimeout(this.detailTimer);
		this.detailTimer = setTimeout(() => void this.loadDetail(window), DETAIL_DELAY);
		this.table();
	}

	/** Tells the logs about the window and puts it in the page address, so the zoomed view can be shared or reloaded. */
	private announce(window: TimeWindow | null): void {
		const detail: ChartWindowDetail = { host: this.host, target: this.target, window };
		this.root.dispatchEvent(new CustomEvent<ChartWindowDetail>(CHART_WINDOW_EVENT, { bubbles: true, detail }));
		const url = new URL(location.href);
		if (window) {
			url.searchParams.set("range", this.range);
			url.searchParams.set("from", String(Math.floor(window.min)));
			url.searchParams.set("to", String(Math.ceil(window.max)));
		} else {
			url.searchParams.delete("from");
			url.searchParams.delete("to");
		}
		if (url.href !== location.href) history.replaceState(history.state, "", url);
	}

	private async loadDetail(window: TimeWindow): Promise<void> {
		const ticket = ++this.detailing;
		try {
			const data = await this.fetchSeries(`from=${Math.floor(window.min)}&to=${Math.ceil(window.max)}`);
			if (ticket !== this.detailing || !this.base) return;
			if (data.step >= this.base.step) return;
			this.detail = data;
			this.draw();
		} catch {
			// The coarser points stay. A later zoom tries again.
		}
	}

	private cpus(): number | null {
		return this.base?.cpus ?? (Number(this.root.dataset.cpus) || null);
	}

	private specs(v: View): Record<string, ChartData> {
		const cpus = this.cpus();
		const isHost = this.target === "";
		const memLimit = lastValue(v.memLimit);
		const network = networkUnit();
		const shared = { t: v.t, w: v.w, from: v.from, to: v.to };
		const hasSwap = v.swap.some((s) => s !== null);
		const swapTotal = lastValue(v.swapTotal);
		return {
			cpu: {
				...shared,
				kind: "percent",
				max: isHost ? 100 : undefined,
				label: "CPU, share of the host",
				format: percent,
				series: [{ label: "CPU", slot: 1, values: v.cpu.map((c) => cpuShare(c, cpus)) }],
			},
			mem: {
				...shared,
				kind: "bytes",
				max: isHost && memLimit ? Math.max(memLimit, hasSwap ? (swapTotal ?? 0) : 0) : undefined,
				label: "Memory used",
				format: (value) => (value === null ? "no data" : bytes(value)),
				series: hasSwap
					? [
							{ label: "Memory", slot: 1, values: v.mem },
							{ label: "Swap", slot: 2, values: v.swap },
						]
					: [{ label: "Used", slot: 1, values: v.mem }],
			},
			temp: {
				...shared,
				kind: "number",
				// Processors throttle around 100 °C, so that is a scale readings can be judged against.
				max: 100,
				label: "Processor temperature in °C",
				format: celsius,
				series: [{ label: "Processor", slot: 1, values: v.temp }],
			},
			net: {
				...shared,
				kind: network === "bits" ? "bitrate" : "rate",
				label: "Network traffic",
				format: (value) => networkRate(value, network),
				series: [
					{ label: "Received", slot: 1, values: v.netRx },
					{ label: "Sent", slot: 2, values: v.netTx },
				],
			},
			disk: {
				...shared,
				kind: "percent",
				max: 100,
				label: "Disk space used",
				format: percent,
				series: v.fs.slice(0, DISK_LINES).map((f, k) => ({
					label: f.mount,
					slot: k + 1,
					values: f.used.map((used, i) => share(used, f.size[i] ?? null)),
				})),
			},
			blk: {
				...shared,
				kind: "rate",
				label: "Disk reads and writes",
				format: rate,
				series: [
					{ label: "Read", slot: 1, values: v.blkRead },
					{ label: "Written", slot: 2, values: v.blkWrite },
				],
			},
		};
	}

	private draw(): void {
		if (!this.base) return;
		this.view = mergeView(this.base, this.detail);
		const specs = this.specs(this.view);
		for (const [key, chart] of this.charts) {
			const spec = specs[key]!;
			const figure = this.root.querySelector<HTMLElement>(`[data-chart="${key}"]`)!;
			const note = figure.querySelector<HTMLElement>("[data-chart-note]")!;
			const empty = spec.series.every((s) => s.values.every((v) => v === null));
			if (figure.hasAttribute("data-chart-optional")) figure.hidden = empty;
			note.textContent = empty ? "" : noteFor(key, spec, lastValue(this.view.memLimit), this.view.fs.length);
			legend(figure, spec, () => this.draw());
			if (empty) {
				chart.message(
					figure.dataset.chartEmpty || (this.range === LIVE_RANGE ? "No samples yet. They arrive every 10 seconds." : "No data for this range yet."),
				);
				continue;
			}
			chart.setWindow(this.window, false);
			chart.render(shownLines(figure, spec));
		}
		this.table();
	}

	/** New samples extend the one hour view. Longer ranges are built from rollups and stay as loaded. */
	live(sample: LiveSample): void {
		const d = this.base;
		if (!d || this.range !== LIVE_RANGE || sample.host !== this.host) return;
		const v = this.target === "" ? sample.stats : sample.containers[this.target];
		if (!v) return;
		const bucket = sample.t - (sample.t % d.step);
		const last = d.t[d.t.length - 1] ?? 0;
		if (bucket < last) return;
		const memLimit = this.target === "" ? (v.memTotal ?? null) : (v.memLimit ?? null);
		const row = {
			cpu: v.cpu ?? null,
			mem: v.mem ?? null,
			memLimit,
			netRx: v.netRx ?? null,
			netTx: v.netTx ?? null,
			blkRead: v.blkRead ?? null,
			blkWrite: v.blkWrite ?? null,
		};
		const extra = {
			temp: this.target === "" ? (v.temp ?? null) : null,
			swap: this.target === "" ? (v.swap ?? null) : null,
			swapTotal: this.target === "" ? (v.swapTotal ?? null) : null,
		};
		for (const k of HOST_VALUES) d[k] ??= d.t.map(() => null);
		/** Only filesystems already in the history get the new value. One whose history was turned off is not drawn. */
		const live = new Map((this.target === "" ? (sample.filesystems ?? []) : []).map((f) => [f.mount, f]));
		const fs = d.filesystems ?? [];
		if (bucket === last) {
			for (const k of VALUES) d[k][d[k].length - 1] = row[k];
			for (const k of HOST_VALUES) d[k]![d[k]!.length - 1] = extra[k];
			for (const f of fs) {
				const now = live.get(f.mount);
				if (!now) continue;
				f.used[f.used.length - 1] = now.used;
				f.size[f.size.length - 1] = now.size;
			}
		} else {
			for (let b = last + d.step; b <= bucket; b += d.step) {
				d.t.push(b);
				for (const k of VALUES) d[k].push(b === bucket ? row[k] : null);
				for (const k of HOST_VALUES) d[k]!.push(b === bucket ? extra[k] : null);
				for (const f of fs) {
					const now = b === bucket ? live.get(f.mount) : undefined;
					f.used.push(now?.used ?? null);
					f.size.push(now?.size ?? null);
				}
			}
			while (d.t.length > 0 && d.t[0]! < bucket - LIVE_SPAN + d.step) {
				d.t.shift();
				for (const k of VALUES) d[k].shift();
				for (const k of HOST_VALUES) d[k]!.shift();
				for (const f of fs) {
					f.used.shift();
					f.size.shift();
				}
			}
		}
		d.from = d.t[0] ?? d.from;
		d.to = bucket + d.step;
		if (sample.stats?.cpus) d.cpus = sample.stats.cpus;
		if (document.visibilityState === "visible") this.draw();
	}

	/** The rows behind the charts, newest first, limited to the zoomed window when there is one. */
	private table(): void {
		const details = this.root.querySelector<HTMLDetailsElement>("[data-chart-table]");
		const d = this.view;
		if (!details?.open || !d) return;
		const cpus = this.cpus();
		const network = networkUnit();
		const table = document.createElement("table");
		table.className = "table";
		const head = table.createTHead().insertRow();
		const disks = d.fs.map((f) => `Disk ${f.mount}`);
		const hasTemp = d.temp.some((v) => v !== null);
		const hasSwap = d.swap.some((v) => v !== null);
		const extras = [...(hasSwap ? ["Swap"] : []), ...(hasTemp ? ["Temperature"] : [])];
		for (const title of ["Time", "CPU", "Memory", "Received", "Sent", "Read", "Written", ...extras, ...disks]) {
			const th = document.createElement("th");
			th.textContent = title;
			if (title !== "Time") th.className = "right";
			head.append(th);
		}
		const body = table.createTBody();
		for (let i = d.t.length - 1; i >= 0; i--) {
			const t = d.t[i]!;
			if (this.window && (t + d.w[i]! <= this.window.min || t >= this.window.max)) continue;
			const cells = [cpuShare(d.cpu[i], cpus), d.mem[i], d.netRx[i], d.netTx[i], d.blkRead[i], d.blkWrite[i]];
			const used = d.fs.map((f) => share(f.used[i] ?? null, f.size[i] ?? null));
			const swap = hasSwap ? (d.swap[i] ?? null) : null;
			const temp = hasTemp ? (d.temp[i] ?? null) : null;
			if ([...cells, swap, temp, ...used].every((c) => c === null || c === undefined)) continue;
			const row = body.insertRow();
			const time = row.insertCell();
			time.textContent = formatTime(t, d.w[i]);
			time.className = "nowrap";
			const texts = [
				percent(cells[0]),
				cells[1] === null ? "no data" : bytes(cells[1]!),
				networkRate(cells[2], network),
				networkRate(cells[3], network),
				rate(cells[4]),
				rate(cells[5]),
				...(hasSwap ? [swap === null ? "no data" : bytes(swap)] : []),
				...(hasTemp ? [celsius(temp)] : []),
				...used.map((u) => percent(u)),
			];
			for (const text of texts) {
				const cell = row.insertCell();
				cell.textContent = text;
				cell.className = "right nowrap";
			}
		}
		const wrap = details.querySelector(".table-wrap")!;
		wrap.replaceChildren(body.rows.length > 0 ? table : message(this.window ? "No data in the zoomed window." : "No data for this range yet."));
	}
}

/** The window a page opens on, from the data-window-from and data-window-to the server put on the panel. */
export function initialWindow(root: HTMLElement): TimeWindow | null {
	const min = Number(root.dataset.windowFrom);
	const max = Number(root.dataset.windowTo);
	return root.dataset.windowFrom && root.dataset.windowTo && Number.isFinite(min) && Number.isFinite(max) && max > min ? { min, max } : null;
}

function message(text: string): HTMLElement {
	const p = document.createElement("p");
	p.className = "chart-empty muted";
	p.textContent = text;
	return p;
}

/** The share of a filesystem in use, as a percentage. */
function share(used: number | null, size: number | null): number | null {
	return used === null || size === null || size <= 0 ? null : (used / size) * 100;
}

function noteFor(key: string, spec: ChartData, memLimit: number | null, filesystems: number): string {
	if (key === "disk") {
		const more = filesystems - spec.series.length;
		const only = spec.series.length === 1 ? `${spec.series[0]!.label} now ${percent(lastValue(spec.series[0]!.values))}` : "";
		const rest = more > 0 ? `${more} more in the table` : "";
		return [only, rest].filter(Boolean).join(", ");
	}
	if (key === "cpu") {
		const values = spec.series[0]!.values.filter((v): v is number => v !== null);
		return `now ${percent(lastValue(spec.series[0]!.values))}, peak ${percent(Math.max(...values))}`;
	}
	if (key === "temp") {
		const values = spec.series[0]!.values.filter((v): v is number => v !== null);
		return `now ${celsius(lastValue(spec.series[0]!.values))}, peak ${celsius(Math.max(...values))}`;
	}
	if (key === "mem") {
		const now = lastValue(spec.series[0]!.values);
		return `now ${now === null ? "no data" : bytes(now)}${memLimit ? ` of ${bytes(memLimit)}` : ""}`;
	}
	return "";
}

/** Two series get a legend with a line key each. One series is named by the chart title. */
/** The lines of each chart that a click on its legend hid, by label, kept while the chart redraws. */
const hiddenLines = new WeakMap<HTMLElement, Set<string>>();

/**
 * Which lines stay hidden after a click on one legend entry. A click shows only that line, and a click on the only line
 * shown brings all back. With Ctrl or Cmd held, a click hides or shows that line alone. Never hides every line.
 */
export function legendClick(labels: string[], hidden: ReadonlySet<string>, clicked: string, toggle: boolean): Set<string> {
	const now = new Set(labels.filter((l) => hidden.has(l)));
	if (toggle) {
		if (now.has(clicked)) now.delete(clicked);
		else now.add(clicked);
		return now.size >= labels.length ? new Set() : now;
	}
	const alone = labels.every((l) => l === clicked || now.has(l)) && !now.has(clicked);
	return alone ? new Set() : new Set(labels.filter((l) => l !== clicked));
}

/** A chart's data with the lines its legend hid left out. */
export function shownLines(figure: HTMLElement, spec: ChartData): ChartData {
	const hidden = hiddenLines.get(figure);
	if (!hidden || hidden.size === 0 || spec.series.length < 2) return spec;
	const series = spec.series.filter((s) => !hidden.has(s.label));
	return series.length === 0 ? spec : { ...spec, series };
}

/**
 * Lists the lines of a chart with their latest values. Each entry is a button that narrows the chart to its line, and
 * redraw draws the chart again after a click.
 */
export function legend(figure: HTMLElement, spec: ChartData, redraw: () => void): void {
	let box = figure.querySelector<HTMLElement>(".chart-legend");
	if (spec.series.length < 2) {
		box?.remove();
		hiddenLines.delete(figure);
		return;
	}
	if (!box) {
		box = document.createElement("div");
		box.className = "chart-legend";
		figure.querySelector("figcaption")!.after(box);
	}
	const labels = spec.series.map((s) => s.label);
	const hidden = hiddenLines.get(figure) ?? new Set<string>();
	box.replaceChildren();
	for (const s of spec.series) {
		const item = document.createElement("button");
		item.type = "button";
		item.className = "chart-legend-item";
		item.setAttribute("aria-pressed", String(!hidden.has(s.label)));
		item.title = "Show only this line. Ctrl or Cmd and click hides or shows it alone.";
		const key = document.createElement("span");
		key.className = `chart-key s${s.slot}`;
		const label = document.createElement("span");
		label.textContent = `${s.label} ${spec.format(lastValue(s.values))}`;
		item.append(key, label);
		item.addEventListener("click", (e) => {
			hiddenLines.set(figure, legendClick(labels, hiddenLines.get(figure) ?? new Set(), s.label, e.ctrlKey || e.metaKey));
			redraw();
		});
		box.append(item);
	}
}

export function startCharts(): ((sample: LiveSample) => void) | null {
	const panels = [...document.querySelectorAll<HTMLElement>("[data-charts]")].map((root) => new ChartsPanel(root));
	if (panels.length === 0) return null;
	return (sample) => {
		for (const panel of panels) panel.live(sample);
	};
}
