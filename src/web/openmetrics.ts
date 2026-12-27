import { bitRate, bytes, rate } from "../shared/units.ts";
import { compactNumber, compactSeconds, LineChart, zoneOffset, type ChartData, type ChartKind, type ChartMark, type TimeWindow } from "./chart.ts";
import { legend, shownLines } from "./charts.ts";

interface BoardData {
	range: string | null;
	step: number;
	from: number;
	to: number;
	t: number[];
	panels: { id: number; unit: string; style?: string; bar?: number; stat?: string; lines: { label: string; counter?: boolean; values: (number | null)[] }[] }[];
	marks?: BoardMark[];
}

/** A change of a stack the board marks, as data.json gives it. */
export interface BoardMark {
	id: number;
	at: number;
	stack: string;
	host: string;
	action: string;
	status: string;
	version: number | null;
	message: string | null;
	by: string | null;
}

/** What a board draws: the range, with a zoomed window's finer buckets in place of the coarse ones they cover. */
interface BoardView {
	t: number[];
	w: number[];
	from: number;
	to: number;
	/** Values by panel id, one array per line. */
	values: Map<number, (number | null)[][]>;
}

const DETAIL_DELAY = 300;
const SLOTS = 6;

const plain = (v: number) => {
	const size = Math.abs(v);
	if (size >= 1000) return compactNumber(v);
	return String(Number(v.toPrecision(3)));
};

const noData = (f: (v: number) => string) => (v: number | null) => (v === null || !Number.isFinite(v) ? "no data" : f(v));

/** How a panel unit is drawn: the chart kind, how its values read, and how stored values become drawn ones. */
export function unitSpec(unit: string): { kind: ChartKind; format: (v: number | null) => string; scale: number; max?: number } {
	switch (unit) {
		case "count":
			// Things counted come whole. A rate can make a bar's count fractional, and a slow counter's small ones stay visible.
			return { kind: "number", format: noData((v) => (Math.abs(v) >= 1 ? Math.round(v).toLocaleString("en") : String(Number(v.toPrecision(2))))), scale: 1 };
		case "persec":
			return { kind: "persec", format: noData((v) => `${plain(v)}/s`), scale: 1 };
		case "percent":
			return { kind: "percent", format: noData((v) => `${Number(v.toFixed(v < 10 ? 2 : 1))}%`), scale: 1 };
		case "ratio":
			return { kind: "percent", format: noData((v) => `${Number(v.toFixed(v < 10 ? 2 : 1))}%`), scale: 100 };
		case "bytes":
			return { kind: "bytes", format: noData((v) => bytes(v)), scale: 1 };
		case "rate":
			return { kind: "rate", format: noData((v) => rate(v)), scale: 1 };
		case "bitrate":
			return { kind: "bitrate", format: noData((v) => bitRate(v)), scale: 1 };
		case "seconds":
			return { kind: "seconds", format: noData(compactSeconds), scale: 1 };
		default:
			return { kind: "number", format: noData(plain), scale: 1 };
	}
}

export interface Bars {
	t: number[];
	w: number[];
	values: (number | null)[][];
}

/**
 * Groups buckets into bars of `size` seconds, or one bar a bucket for 0. A counter, stored as its rate per second,
 * becomes how much it went up in the bar; other series become their average. Bars of an hour or more start on the
 * hour and at midnight where `offset` says, the seconds to add to UTC times to find them.
 */
