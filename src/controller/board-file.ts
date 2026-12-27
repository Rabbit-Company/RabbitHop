import { parseSelector, PERCENTILES, type Formula, type Selector } from "../shared/formula.ts";
import {
	BAR_SECONDS,
	isPanelStat,
	isPanelStyle,
	isPanelUnit,
	isPanelWidth,
	type Board,
	type Endpoint,
	type Panel,
	type StoredSeries,
} from "./db/openmetrics.ts";

/**
 * A board as a file, to keep or to bring to another RabbitHop. Series and endpoints go by name, as their ids differ
 * between installs, and so do the stacks whose changes the board marks.
 */
export interface BoardFile {
	format: "rabbithop-board";
	version: 1;
	name: string;
	stacks: { host: string; stack: string }[];
	panels: {
		title: string;
		unit: string;
		width: string;
		style: string;
		bar: number;
		stat: string;
		lines: { label: string; endpoint: string; series: string }[];
		calcs: { label: string; of: FileSelector; by: FileSelector | null; q: number | null }[];
	}[];
}

export interface FileSelector {
	endpoint: string;
	name: string;
	labels: Record<string, string>;
}

/** What a file is read against: what this install has. */
export interface BoardPlace {
	endpoints: Endpoint[];
	series: StoredSeries[];
	stacks: { id: number; name: string; host: string }[];
}

