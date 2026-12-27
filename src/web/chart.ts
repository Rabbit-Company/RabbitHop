import { Chart, Filler, LinearScale, LineController, LineElement, PointElement, Tooltip, type ChartDataset, type ChartOptions, type Scale } from "chart.js";
import zoomPlugin from "chartjs-plugin-zoom";
import { outputTime } from "../shared/output-time.ts";
import { pageDisplay } from "./prefs.ts";
import { compactBits, compactBytes, ticks } from "../shared/units.ts";

Chart.register(LineController, LineElement, PointElement, LinearScale, Filler, Tooltip, zoomPlugin);

/**
 * Values are bytes for bytes, rate and bitrate. A bitrate chart reads them as bits per second. Number and persec are
 * plain counts, seconds a duration.
 */
export type ChartKind = "percent" | "bytes" | "rate" | "bitrate" | "minutes" | "number" | "persec" | "seconds";

/** Kinds whose scale counts in plain numbers rather than bytes. */
const PLAIN = new Set<ChartKind>(["percent", "minutes", "number", "persec", "seconds"]);

const SI = ["", "k", "M", "G", "T", "P"];

/** A count such as 1.5k or 12M, for axis labels. */
export function compactNumber(v: number): string {
	if (v === 0) return "0";
	const size = Math.abs(v);
	if (size < 1) return String(Number(v.toPrecision(2)));
	const exp = Math.max(0, Math.min(SI.length - 1, Math.floor(Math.log10(size) / 3)));
	const n = Number((v / 1000 ** exp).toPrecision(3));
	return `${n}${SI[exp]}`;
}

/** A duration such as 250 ms, 4.5 s or 3 min, for axis labels. */
export function compactSeconds(v: number): string {
	if (v === 0) return "0";
	const size = Math.abs(v);
	if (size < 1) return `${Number((v * 1000).toPrecision(3))} ms`;
	if (size < 120) return `${Number(v.toPrecision(3))} s`;
	if (size < 7200) return `${Number((v / 60).toPrecision(3))} min`;
	return `${Number((v / 3600).toPrecision(3))} h`;
}

export interface ChartSeries {
	label: string;
	/** The categorical color, 1 to 6, kept by the series however many others are shown. */
	slot: number;
	values: (number | null)[];
}

export interface ChartData {
	/** Start of each bucket, in seconds. */
	t: number[];
	/** Width of each bucket in seconds. A zoomed window has finer buckets than the range around it. */
	w: number[];
	/** The whole range the chart can show, which zooming and panning stay within. */
	from: number;
	to: number;
	series: ChartSeries[];
	kind: ChartKind;
	/** Fixed top of the scale, such as 100% or the host's memory. */
	max?: number;
	/** How a value reads in the tooltip and the table. */
	format(value: number | null): string;
	label: string;
	/** Spans shaded behind the lines, such as time on battery, in seconds. */
	bands?: { from: number; to: number }[];
	/** Draws a bar for each bucket, side by side when there are several series, instead of lines. */
	bars?: boolean;
	/** Puts the bars of a bucket on top of each other, so their height is the total. */
	stacked?: boolean;
	/** Moments marked with a thin line, such as a deploy. Pointing at one shows what happened. */
	marks?: ChartMark[];
}

export interface ChartMark {
	/** When it happened, in seconds. */
	at: number;
	/** One line that says what happened, such as Deployed version 12 of shop on nas, and how it ended when that was not well. */
	text: string;
	/** More lines for the pointer, such as the version's message and who did it. */
	detail: string[];
	/** Drawn in the color for problems. */
	failed: boolean;
}

/** How near the pointer has to be to a mark, in pixels, to point at it. */
const MARK_REACH = 5;
/** Changes listed in a bucket's tooltip before the rest are counted. */
const MARKS_LISTED = 3;

export interface TimeWindow {
	min: number;
	max: number;
}

export interface ChartEvents {
	/** The visible window moves while a zoom or pan is under way, or settles when done is true. Null after a reset. */
	window(chart: LineChart, window: TimeWindow | null, done: boolean): void;
}

/** The narrowest window zooming reaches, in seconds. */
export const MIN_SPAN = 60;