export function toBars(
	view: { t: number[]; w: number[] },
	lines: { counter: boolean; values: (number | null)[] }[],
	size: number,
	offset: (t: number) => number = () => 0,
): Bars {
	const out: Bars = { t: [], w: [], values: lines.map(() => []) };
	let cur: { start: number; end: number; sum: number[]; weight: number[]; seen: boolean[] } | null = null;
	const close = () => {
		if (!cur) return;
		const bar = cur;
		out.t.push(bar.start);
		out.w.push(bar.end - bar.start);
		lines.forEach((line, k) => out.values[k]!.push(!bar.seen[k] ? null : line.counter ? bar.sum[k]! : bar.sum[k]! / bar.weight[k]!));
	};
	view.t.forEach((t, i) => {
		const w = view.w[i]!;
		let start = t;
		let end = t + w;
		// A bucket wider than the bar, as in a long range, stays a bar of its own.
		if (size > w) {
			const shift = size >= 3600 ? offset(t) : 0;
			start = Math.floor((t - shift) / size) * size + shift;
			end = start + size;
		}
		if (!cur || cur.start !== start || t >= cur.end) {
			close();
			cur = { start, end, sum: lines.map(() => 0), weight: lines.map(() => 0), seen: lines.map(() => false) };
		}
		for (const [k, line] of lines.entries()) {
			const v = line.values[i];
			if (v === null || v === undefined) continue;
			cur.seen[k] = true;
			cur.sum[k]! += v * w;
			cur.weight[k]! += w;
		}
	});
	close();
	return out;
}

/** Like 5 min, 1 hour or 1 day, for the note on a bar panel. */
export function barSpan(seconds: number): string {
	if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
	if (seconds < 86_400) return `${Math.round(seconds / 3600)} ${seconds === 3600 ? "hour" : "hours"}`;
	return `${Math.round(seconds / 86_400)} ${seconds === 86_400 ? "day" : "days"}`;
}

/** In bars a counter is a count, so a rate unit becomes the count it adds up to. */
export function barUnit(unit: string, counters: boolean): string {
	if (!counters) return unit;
	return unit === "persec" || unit === "number" ? "count" : unit === "rate" || unit === "bitrate" ? "bytes" : unit;
}

/** What a change of a stack reads as on a chart. */
export function markOf(m: BoardMark): ChartMark {
	const what =
		m.action === "deploy"
			? m.version === null
				? `Deployed ${m.stack}`
				: `Deployed version ${m.version} of ${m.stack}`
			: m.action === "upgrade"
				? `Updated the images of ${m.stack}`
				: m.action === "start"
					? `Started ${m.stack}`
					: m.action === "stop"
						? `Stopped ${m.stack}`
						: m.action === "restart"
							? `Restarted ${m.stack}`
							: m.action === "down"
								? `Took down ${m.stack}`
								: `Changed ${m.stack}`;
	const end = m.status === "failed" ? ", failed" : m.status === "interrupted" ? ", interrupted" : m.status === "running" ? ", still running" : "";
	const detail: string[] = [];
	if (m.message && (m.action === "deploy" || m.action === "upgrade")) detail.push(m.message);
	if (m.by) detail.push(`By ${m.by}`);
	return { at: m.at, text: `${what} on ${m.host}${end}`, detail, failed: m.status === "failed" || m.status === "interrupted" };
}

/** The range's changes and those of a zoomed window, once each, as a long range may list only its newest ones. */
export function boardMarks(base: BoardData, detail: BoardData | null): ChartMark[] {
	const byId = new Map<number, BoardMark>();
	for (const m of [...(base.marks ?? []), ...(detail?.marks ?? [])]) byId.set(m.id, m);
	return [...byId.values()].sort((a, b) => a.at - b.at || a.id - b.id).map(markOf);
}

const RANGE_WORDS: Record<string, string> = {
	"1h": "last hour",
	"6h": "last 6 hours",
	"24h": "last 24 hours",
	"7d": "last 7 days",
	"30d": "last 30 days",
	"1y": "last year",
};

/**
 * The one value of a big number: the latest value, or over the time shown, how much a counter went up or the
 * average of another series. Buckets count when their middle is in the window.
 */
export function statValue(
	view: { t: number[]; w: number[] },
	line: { counter: boolean; values: (number | null)[] },
	mode: string,
	window: TimeWindow | null,
): number | null {
	let last: number | null = null;
	let sum = 0;
	let weight = 0;
	view.t.forEach((t, i) => {
		const w = view.w[i]!;
		const middle = t + w / 2;
		if (window && (middle < window.min || middle > window.max)) return;
		const v = line.values[i];
		if (v === null || v === undefined) return;
		last = v;
		sum += v * w;
		weight += w;
	});
	if (mode !== "total") return last;
	if (weight === 0) return null;
	return line.counter ? sum : sum / weight;
}