export const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PANELS = 100;
const MAX_LINES = 12;
const TITLE = /^[^<>\n]{1,80}$/;
const BOARD_NAME = /^[^<>"\n]{1,64}$/;

export function boardToFile(board: Board, panels: Panel[], stackIds: number[], place: BoardPlace): BoardFile {
	const endpoints = new Map(place.endpoints.map((e) => [e.id, e.name]));
	const series = new Map(place.series.map((s) => [s.id, s]));
	const selector = (s: Selector): FileSelector => ({ endpoint: endpoints.get(s.endpoint) ?? "", name: s.name, labels: s.labels });
	return {
		format: "rabbithop-board",
		version: 1,
		name: board.name,
		stacks: place.stacks.filter((s) => stackIds.includes(s.id)).map((s) => ({ host: s.host, stack: s.name })),
		panels: panels.map((p) => ({
			title: p.title,
			unit: p.unit,
			width: p.width,
			style: p.style,
			bar: p.barSeconds,
			stat: p.stat,
			lines: p.series.flatMap((l) => {
				const s = series.get(l.seriesId);
				return s ? [{ label: l.label, endpoint: endpoints.get(s.endpointId) ?? "", series: s.key }] : [];
			}),
			calcs: p.calcs.map((c) => ({ label: c.label, of: selector(c.formula.of), by: c.formula.by ? selector(c.formula.by) : null, q: c.formula.q ?? null })),
		})),
	};
}

export interface ImportedBoard {
	name: string;
	stackIds: number[];
	panels: Pick<Panel, "title" | "unit" | "width" | "style" | "barSeconds" | "stat" | "series" | "calcs">[];
	/** What was left out, such as lines whose series are not kept here, in words. */
	skipped: string[];
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/**
 * Reads a board file against this install. Lines whose endpoint or series are missing, and stacks that do not exist,
 * are left out and listed. Gives what is wrong when it is not a board file at all.
 */
export function fileToBoard(raw: unknown, place: BoardPlace): ImportedBoard | string {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "This is not a board file.";
	const file = raw as Record<string, unknown>;
	if (file.format !== "rabbithop-board") return "This is not a board file exported from RabbitHop.";
	if (file.version !== 1) return "This board file comes from a newer RabbitHop. Update this one first.";
	const name = text(file.name, 64);
	if (!BOARD_NAME.test(name)) return "The board in the file has no usable name.";
	if (!Array.isArray(file.panels) || file.panels.length > MAX_PANELS) return `A board file holds up to ${MAX_PANELS} panels.`;
	const endpoints = new Map(place.endpoints.map((e) => [e.name, e.id]));
	const skipped: string[] = [];
	const selector = (v: unknown): Selector | null => {
		if (!v || typeof v !== "object") return null;
		const s = v as Record<string, unknown>;
		const endpoint = endpoints.get(text(s.endpoint, 200));
		if (endpoint === undefined) return null;
		return parseSelector({ endpoint, name: s.name, labels: s.labels });
	};

	const panels: ImportedBoard["panels"] = [];
	for (const item of file.panels as unknown[]) {
		if (!item || typeof item !== "object") continue;
		const p = item as Record<string, unknown>;
		const title = text(p.title, 80);
		if (!TITLE.test(title)) {
			skipped.push("a panel without a usable title");
			continue;
		}
		const series: Panel["series"] = [];
		for (const line of Array.isArray(p.lines) ? p.lines : []) {
			if (!line || typeof line !== "object") continue;
			const l = line as Record<string, unknown>;
			const endpointName = text(l.endpoint, 200);
			const key = text(l.series, 20_000);
			const endpoint = endpoints.get(endpointName);
			const found = endpoint === undefined ? undefined : place.series.find((s) => s.endpointId === endpoint && s.key === key);
			if (!found) {
				skipped.push(
					endpoint === undefined
						? `${key} of ${title}, as there is no endpoint named ${endpointName}`
						: `${key} of ${title}, as ${endpointName} does not keep it`,
				);
				continue;
			}
			if (!series.some((s) => s.seriesId === found.id)) series.push({ seriesId: found.id, label: text(l.label, 60) });
		}
		const calcs: Panel["calcs"] = [];
		for (const calc of Array.isArray(p.calcs) ? p.calcs : []) {
			if (!calc || typeof calc !== "object") continue;
			const c = calc as Record<string, unknown>;
			const of = selector(c.of);
			const by = c.by === null || c.by === undefined ? null : selector(c.by);
			const q = c.q === null || c.q === undefined ? null : Number(c.q);
			const valid =
				of !== null &&
				(c.by === null || c.by === undefined || by !== null) &&
				(q === null || ((PERCENTILES as readonly number[]).includes(q) && by === null && of.name.endsWith("_bucket")));
			if (!valid) {
				skipped.push(`a calculated line of ${title}, as its endpoint is missing here`);
				continue;
			}
			const formula: Formula = { of, by, q };
			calcs.push({ label: text(c.label, 60), formula });
		}
		if (series.length + calcs.length === 0) {
			skipped.push(`the panel ${title}, as none of its lines can be drawn here`);
			continue;
		}
		if (series.length + calcs.length > MAX_LINES)
			skipped.push(`${series.length + calcs.length - MAX_LINES} lines of ${title}, as a panel draws up to ${MAX_LINES}`);
		const bar = Number(p.bar);
		panels.push({
			title,
			unit: isPanelUnit(p.unit) ? p.unit : "number",
			width: isPanelWidth(p.width) ? p.width : "half",
			style: isPanelStyle(p.style) ? p.style : "lines",
			barSeconds: (BAR_SECONDS as readonly number[]).includes(bar) ? bar : 0,
			stat: isPanelStat(p.stat) ? p.stat : "last",
			series: series.slice(0, MAX_LINES),
			calcs: calcs.slice(0, Math.max(0, MAX_LINES - series.length)),
		});
	}

	const stackIds: number[] = [];
	for (const item of Array.isArray(file.stacks) ? file.stacks : []) {
		if (!item || typeof item !== "object") continue;
		const s = item as Record<string, unknown>;
		const found = place.stacks.find((x) => x.host === text(s.host, 200) && x.name === text(s.stack, 200));
		if (found) stackIds.push(found.id);
		else skipped.push(`changes of the stack ${text(s.stack, 200)} on ${text(s.host, 200)}, as it is not here`);
	}
	return { name, stackIds: [...new Set(stackIds)], panels, skipped };
}