function axisLabel(kind: ChartKind, v: number): string {
	if (kind === "percent") return `${Number(v.toPrecision(3))}%`;
	if (kind === "number") return compactNumber(v);
	if (kind === "persec") return `${compactNumber(v)}/s`;
	if (kind === "seconds") return compactSeconds(v);
	if (kind === "minutes") return `${Number(v.toPrecision(3))} min`;
	if (kind === "bitrate") return compactBits(v * 8);
	return kind === "rate" ? `${compactBytes(v)}/s` : compactBytes(v);
}

const TIME_STEPS = [
	10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400, 172_800, 432_000, 604_800, 864_000, 1_209_600, 2_592_000, 7_776_000,
];

/** Ticks on whole minutes, hours and days in the chart's time zone, spaced to leave room for their labels. */
export function timeTicks(from: number, to: number, width: number): { values: number[]; step: number } {
	const room = Math.max(2, Math.floor(width / 72));
	const span = to - from;
	const step = TIME_STEPS.find((s) => span / s <= room) ?? TIME_STEPS[TIME_STEPS.length - 1]!;
	const offset = step >= 3600 ? -zoneOffset(from) : 0;
	const values: number[] = [];
	for (let v = Math.ceil((from - offset) / step) * step + offset; v <= to; v += step) values.push(v);
	return { values, step };
}

/** Charts use the viewer's time zone and clock from Settings, like job output and logs. */
const ZONE = pageDisplay().timeZone;
const CLOCK = pageDisplay().clock;
const HOUR_CYCLE = CLOCK === "12h" ? "h12" : "h23";
/** 14:05 keeps its leading zero, a 12 hour clock reads 2:05 pm. */
const HOUR = CLOCK === "12h" ? "numeric" : "2-digit";

function zoneFormat(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
	try {
		return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: ZONE });
	} catch {
		return new Intl.DateTimeFormat("en-GB", options);
	}
}

const hms = zoneFormat({ hour: HOUR, minute: "2-digit", second: "2-digit", hourCycle: HOUR_CYCLE });
const hm = zoneFormat({ hour: HOUR, minute: "2-digit", hourCycle: HOUR_CYCLE });
const md = zoneFormat({ month: "short", day: "numeric" });

/** Seconds the chart's time zone is ahead of UTC at time t, so ticks land on whole hours and days there. */
export function zoneOffset(t: number): number {
	const date = new Date(Math.floor(t) * 1000);
	return (Date.parse(`${outputTime(date, { timeZone: ZONE }).replace(" ", "T")}Z`) - date.getTime()) / 1000;
}

function tickLabel(t: number, step: number): string {
	const date = new Date(t * 1000);
	return (step >= 86_400 ? md : step < 60 ? hms : hm).format(date);
}

/** Like 2026-11-16 14:43, with seconds when steps are under a minute, so rows ten seconds apart do not read alike. */
export function formatTime(t: number, step = 60): string {
	return outputTime(new Date(t * 1000), { timeZone: ZONE, clock: CLOCK, seconds: step < 60 });
}

/** The time a bar covers, like 2026-12-26 13:00 to 14:00, or only the date for a day. */
export function spanLabel(t: number, w: number): string {
	const start = formatTime(t, w);
	if (w >= 86_400) {
		const day = start.slice(0, 10);
		return w === 86_400 ? day : `${day} to ${formatTime(t + w - 1, w).slice(0, 10)}`;
	}
	return `${start} to ${formatTime(t + w, w).slice(11)}`;
}

export function lastValue(values: (number | null)[]): number | null {
	for (let i = values.length - 1; i >= 0; i--) if (values[i] !== null) return values[i]!;
	return null;
}

interface Palette {
	series: string[];
	grid: string;
	axis: string;
	muted: string;
	text: string;
	surface: string;
	border: string;
	warn: string;
	bad: string;
}