/** Merges the range with the finer buckets of a zoomed window. Range buckets that overlap the window are left out. */
export function mergeBoard(base: BoardData, detail: BoardData | null): BoardView {
	const view: BoardView = { t: [], w: [], from: base.from, to: base.to, values: new Map() };
	const lines = new Map(base.panels.map((p) => [p.id, p.lines.map(() => [] as (number | null)[])]));
	const detailPanels = new Map((detail?.panels ?? []).map((p) => [p.id, p]));
	const push = (source: BoardData, i: number) => {
		view.t.push(source.t[i]!);
		view.w.push(source.step);
		for (const p of base.panels) {
			const from = source === base ? p : detailPanels.get(p.id);
			const out = lines.get(p.id)!;
			for (let k = 0; k < out.length; k++) out[k]!.push(from?.lines[k]?.values[i] ?? null);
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
	view.values = lines;
	return view;
}

class Board {
	private base: BoardData | null = null;
	private detail: BoardData | null = null;
	private window: TimeWindow | null = null;
	private readonly charts = new Map<number, LineChart>();
	/** Big number panels, by panel id. */
	private readonly stats = new Map<number, HTMLElement>();
	private range: string;
	private loading = 0;
	private detailing = 0;
	private detailTimer: ReturnType<typeof setTimeout> | undefined;
	private pollTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly resetButton: HTMLButtonElement | null;
	private initial: TimeWindow | null;

	constructor(private readonly root: HTMLElement) {
		this.range = root.dataset.range ?? "24h";
		const from = Number(root.dataset.windowFrom);
		const to = Number(root.dataset.windowTo);
		this.initial = Number.isFinite(from) && Number.isFinite(to) && to > from ? { min: from, max: to } : null;
		this.resetButton = root.querySelector<HTMLButtonElement>("[data-chart-reset]");
		const events = { window: (source: LineChart, window: TimeWindow | null, done: boolean) => this.moved(source, window, done) };
		for (const figure of root.querySelectorAll<HTMLElement>("[data-chart]")) {
			if (figure.hasAttribute("data-om-empty")) continue;
			if (figure.dataset.omStyle === "stat") {
				this.stats.set(Number(figure.dataset.chart), figure.querySelector<HTMLElement>("[data-chart-plot]")!);
				continue;
			}
			this.charts.set(Number(figure.dataset.chart), new LineChart(figure.querySelector<HTMLElement>("[data-chart-plot]")!, events));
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
			if (full) {
				const figure = full.closest<HTMLElement>("[data-chart]")!;
				if (document.fullscreenElement === figure) void document.exitFullscreen();
				else void figure.requestFullscreen().catch(() => {});
			}
		});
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
		document.addEventListener("visibilitychange", () => {
			if (document.visibilityState === "visible" && this.base) void this.load(true);
		});
		if (this.charts.size > 0 || this.stats.size > 0) void this.load(false);
	}

	private async fetchData(query: string): Promise<BoardData> {
		const response = await fetch(`/metrics/boards/${this.root.dataset.omBoard}/data.json?${query}`, {
			credentials: "same-origin",
			headers: { Accept: "application/json" },
		});
		if (!response.ok) throw new Error(String(response.status));
		return (await response.json()) as BoardData;
	}

	private setRange(range: string, href: string): void {
		if (range === this.range) return;
		this.range = range;
		for (const a of this.root.querySelectorAll<HTMLAnchorElement>("[data-range-link]")) {
			if (a.dataset.rangeLink === range) a.setAttribute("aria-current", "true");
			else a.removeAttribute("aria-current");
		}
		history.replaceState(null, "", href);
		this.forget();
		for (const chart of this.charts.values()) chart.setWindow(null, false);
		void this.load(false);
	}

	/** Loads the range. A quiet reload keeps the zoom and its finer data, and leaves the charts as they are if it fails. */
	private async load(quiet: boolean): Promise<void> {
		const ticket = ++this.loading;
		clearTimeout(this.pollTimer);
		if (!quiet) this.root.classList.add("is-loading");
		try {
			const data = await this.fetchData(`range=${encodeURIComponent(this.range)}`);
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
			if (ticket !== this.loading || quiet) return;
			for (const chart of this.charts.values()) chart.message("The board could not be loaded. Reload the page to try again.");
			for (const box of this.stats.values()) statMessage(box, "The board could not be loaded. Reload the page to try again.");
		} finally {
			if (ticket === this.loading) {
				this.root.classList.remove("is-loading");
				// New buckets fill in while the page is open. A hidden tab waits until it is shown again.
				const every = Math.max(30, this.base?.step ?? 30) * 1000;
				this.pollTimer = setTimeout(() => {
					if (document.visibilityState === "visible") void this.load(true);
				}, every);
			}
		}
	}

	private forget(): void {
		clearTimeout(this.detailTimer);
		this.detailing++;
		this.window = null;
		this.detail = null;
		this.resetButton?.toggleAttribute("hidden", true);
	}

	private moved(source: LineChart | null, window: TimeWindow | null, done: boolean): void {
		if (done) this.remember(window);
		if (window === null) {
			this.forget();
			for (const chart of this.charts.values()) chart.setWindow(null, false);
			this.draw();
			return;
		}
		this.window = window;
		this.resetButton?.toggleAttribute("hidden", false);
		for (const chart of this.charts.values()) if (chart !== source) chart.setWindow(window);
		this.drawStats();
		if (!done) return;
		clearTimeout(this.detailTimer);
		this.detailTimer = setTimeout(() => void this.loadDetail(window), DETAIL_DELAY);
	}

	/** Puts the zoomed window in the page address, so it can be shared or reloaded. */
	private remember(window: TimeWindow | null): void {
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
			const data = await this.fetchData(`from=${Math.floor(window.min)}&to=${Math.ceil(window.max)}`);
			if (ticket !== this.detailing || !this.base || data.step >= this.base.step) return;
			this.detail = data;
			this.draw();
		} catch {
			// The coarser points stay. A later zoom tries again.
		}
	}

	private view: BoardView | null = null;

	/** Big numbers follow the zoom as it moves, from the data already loaded. */
	private drawStats(): void {
		const view = this.view;
		if (!this.base || !view) return;
		for (const p of this.base.panels) {
			const box = this.stats.get(p.id);
			if (!box) continue;
			const raw = view.values.get(p.id) ?? [];
			const items = p.lines.map((line, k) => {
				const counter = line.counter === true;
				const unit = unitSpec(p.stat === "total" ? barUnit(p.unit, counter) : p.unit);
				const value = statValue(view, { counter, values: raw[k] ?? [] }, p.stat ?? "last", this.window);
				return { label: line.label, slot: (k % SLOTS) + 1, value: value === null ? null : value * unit.scale, format: unit.format };
			});
			if (items.every((i) => i.value === null)) {
				statMessage(box, this.window ? "No data in the zoomed time." : "No data for this range yet.");
				continue;
			}
			const note = document.createElement("p");
			note.className = "om-stat-note muted small";
			note.textContent = p.stat === "total" ? `Total of the ${this.window ? "zoomed time" : (RANGE_WORDS[this.range] ?? "shown time")}` : "Latest value";
			box.replaceChildren(
				...items.map((item) => {
					const cell = document.createElement("div");
					cell.className = "om-stat-item";
					const value = document.createElement("span");
					value.className = "om-stat-value";
					value.textContent = item.format(item.value);
					cell.append(value);
					if (items.length > 1) {
						const label = document.createElement("span");
						label.className = "om-stat-label";
						const key = document.createElement("span");
						key.className = `chart-key s${item.slot}`;
						const text = document.createElement("span");
						text.textContent = item.label;
						label.append(key, text);
						cell.append(label);
					}
					return cell;
				}),
				note,
			);
		}
	}

	private draw(): void {
		if (!this.base) return;
		const view = mergeBoard(this.base, this.detail);
		this.view = view;
		this.drawStats();
		const marks = boardMarks(this.base, this.detail);
		for (const p of this.base.panels) {
			const chart = this.charts.get(p.id);
			if (!chart) continue;
			const figure = this.root.querySelector<HTMLElement>(`[data-chart="${p.id}"]`)!;
			const bars = p.style === "bars" || p.style === "stacked";
			const raw = view.values.get(p.id) ?? [];
			const lines = p.lines.map((line, k) => ({ counter: line.counter === true, values: raw[k] ?? [] }));
			const shown = bars ? toBars(view, lines, p.bar ?? 0, (t) => -zoneOffset(t)) : { t: view.t, w: view.w, values: lines.map((l) => l.values) };
			const unit = unitSpec(
				bars
					? barUnit(
							p.unit,
							lines.some((l) => l.counter),
						)
					: p.unit,
			);
			const note = figure.querySelector<HTMLElement>("[data-chart-note]");
			if (note) note.textContent = bars && shown.w.length > 0 ? `${barSpan(Math.max(p.bar ?? 0, (this.detail ?? this.base).step))} a bar` : "";
			const spec: ChartData = {
				t: shown.t,
				w: shown.w,
				from: view.from,
				to: view.to,
				kind: unit.kind,
				max: unit.max,
				bars,
				stacked: p.style === "stacked",
				marks,
				label: figure.querySelector(".chart-title")?.textContent ?? "",
				format: unit.format,
				series: p.lines.map((line, k) => ({
					label: line.label,
					slot: (k % SLOTS) + 1,
					values: (shown.values[k] ?? []).map((v) => (v === null ? null : v * unit.scale)),
				})),
			};
			legend(figure, spec, () => this.draw());
			if (spec.series.every((s) => s.values.every((v) => v === null))) {
				chart.message(this.range === "1h" || this.range === "6h" ? "No values yet. They appear after the next reads." : "No data for this range yet.");
				continue;
			}
			chart.setWindow(this.window, false);
			chart.render(shownLines(figure, spec));
		}
	}
}

function statMessage(box: HTMLElement, text: string): void {
	const p = document.createElement("p");
	p.className = "chart-empty muted";
	p.textContent = text;
	box.replaceChildren(p);
}

/** Narrows long lists of series as you type and counts what is ticked. */
function pickers(): void {
	for (const input of document.querySelectorAll<HTMLInputElement>("[data-om-filter]")) {
		const form = input.form;
		if (!form) continue;
		input.addEventListener("input", () => {
			const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
			for (const group of form.querySelectorAll<HTMLElement>("[data-om-group]")) {
				let shown = 0;
				for (const row of group.querySelectorAll<HTMLElement>("[data-om-row]")) {
					const text = row.dataset.omText ?? "";
					const match = words.every((w) => text.includes(w));
					row.hidden = !match;
					if (match) shown++;
				}
				group.hidden = shown === 0;
				if (group instanceof HTMLDetailsElement && words.length > 0 && shown > 0) group.open = true;
			}
		});
		// Enter in the filter would send the form.
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") e.preventDefault();
		});
		// A metric kept whole keeps every series it serves, so its own boxes are ticked and wait. The server keeps them all.
		const wholeOf = (whole: HTMLInputElement) => {
			for (const box of whole.closest("[data-om-group]")?.querySelectorAll<HTMLInputElement>('input[name="keep"]') ?? []) {
				if (whole.checked) box.checked = true;
				box.disabled = whole.checked;
			}
		};
		for (const whole of form.querySelectorAll<HTMLInputElement>("[data-om-whole]")) wholeOf(whole);
		form.addEventListener("change", (e) => {
			const whole = (e.target as HTMLElement).closest<HTMLInputElement>("[data-om-whole]");
			if (whole) wholeOf(whole);
		});
		const count = form.querySelector<HTMLElement>("[data-om-count]");
		if (count) {
			const room = Number(count.dataset.omRoom);
			const update = () => {
				const ticked = form.querySelectorAll<HTMLInputElement>('input[name="keep"]:checked').length;
				count.textContent = `${ticked} ticked${Number.isFinite(room) ? ` of up to ${room}` : ""}`;
				count.classList.toggle("warn-text", Number.isFinite(room) && ticked > room);
			};
			form.addEventListener("change", update);
			update();
		}
	}
}

export function openMetrics(): void {
	for (const root of document.querySelectorAll<HTMLElement>("[data-om-board]")) new Board(root);
	pickers();
}