function palette(): Palette {
	const css = getComputedStyle(document.documentElement);
	const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
	return {
		series: [
			v("--series-1", "#257de0"),
			v("--series-2", "#f47230"),
			v("--series-3", "#00b894"),
			v("--series-4", "#f2a600"),
			v("--series-5", "#ee7fac"),
			v("--series-6", "#008a17"),
		],
		grid: v("--grid", "#e7ebf0"),
		axis: v("--axis", "#c2c8d0"),
		muted: v("--muted", "#5d6b7c"),
		text: v("--text", "#18202b"),
		surface: v("--surface", "#ffffff"),
		border: v("--border", "#dde3ea"),
		warn: v("--warn", "#a16207"),
		bad: v("--bad", "#c2261d"),
	};
}

/** A #rrggbb color with transparency, for the area under a line and the zoom selection. */
function alpha(color: string, amount: number): string {
	const m = /^#([0-9a-f]{6})$/i.exec(color);
	if (!m) return color;
	const n = parseInt(m[1]!, 16);
	return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${amount})`;
}

type Point = { x: number; y: number | null };

/**
 * A line chart over time. Dragging across it zooms into that span, Shift and drag
 * pans, Ctrl and the wheel zooms (the wheel alone in full screen), and two fingers
 * pinch on touch screens. Double click resets. With focus, the arrow keys read the
 * values one bucket at a time.
 */
export class LineChart {
	private chart: Chart<"line", Point[]> | null = null;
	private data: ChartData | null = null;
	private window: TimeWindow | null = null;
	private index: number | null = null;
	private colors = palette();
	private canvas: HTMLCanvasElement | null = null;
	private tickStep = 60;
	private yTicks: number[] = [0, 1];
	private yMax = 1;
	private yMin = 0;
	private mark: ChartMark | null = null;
	private tip: HTMLElement | null = null;

	constructor(
		private readonly root: HTMLElement,
		private readonly events: ChartEvents,
	) {
		root.tabIndex = 0;
		root.addEventListener("keydown", (e) => this.key(e));
		root.addEventListener("focus", () => this.show(this.index ?? this.lastIndex()));
		root.addEventListener("blur", () => this.show(null));
		root.addEventListener("dblclick", () => this.events.window(this, null, true));
	}

	/** Called when the theme changes, so lines and labels follow the light or dark colors. */
	restyle(): void {
		this.colors = palette();
		if (this.data) this.render(this.data);
	}

	/** Shows a message in place of the chart, such as when there is no data yet. */
	message(text: string): void {
		this.chart?.destroy();
		this.chart = null;
		this.canvas = null;
		this.mark = null;
		this.tip = null;
		const p = document.createElement("p");
		p.className = "chart-empty muted";
		p.textContent = text;
		this.root.replaceChildren(p);
	}

	/** Moves the visible window, from another chart or a reset, without reporting it back. Redraws unless a render follows. */
	setWindow(window: TimeWindow | null, redraw = true): void {
		this.window = window;
		if (!redraw || !this.chart || !this.data) return;
		this.fitY();
		this.chart.options = this.options();
		this.chart.update("none");
	}

	render(data: ChartData): void {
		this.data = data;
		const datasets = data.series.map((s, k) => this.dataset(s, k, data));
		this.fitY();
		let chart = this.chart;
		if (!chart) {
			this.canvas = document.createElement("canvas");
			this.root.replaceChildren(this.canvas);
			chart = this.chart = new Chart<"line", Point[]>(this.canvas, {
				type: "line",
				data: { datasets },
				options: this.options(),
				plugins: [
					{
						id: "bands",
						beforeDatasetsDraw: (c) => {
							this.drawBands(c);
							this.drawBars(c);
						},
						afterDatasetsDraw: (c) => this.drawMarks(c),
						afterEvent: (c, args) => this.pointMark(c, args),
					},
				],
			});
		} else {
			chart.data.datasets = datasets;
			chart.options = this.options();
			chart.update("none");
		}
		const last = data.series.map((s) => `${s.label} ${data.format(lastValue(s.values))}`).join(", ");
		const marks = data.marks?.length ?? 0;
		this.canvas!.setAttribute("role", "img");
		this.canvas!.setAttribute(
			"aria-label",
			`${data.label}. Latest: ${last}.${marks > 0 ? ` ${marks} ${marks === 1 ? "change" : "changes"} of stacks marked.` : ""} Use the arrow keys to read values, drag to zoom, Shift and drag to pan, double click to reset.`,
		);
		if (this.mark) {
			// A reload brings new objects for the same changes. The one pointed at stays pointed at.
			const same = data.marks?.find((m) => m.at === this.mark!.at && m.text === this.mark!.text);
			if (same) this.mark = same;
			else this.hideMark();
		}
		if (this.index !== null) this.show(Math.min(this.index, data.t.length - 1));
	}

	private dataset(s: ChartSeries, k: number, data: ChartData): ChartDataset<"line", Point[]> {
		const color = this.colors.series[s.slot - 1]!;
		const points: Point[] = data.t.map((t, i) => ({ x: t + data.w[i]! / 2, y: s.values[i] ?? null }));
		/** A value with gaps on both sides has no line to sit on, so it gets a dot. */
		const lone = (i: number) => s.values[i] !== null && (s.values[i - 1] ?? null) === null && (s.values[i + 1] ?? null) === null;
		// Bars are drawn by drawBars. The points stay, without a line, for the tooltip and the keyboard.
		if (data.bars)
			return {
				label: s.label,
				data: points,
				parsing: false,
				normalized: true,
				showLine: false,
				borderColor: color,
				backgroundColor: color,
				pointRadius: 0,
				pointHoverRadius: 0,
			};
		return {
			label: s.label,
			data: points,
			parsing: false,
			normalized: true,
			borderColor: color,
			backgroundColor: data.series.length === 1 ? alpha(color, 0.16) : color,
			fill: data.series.length === 1 && k === 0 ? "origin" : false,
			borderWidth: 1.75,
			tension: 0,
			spanGaps: false,
			pointRadius: (ctx) => (lone(ctx.dataIndex) ? 2 : 0),
			pointBackgroundColor: color,
			pointHoverRadius: 4,
			pointHoverBorderWidth: 2,
			pointHoverBorderColor: this.colors.surface,
			pointHoverBackgroundColor: color,
		};
	}

	private options(): ChartOptions<"line"> {
		const c = this.colors;
		const data = this.data!;
		const shown = this.visible();
		const fullscreen = () => document.fullscreenElement?.contains(this.root) ?? false;
		const report = (done: boolean) => {
			if (!this.chart) return;
			const x = this.chart.scales.x!;
			this.window = { min: x.min, max: x.max };
			if (done) {
				this.fitY();
				this.chart.options = this.options();
				this.chart.update("none");
			}
			this.events.window(this, this.window, done);
		};
		return {
			responsive: true,
			maintainAspectRatio: false,
			animation: false as const,
			interaction: { mode: "index" as const, intersect: false, axis: "x" as const },
			layout: { padding: { top: 6, right: 4 } },
			scales: {
				x: {
					type: "linear" as const,
					min: shown.min,
					max: shown.max,
					grid: { display: false },
					border: { color: c.axis },
					ticks: {
						color: c.muted,
						font: { size: 11 },
						maxRotation: 0,
						autoSkip: false,
						callback: (value: string | number) => tickLabel(Number(value), this.tickStep),
					},
					afterBuildTicks: (scale: Scale) => {
						const { values, step } = timeTicks(scale.min, scale.max, scale.width || this.root.clientWidth);
						this.tickStep = step;
						scale.ticks = values.map((value) => ({ value }));
					},
				},
				y: {
					type: "linear" as const,
					min: this.yMin,
					max: this.yMax,
					grid: { color: (ctx: { tick?: { value: number } }) => (ctx.tick?.value === 0 ? c.axis : c.grid) },
					border: { display: false },
					ticks: { color: c.muted, font: { size: 11 }, callback: (value: string | number) => axisLabel(data.kind, Number(value)) },
					afterBuildTicks: (scale: Scale) => {
						scale.ticks = this.yTicks.map((value) => ({ value }));
					},
				},
			},
			plugins: {
				legend: { display: false },
				tooltip: {
					backgroundColor: c.surface,
					titleColor: c.text,
					bodyColor: c.text,
					footerColor: c.text,
					borderColor: c.border,
					borderWidth: 1,
					padding: 8,
					boxPadding: 4,
					usePointStyle: true,
					callbacks: {
						title: (items: { dataIndex: number }[]) => {
							const i = items[0]?.dataIndex;
							if (i === undefined) return "";
							return data.bars ? spanLabel(data.t[i]!, data.w[i]!) : formatTime(data.t[i]!, data.w[i]!);
						},
						footer: (items: { dataIndex: number }[]) => {
							const i = items[0]?.dataIndex;
							if (i === undefined || !data.stacked || data.series.length < 2) return "";
							const values = data.series.map((s) => s.values[i]).filter((v): v is number => v !== null && v !== undefined);
							return values.length === 0 ? "" : `Total ${data.format(values.reduce((a, b) => a + b, 0))}`;
						},
						// Changes in the bucket, so the keyboard reads them too.
						afterBody: (items: { dataIndex: number }[]) => {
							const i = items[0]?.dataIndex;
							if (i === undefined || !data.marks?.length) return [];
							const inside = data.marks.filter((m) => m.at >= data.t[i]! && m.at < data.t[i]! + data.w[i]!).sort((a, b) => a.at - b.at);
							if (inside.length === 0) return [];
							const listed = inside.slice(0, MARKS_LISTED).map((m) => m.text);
							if (inside.length > MARKS_LISTED) listed.push(`and ${inside.length - MARKS_LISTED} more changes`);
							return ["", ...listed];
						},
						label: (item: { dataIndex: number; datasetIndex: number }) => {
							const s = data.series[item.datasetIndex]!;
							return ` ${data.format(s.values[item.dataIndex] ?? null)} ${s.label}`;
						},
					},
				},
				zoom: {
					limits: { x: { min: data.from, max: data.to, minRange: MIN_SPAN } },
					pan: {
						enabled: true,
						mode: "x" as const,
						modifierKey: "shift" as const,
						onPan: () => report(false),
						onPanComplete: () => report(true),
					},
					zoom: {
						mode: "x" as const,
						drag: { enabled: true, threshold: 6, backgroundColor: alpha(c.series[0]!, 0.12), borderColor: c.series[0]!, borderWidth: 1 },
						wheel: { enabled: true, speed: 0.15 },
						pinch: { enabled: true },
						onZoomStart: ({ event }: { event: Event }) =>
							event.type !== "wheel" || fullscreen() || (event as WheelEvent).ctrlKey || (event as WheelEvent).metaKey,
						onZoom: () => report(false),
						onZoomComplete: () => report(true),
					},
				},
			},
		};
	}

	/** Shades the data's bands, clipped to the plot. */
	private drawBands(chart: Chart): void {
		const bands = this.data?.bands;
		const x = chart.scales.x;
		if (!bands?.length || !x) return;
		const { top, bottom, left, right } = chart.chartArea;
		const ctx = chart.ctx;
		ctx.save();
		ctx.fillStyle = alpha(this.colors.warn, 0.16);
		for (const b of bands) {
			const from = Math.max(left, x.getPixelForValue(b.from));
			const to = Math.min(right, x.getPixelForValue(b.to));
			if (to > from) ctx.fillRect(from, top, Math.max(1, to - from), bottom - top);
		}
		ctx.restore();
	}

	/** Draws each bucket as bars from zero, one beside the other for each series, the hovered bucket at full strength. */
	private drawBars(chart: Chart): void {
		const data = this.data;
		const x = chart.scales.x;
		const y = chart.scales.y;
		if (!data?.bars || !x || !y) return;
		const { top, bottom, left, right } = chart.chartArea;
		const active = chart.getActiveElements()[0]?.index ?? null;
		const zero = Math.min(bottom, Math.max(top, y.getPixelForValue(0)));
		const count = data.series.length;
		const ctx = chart.ctx;
		ctx.save();
		ctx.beginPath();
		ctx.rect(left, top, right - left, bottom - top);
		ctx.clip();
		data.t.forEach((t, i) => {
			const from = x.getPixelForValue(t);
			const to = x.getPixelForValue(t + data.w[i]!);
			if (to < left || from > right) return;
			const gap = Math.min(4, (to - from) * 0.15);
			const each = Math.max(1, (to - from - gap) / (data.stacked ? 1 : count));
			// Stacked bars grow from the last one in their direction, so values below zero stack downwards.
			let up = 0;
			let down = 0;
			data.series.forEach((s, k) => {
				const v = s.values[i];
				if (v === null || v === undefined) return;
				const color = this.colors.series[s.slot - 1]!;
				ctx.fillStyle = active === null || active === i ? color : alpha(color, 0.72);
				if (data.stacked) {
					const base = v >= 0 ? up : down;
					const end = base + v;
					if (v >= 0) up = end;
					else down = end;
					const a = y.getPixelForValue(base);
					const b = y.getPixelForValue(end);
					// A thin line of the surface between parts keeps them apart.
					const split = k > 0 && Math.abs(a - b) > 3 ? 1 : 0;
					ctx.fillRect(from + gap / 2, Math.min(a, b), each, Math.max(1, Math.abs(a - b) - split));
					return;
				}
				const at = y.getPixelForValue(v);
				ctx.fillRect(from + gap / 2 + k * each, Math.min(at, zero), Math.max(1, each - (count > 1 ? 1 : 0)), Math.max(1, Math.abs(zero - at)));
			});
		});
		ctx.restore();
	}

	/** A thin dashed line for each mark, with a small flag on top. The one pointed at is solid. */
	private drawMarks(chart: Chart): void {
		const marks = this.data?.marks;
		const x = chart.scales.x;
		if (!marks?.length || !x) return;
		const { top, bottom, left, right } = chart.chartArea;
		const ctx = chart.ctx;
		ctx.save();
		for (const m of marks) {
			const at = Math.round(x.getPixelForValue(m.at)) + 0.5;
			if (at < left || at > right) continue;
			const on = this.mark === m;
			const color = m.failed ? this.colors.bad : this.colors.muted;
			ctx.strokeStyle = on ? color : alpha(color, 0.7);
			ctx.lineWidth = on ? 1.5 : 1;
			ctx.setLineDash(on ? [] : [3, 3]);
			ctx.beginPath();
			ctx.moveTo(at, top + 4);
			ctx.lineTo(at, bottom);
			ctx.stroke();
			ctx.fillStyle = color;
			ctx.beginPath();
			ctx.moveTo(at - 4, top);
			ctx.lineTo(at + 4, top);
			ctx.lineTo(at, top + 5);
			ctx.closePath();
			ctx.fill();
		}
		ctx.restore();
	}

	/** Shows what a mark is when the pointer is on its line, in place of the values. */
	private pointMark(chart: Chart, args: { event: { type: string; x: number | null; y: number | null }; changed?: boolean }): void {
		const marks = this.data?.marks;
		const e = args.event;
		if (!marks?.length || e.type === "mouseout" || e.x === null || e.y === null) {
			if (this.mark) {
				this.hideMark();
				args.changed = true;
			}
			return;
		}
		if (e.type !== "mousemove") return;
		const x = chart.scales.x!;
		const { top, bottom, left, right } = chart.chartArea;
		let near: ChartMark | null = null;
		let best = MARK_REACH + 1;
		if (e.y >= top && e.y <= bottom && e.x >= left - MARK_REACH && e.x <= right + MARK_REACH)
			for (const m of marks) {
				const distance = Math.abs(x.getPixelForValue(m.at) - e.x);
				if (distance < best) {
					best = distance;
					near = m;
				}
			}
		if (!near) {
			if (this.mark) {
				this.hideMark();
				args.changed = true;
			}
			return;
		}
		chart.setActiveElements([]);
		chart.tooltip?.setActiveElements([], { x: 0, y: 0 });
		args.changed = true;
		if (near === this.mark) return;
		this.mark = near;
		const tip = this.tip ?? document.createElement("div");
		tip.className = "chart-mark-tip";
		tip.setAttribute("role", "tooltip");
		const title = document.createElement("strong");
		title.textContent = formatTime(near.at, 60);
		const lines = [near.text, ...near.detail].map((text) => {
			const line = document.createElement("span");
			line.textContent = text;
			return line;
		});
		tip.replaceChildren(title, ...lines);
		if (!this.tip) {
			this.tip = tip;
			this.root.append(tip);
		}
		// Beside the line, on the side with room.
		const at = x.getPixelForValue(near.at);
		tip.style.top = `${top}px`;
		tip.style.left = "0px";
		const width = tip.offsetWidth;
		tip.style.left = `${at + 10 + width > this.root.clientWidth ? Math.max(0, at - 10 - width) : at + 10}px`;
	}

	private hideMark(): void {
		this.mark = null;
		this.tip?.remove();
		this.tip = null;
	}

	/** The window the chart shows: the zoomed one, or the whole range. */
	private visible(): TimeWindow {
		const data = this.data!;
		return this.window ?? { min: data.from, max: data.to };
	}

	/** Fits the value scale to what is visible, so zooming into a quiet stretch shows its detail. */
	private fitY(): void {
		const data = this.data;
		if (!data) return;
		const { min, max } = this.visible();
		let peak = 0;
		let low = 0;
		data.t.forEach((t, i) => {
			const x = t + data.w[i]! / 2;
			if (x < min || x > max) return;
			if (data.stacked) {
				let up = 0;
				let down = 0;
				for (const s of data.series) {
					const v = s.values[i];
					if (v === null || v === undefined) continue;
					if (v >= 0) up += v;
					else down += v;
				}
				peak = Math.max(peak, up);
				low = Math.min(low, down);
				return;
			}
			for (const s of data.series) {
				const v = s.values[i];
				if (v !== null && v !== undefined && v > peak) peak = v;
				if (v !== null && v !== undefined && v < low) low = v;
			}
		});
		const top =
			data.max && data.max > 0 && !this.window
				? Math.max(data.max, peak)
				: peak > 0
					? peak * 1.1
					: PLAIN.has(data.kind)
						? low < 0
							? 0
							: 1
						: data.kind === "bitrate"
							? 125
							: 1024;
		/** Bit scales step in round Kbps or Mbps, so their ticks are worked out in bits and turned back into bytes. */
		let values = data.kind === "bitrate" ? ticks(top * 8, "bits").map((v) => v / 8) : ticks(top, PLAIN.has(data.kind) ? "number" : "bytes");
		// Values below zero, such as a temperature, get ticks of the same size below the axis.
		this.yMin = 0;
		if (low < 0) {
			const span = ticks(top - low * 1.1, PLAIN.has(data.kind) ? "number" : "bytes");
			const step = span[1]! - span[0]!;
			const start = Math.floor((low * 1.1) / step) * step;
			values = [];
			for (let v = start; v < top + step * 0.999; v += step) values.push(Number(v.toPrecision(12)));
			if (values.length < 2) values.push(start + step);
			this.yMin = values[0]!;
		}
		let yMax = values[values.length - 1]!;
		if (!this.window && data.max && data.max >= peak) {
			values = values.filter((v) => v <= data.max!);
			yMax = data.max;
		}
		this.yTicks = values;
		this.yMax = yMax;
	}

	private lastIndex(): number | null {
		if (!this.data) return null;
		for (let i = this.data.t.length - 1; i >= 0; i--) if (this.data.series.some((s) => s.values[i] !== null)) return i;
		return null;
	}

	private key(e: KeyboardEvent): void {
		if (!this.data) return;
		const n = this.data.t.length;
		const i = this.index ?? this.lastIndex() ?? n - 1;
		const moves: Record<string, number> = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: n - 1 };
		if (e.key === "Escape") return this.show(null);
		if (!(e.key in moves)) return;
		e.preventDefault();
		this.show(Math.max(0, Math.min(n - 1, moves[e.key]!)));
	}

	/** Puts the tooltip on one bucket, as the pointer would, for keyboard users. */
	private show(index: number | null): void {
		this.index = index;
		const chart = this.chart;
		if (!chart || !this.data) return;
		if (index === null) {
			chart.setActiveElements([]);
			chart.tooltip?.setActiveElements([], { x: 0, y: 0 });
		} else {
			const active = this.data.series
				.map((_, datasetIndex) => ({ datasetIndex, index }))
				.filter((a) => this.data!.series[a.datasetIndex]!.values[index] !== null);
			const meta = chart.getDatasetMeta(0).data[index];
			chart.setActiveElements(active);
			chart.tooltip?.setActiveElements(active, { x: meta?.x ?? 0, y: meta?.y ?? 0 });
		}
		chart.update("none");
	}
}
