import { formulaEndpoints, formulaJson, parseFormula, type Formula } from "../../shared/formula.ts";
import type { SeriesKind } from "../../shared/openmetrics.ts";
import type { ScrapeTarget } from "../../shared/scrape.ts";
import { decrypt, encrypt } from "../lib/secrets.ts";
import { iso, sql, timestamp, withWriteLock } from "./index.ts";
import { DEFAULT_RETENTION, RANGES, type Range, type Retention } from "./metrics.ts";

/** An address that serves metrics, read by the agent of a host, or by the controller when hostId is null. */
export interface Endpoint {
	id: number;
	name: string;
	url: string;
	hostId: number | null;
	intervalSeconds: number;
	auth: ScrapeTarget["auth"];
	insecure: boolean;
	enabled: boolean;
}

/** One series picked to keep, such as `http_requests_total{code="500"}`. */
export interface StoredSeries {
	id: number;
	endpointId: number;
	key: string;
	name: string;
	labels: Record<string, string>;
	kind: SeriesKind;
	help: string;
}

export interface Board {
	id: number;
	name: string;
	position: number;
}

/** What a panel's values are, which decides how its axis and tooltip read. */
export const PANEL_UNITS = {
	number: "Plain number",
	persec: "Per second",
	percent: "Percent (0 to 100)",
	ratio: "Ratio shown as percent (0 to 1)",
	bytes: "Bytes",
	rate: "Bytes per second",
	bitrate: "Bytes per second, shown as bits",
	seconds: "Seconds",
} as const;
export type PanelUnit = keyof typeof PANEL_UNITS;
export const isPanelUnit = (value: unknown): value is PanelUnit => typeof value === "string" && Object.hasOwn(PANEL_UNITS, value);

export interface Panel {
	id: number;
	boardId: number;
	title: string;
	unit: PanelUnit;
	width: PanelWidth;
	/** Bars suit counts, such as invoices issued in each hour. Stacked bars add up to a total, such as paid and unpaid. */
	style: PanelStyle;
	/** How much time each bar covers, or 0 for the step of the range. */
	barSeconds: number;
	/** What a big number shows: the latest value, or the total over the shown time. */
	stat: PanelStat;
	position: number;
	series: { seriesId: number; label: string }[];
	/** Calculated lines, drawn after the series. */
	calcs: { label: string; formula: Formula }[];
}

export const PANEL_WIDTHS = ["quarter", "half", "full"] as const;
export type PanelWidth = (typeof PANEL_WIDTHS)[number];

export function isPanelWidth(value: unknown): value is PanelWidth {
	return (PANEL_WIDTHS as readonly unknown[]).includes(value);
}

export const PANEL_STATS = ["last", "total"] as const;
export type PanelStat = (typeof PANEL_STATS)[number];

export function isPanelStat(value: unknown): value is PanelStat {
	return (PANEL_STATS as readonly unknown[]).includes(value);
}

export const PANEL_STYLES = ["lines", "bars", "stacked", "stat"] as const;
export type PanelStyle = (typeof PANEL_STYLES)[number];

export function isPanelStyle(value: unknown): value is PanelStyle {
	return (PANEL_STYLES as readonly unknown[]).includes(value);
}

/** Bars cover whole minutes, hours or days, in the viewer's time zone for hours and days. */
export const BAR_SECONDS = [0, 60, 300, 900, 3600, 86_400] as const;

export interface AlertRule {
	id: number;
	name: string;
	/** The series watched, or null when the rule watches a formula. */
	seriesId: number | null;
	formula: Formula | null;
	op: "above" | "below";
	threshold: number;
	minutes: number;
	severity: "critical" | "warning" | "info";
	enabled: boolean;
}

/** Limits that keep the database small and fast, whatever an exporter serves. */
export const MAX_SERIES_PER_ENDPOINT = 200;
export const MAX_SERIES = 2000;
export const INTERVALS = [10, 15, 30, 60, 120, 300] as const;

function toEndpoint(r: any): Endpoint {
	const secret = r.auth_secret ? decrypt(r.auth_secret) : "";
	const auth: ScrapeTarget["auth"] =
		r.auth_kind === "bearer"
			? { kind: "bearer", token: secret }
			: r.auth_kind === "basic"
				? { kind: "basic", user: r.auth_user ?? "", password: secret }
				: { kind: "none" };
	return {
		id: Number(r.id),
		name: r.name,
		url: r.url,
		hostId: r.host_id === null ? null : Number(r.host_id),
		intervalSeconds: Number(r.interval_seconds),
		auth,
		insecure: Number(r.insecure) === 1,
		enabled: Number(r.enabled) === 1,
	};
}

function authColumns(auth: ScrapeTarget["auth"]) {
	return {
		auth_kind: auth.kind,
		auth_user: auth.kind === "basic" ? auth.user : null,
		auth_secret: auth.kind === "bearer" ? encrypt(auth.token) : auth.kind === "basic" ? encrypt(auth.password) : null,
	};
}

export async function listEndpoints(): Promise<Endpoint[]> {
	return (await sql`SELECT * FROM om_endpoints ORDER BY name`).map(toEndpoint);
}

export async function getEndpoint(id: number): Promise<Endpoint | null> {
	const [r] = await sql`SELECT * FROM om_endpoints WHERE id = ${id}`;
	return r ? toEndpoint(r) : null;
}

export async function endpointNamed(name: string): Promise<Endpoint | null> {
	const [r] = await sql`SELECT * FROM om_endpoints WHERE name = ${name}`;
	return r ? toEndpoint(r) : null;
}

export async function createEndpoint(e: Omit<Endpoint, "id">): Promise<number> {
	const a = authColumns(e.auth);
	const [r] = await sql`INSERT INTO om_endpoints (name, url, host_id, interval_seconds, auth_kind, auth_user, auth_secret, insecure, enabled)
		VALUES (${e.name}, ${e.url}, ${e.hostId}, ${e.intervalSeconds}, ${a.auth_kind}, ${a.auth_user}, ${a.auth_secret}, ${e.insecure ? 1 : 0}, ${e.enabled ? 1 : 0})
		RETURNING id`;
	return Number(r.id);
}

export async function updateEndpoint(id: number, e: Omit<Endpoint, "id">): Promise<void> {
	const a = authColumns(e.auth);
	await sql`UPDATE om_endpoints SET name = ${e.name}, url = ${e.url}, host_id = ${e.hostId}, interval_seconds = ${e.intervalSeconds},
		auth_kind = ${a.auth_kind}, auth_user = ${a.auth_user}, auth_secret = ${a.auth_secret}, insecure = ${e.insecure ? 1 : 0}, enabled = ${e.enabled ? 1 : 0}
		WHERE id = ${id}`;
}

export async function deleteEndpoint(id: number): Promise<void> {
	await withWriteLock(() => sql`DELETE FROM om_endpoints WHERE id = ${id}`);
	await pruneFormulas();
}

/**
 * Removes calculated lines and rules that read from an endpoint that is gone, as series lines and rules go with
 * their series. Endpoints also go with their host, so the service runs this when it reloads.
 */
export async function pruneFormulas(): Promise<number> {
	const endpoints = new Set((await sql`SELECT id FROM om_endpoints`).map((r: any) => Number(r.id)));
	const gone = (raw: unknown) => {
		const f = typeof raw === "string" ? parseFormula(raw) : null;
		return !f || formulaEndpoints(f).some((e) => !endpoints.has(e));
	};
	const rules = (await sql`SELECT id, formula FROM om_alert_rules WHERE series_id IS NULL`).filter((r: any) => gone(r.formula)).map((r: any) => Number(r.id));
	const calcs = (await sql`SELECT id, formula FROM om_panel_calcs`).filter((r: any) => gone(r.formula)).map((r: any) => Number(r.id));
	if (rules.length === 0 && calcs.length === 0) return 0;
	await withWriteLock(async () => {
		if (rules.length > 0) await sql`DELETE FROM om_alert_rules WHERE id IN ${sql(rules)}`;
		if (calcs.length > 0) await sql`DELETE FROM om_panel_calcs WHERE id IN ${sql(calcs)}`;
	});
	return rules.length + calcs.length;
}

function toSeries(r: any): StoredSeries {
	let labels: Record<string, string> = {};
	try {
		labels = JSON.parse(r.labels) as Record<string, string>;
	} catch {}
	return {
		id: Number(r.id),
		endpointId: Number(r.endpoint_id),
		key: r.series_key,
		name: r.name,
		labels,
		kind: r.kind === "counter" ? "counter" : "gauge",
		help: r.help,
	};
}

export async function listSeries(endpointId?: number): Promise<StoredSeries[]> {
	const rows =
		endpointId === undefined
			? await sql`SELECT * FROM om_series ORDER BY endpoint_id, series_key`
			: await sql`SELECT * FROM om_series WHERE endpoint_id = ${endpointId} ORDER BY series_key`;
	return rows.map(toSeries);
}

export async function countSeries(): Promise<number> {
	const [r] = await sql`SELECT COUNT(*) AS n FROM om_series`;
	return Number(r.n);
}

/**
 * Keeps exactly the series given for an endpoint. Series no longer chosen are deleted with their history, and with
 * the panel lines and alert rules that used them.
 */
export async function setSeries(endpointId: number, chosen: Omit<StoredSeries, "id" | "endpointId">[]): Promise<{ added: number; removed: number }> {
	const keep = new Set(chosen.map((s) => s.key));
	// Read under the lock, so two saves at once cannot both add the same series.
	return withWriteLock(() =>
		sql.begin(async (tx) => {
			const current: { id: number | string; series_key: string }[] = await tx`SELECT id, series_key FROM om_series WHERE endpoint_id = ${endpointId}`;
			const have = new Set(current.map((s) => s.series_key));
			const gone = current.filter((s) => !keep.has(s.series_key)).map((s) => Number(s.id));
			const fresh = chosen.filter((s) => !have.has(s.key));
			for (const id of gone) await tx`DELETE FROM om_series WHERE id = ${id}`;
			for (const s of fresh)
				await tx`INSERT INTO om_series (endpoint_id, series_key, name, labels, kind, help)
					VALUES (${endpointId}, ${s.key}, ${s.name}, ${JSON.stringify(s.labels)}, ${s.kind}, ${s.help.slice(0, 500)})`;
			return { added: fresh.length, removed: gone.length };
		}),
	);
}

/** The metrics each endpoint keeps whole, by endpoint id. A metric goes by its family name, as the picker lists it. */
export async function listKeptMetrics(): Promise<Map<number, string[]>> {
	const out = new Map<number, string[]>();
	for (const r of await sql`SELECT endpoint_id, name FROM om_kept_metrics ORDER BY endpoint_id, name`) {
		const id = Number(r.endpoint_id);
		out.set(id, [...(out.get(id) ?? []), r.name]);
	}
	return out;
}

export async function keptMetrics(endpointId: number): Promise<string[]> {
	return (await sql`SELECT name FROM om_kept_metrics WHERE endpoint_id = ${endpointId} ORDER BY name`).map((r: any) => String(r.name));
}

/** Keeps exactly these metrics of an endpoint whole, or adds them to those it keeps. */
export async function setKeptMetrics(endpointId: number, names: string[], add = false): Promise<void> {
	const wanted = [...new Set(names)];
	await withWriteLock(() =>
		sql.begin(async (tx) => {
			if (!add) await tx`DELETE FROM om_kept_metrics WHERE endpoint_id = ${endpointId}`;
			for (const name of wanted) await tx`INSERT INTO om_kept_metrics (endpoint_id, name) VALUES (${endpointId}, ${name}) ON CONFLICT DO NOTHING`;
		}),
	);
}

/**
 * Adds series to those an endpoint keeps, as far as the limits leave room, and leaves the ones it keeps already.
 * Gives how many were added and how many did not fit.
 */
export async function addSeries(endpointId: number, list: Omit<StoredSeries, "id" | "endpointId">[]): Promise<{ added: number; left: number }> {
	if (list.length === 0) return { added: 0, left: 0 };
	return withWriteLock(() =>
		sql.begin(async (tx) => {
			const current: { series_key: string }[] = await tx`SELECT series_key FROM om_series WHERE endpoint_id = ${endpointId}`;
			const [total] = await tx`SELECT COUNT(*) AS n FROM om_series`;
			const have = new Set(current.map((s) => s.series_key));
			const fresh = [...new Map(list.filter((s) => !have.has(s.key)).map((s) => [s.key, s])).values()];
			const room = Math.max(0, Math.min(MAX_SERIES_PER_ENDPOINT - current.length, MAX_SERIES - Number(total.n)));
			for (const s of fresh.slice(0, room))
				await tx`INSERT INTO om_series (endpoint_id, series_key, name, labels, kind, help)
					VALUES (${endpointId}, ${s.key}, ${s.name}, ${JSON.stringify(s.labels)}, ${s.kind}, ${s.help.slice(0, 500)})`;
			return { added: Math.min(room, fresh.length), left: Math.max(0, fresh.length - room) };
		}),
	);
}

export async function listBoards(): Promise<Board[]> {
	return (await sql`SELECT id, name, position FROM om_boards ORDER BY position, id`).map((r: any) => ({
		id: Number(r.id),
		name: r.name,
		position: Number(r.position),
	}));
}

export async function getBoard(id: number): Promise<Board | null> {
	return (await listBoards()).find((b) => b.id === id) ?? null;
}

export async function boardNamed(name: string): Promise<Board | null> {
	return (await listBoards()).find((b) => b.name === name) ?? null;
}

export async function createBoard(name: string): Promise<number> {
	const [last] = await sql`SELECT COALESCE(MAX(position), -1) AS p FROM om_boards`;
	const [r] = await sql`INSERT INTO om_boards (name, position) VALUES (${name}, ${Number(last.p) + 1}) RETURNING id`;
	return Number(r.id);
}

export async function renameBoard(id: number, name: string): Promise<void> {
	await sql`UPDATE om_boards SET name = ${name} WHERE id = ${id}`;
}

export async function deleteBoard(id: number): Promise<void> {
	await sql`DELETE FROM om_boards WHERE id = ${id}`;
}

/** The stacks whose changes a board marks on its charts. */
export async function boardStacks(boardId: number): Promise<number[]> {
	return (await sql`SELECT stack_id FROM om_board_stacks WHERE board_id = ${boardId} ORDER BY stack_id`).map((r: any) => Number(r.stack_id));
}

export async function setBoardStacks(boardId: number, stackIds: number[]): Promise<void> {
	await withWriteLock(() =>
		sql.begin(async (tx) => {
			await tx`DELETE FROM om_board_stacks WHERE board_id = ${boardId}`;
			for (const stackId of new Set(stackIds)) await tx`INSERT INTO om_board_stacks (board_id, stack_id) VALUES (${boardId}, ${stackId})`;
		}),
	);
}

/** Stack changes a board marks: deploys, image updates, starts, stops, restarts and take downs. Pulls and runs change nothing that runs. */
export const MARKED_ACTIONS = ["deploy", "upgrade", "start", "stop", "restart", "down"] as const;
export const MAX_MARKS = 300;

export interface BoardMark {
	id: number;
	/** When the change started, in seconds. */
	at: number;
	stackId: number;
	stack: string;
	hostId: number;
	host: string;
	action: (typeof MARKED_ACTIONS)[number];
	status: "running" | "ok" | "failed" | "interrupted";
	version: number | null;
	/** The message saved with the deployed version. */
	message: string | null;
	/** Who started it, or null for a schedule or an automatic update. */
	username: string | null;
}

/** The changes of a board's stacks that started between from and to, newest first, up to MAX_MARKS. */
export async function listBoardMarks(boardId: number, from: number, to: number): Promise<BoardMark[]> {
	const rows = await sql`
		SELECT d.id, d.stack_id, d.action, d.status, d.version, d.started_at, s.name AS stack, s.host_id, h.name AS host, u.username, v.message
		FROM om_board_stacks bs
		JOIN stack_deploys d ON d.stack_id = bs.stack_id
		JOIN stacks s ON s.id = d.stack_id
		JOIN hosts h ON h.id = s.host_id
		LEFT JOIN users u ON u.id = d.user_id
		LEFT JOIN stack_versions v ON v.stack_id = d.stack_id AND v.number = d.version
		WHERE bs.board_id = ${boardId}
			AND d.action IN ${sql([...MARKED_ACTIONS])}
			AND d.started_at >= ${timestamp(new Date(from * 1000))} AND d.started_at <= ${timestamp(new Date(to * 1000))}
		ORDER BY d.started_at DESC, d.id DESC
		LIMIT ${MAX_MARKS}`;
	return rows.map((r: any) => ({
		id: Number(r.id),
		at: Math.floor(Date.parse(iso(r.started_at)) / 1000),
		stackId: Number(r.stack_id),
		stack: r.stack,
		hostId: Number(r.host_id),
		host: r.host,
		action: r.action,
		status: r.status,
		version: r.version === null ? null : Number(r.version),
		message: r.message ?? null,
		username: r.username ?? null,
	}));
}

export async function listPanels(boardId: number): Promise<Panel[]> {
	const panels = await sql`SELECT * FROM om_panels WHERE board_id = ${boardId} ORDER BY position, id`;
	const lines = await sql`
		SELECT ps.panel_id, ps.series_id, ps.label FROM om_panel_series ps
		JOIN om_panels p ON p.id = ps.panel_id WHERE p.board_id = ${boardId} ORDER BY ps.position, ps.series_id`;
	const calcs = await sql`
		SELECT c.panel_id, c.label, c.formula FROM om_panel_calcs c
		JOIN om_panels p ON p.id = c.panel_id WHERE p.board_id = ${boardId} ORDER BY c.position, c.id`;
	return panels.map((r: any) => ({
		id: Number(r.id),
		boardId: Number(r.board_id),
		title: r.title,
		unit: isPanelUnit(r.unit) ? r.unit : "number",
		width: isPanelWidth(r.width) ? r.width : "half",
		style: isPanelStyle(r.style) ? r.style : "lines",
		barSeconds: (BAR_SECONDS as readonly number[]).includes(Number(r.bar_seconds)) ? Number(r.bar_seconds) : 0,
		stat: isPanelStat(r.stat) ? r.stat : "last",
		position: Number(r.position),
		series: lines.filter((l: any) => Number(l.panel_id) === Number(r.id)).map((l: any) => ({ seriesId: Number(l.series_id), label: l.label })),
		calcs: calcs
			.filter((c: any) => Number(c.panel_id) === Number(r.id))
			.map((c: any) => ({ label: c.label as string, formula: parseFormula(c.formula) }))
			.filter((c: { label: string; formula: Formula | null }): c is { label: string; formula: Formula } => c.formula !== null),
	}));
}

export async function getPanel(boardId: number, id: number): Promise<Panel | null> {
	return (await listPanels(boardId)).find((p) => p.id === id) ?? null;
}

export async function savePanel(
	boardId: number,
	id: number | null,
	p: Pick<Panel, "title" | "unit" | "width" | "series"> & Partial<Pick<Panel, "style" | "barSeconds" | "stat" | "calcs">>,
): Promise<number> {
	const style = p.style ?? "lines";
	const bar = p.barSeconds ?? 0;
	const stat = p.stat ?? "last";
	return withWriteLock(() =>
		sql.begin(async (tx) => {
			let panelId = id;
			if (panelId === null) {
				const [last] = await tx`SELECT COALESCE(MAX(position), -1) AS p FROM om_panels WHERE board_id = ${boardId}`;
				const [r] = await tx`INSERT INTO om_panels (board_id, title, unit, width, style, bar_seconds, stat, position)
					VALUES (${boardId}, ${p.title}, ${p.unit}, ${p.width}, ${style}, ${bar}, ${stat}, ${Number(last.p) + 1}) RETURNING id`;
				panelId = Number(r.id);
			} else
				await tx`UPDATE om_panels SET title = ${p.title}, unit = ${p.unit}, width = ${p.width}, style = ${style}, bar_seconds = ${bar}, stat = ${stat}
					WHERE id = ${panelId} AND board_id = ${boardId}`;
			await tx`DELETE FROM om_panel_series WHERE panel_id = ${panelId}`;
			for (const [position, line] of p.series.entries())
				await tx`INSERT INTO om_panel_series (panel_id, series_id, position, label) VALUES (${panelId}, ${line.seriesId}, ${position}, ${line.label})`;
			await tx`DELETE FROM om_panel_calcs WHERE panel_id = ${panelId}`;
			for (const [position, calc] of (p.calcs ?? []).entries())
				await tx`INSERT INTO om_panel_calcs (panel_id, position, label, formula) VALUES (${panelId}, ${position}, ${calc.label}, ${formulaJson(calc.formula)})`;
			return panelId;
		}),
	);
}

export async function deletePanel(boardId: number, id: number): Promise<void> {
	await sql`DELETE FROM om_panels WHERE id = ${id} AND board_id = ${boardId}`;
}

/** Swaps a panel with the one before or after it. */
export async function movePanel(boardId: number, id: number, by: -1 | 1): Promise<void> {
	const panels = await listPanels(boardId);
	const index = panels.findIndex((p) => p.id === id);
	const other = panels[index + by];
	if (index < 0 || !other) return;
	await withWriteLock(() =>
		sql.begin(async (tx) => {
			for (const [position, panel] of panels.entries()) {
				const at = panel.id === id ? index + by : panel.id === other.id ? index : position;
				await tx`UPDATE om_panels SET position = ${at} WHERE id = ${panel.id}`;
			}
		}),
	);
}

function toRule(r: any): AlertRule {
	return {
		id: Number(r.id),
		name: r.name,
		seriesId: r.series_id === null || r.series_id === undefined ? null : Number(r.series_id),
		formula: r.formula ? parseFormula(r.formula) : null,
		op: r.op === "below" ? "below" : "above",
		threshold: Number(r.threshold),
		minutes: Number(r.minutes),
		severity: r.severity === "critical" || r.severity === "info" ? r.severity : "warning",
		enabled: Number(r.enabled) === 1,
	};
}

export async function listAlertRules(): Promise<AlertRule[]> {
	return (await sql`SELECT * FROM om_alert_rules ORDER BY name, id`).map(toRule);
}

export async function getAlertRule(id: number): Promise<AlertRule | null> {
	const [r] = await sql`SELECT * FROM om_alert_rules WHERE id = ${id}`;
	return r ? toRule(r) : null;
}

export async function saveAlertRule(id: number | null, r: Omit<AlertRule, "id">): Promise<number> {
	const formula = r.seriesId === null && r.formula ? formulaJson(r.formula) : null;
	if (id === null) {
		const [row] = await sql`INSERT INTO om_alert_rules (name, series_id, formula, op, threshold, minutes, severity, enabled)
			VALUES (${r.name}, ${r.seriesId}, ${formula}, ${r.op}, ${r.threshold}, ${r.minutes}, ${r.severity}, ${r.enabled ? 1 : 0}) RETURNING id`;
		return Number(row.id);
	}
	await sql`UPDATE om_alert_rules SET name = ${r.name}, series_id = ${r.seriesId}, formula = ${formula}, op = ${r.op}, threshold = ${r.threshold}, minutes = ${r.minutes},
		severity = ${r.severity}, enabled = ${r.enabled ? 1 : 0} WHERE id = ${id}`;
	return id;
}

export async function deleteAlertRule(id: number): Promise<void> {
	await sql`DELETE FROM om_alert_rules WHERE id = ${id}`;
}

// Values

interface ValueRow {
	series_id: number;
	ts: number;
	value: number;
}

type Level = "1m" | "1h";
type Table = "raw" | Level;
const SIZE: Record<Level, number> = { "1m": 60, "1h": 3600 };
const INSERT_CHUNK = 500;
const SETTLE_SECONDS = 20;
const table = (level: Table) => (level === "raw" ? sql`om_raw` : level === "1m" ? sql`om_1m` : sql`om_1h`);

/**
 * Buffers values and writes them in batches, rolls raw values up into minutes and minutes into hours with their
 * average, lowest and highest, and deletes rows past the same retention as host metrics.
 */
export class OpenMetricsStore {
	private queue: ValueRow[] = [];
	private done: Record<Level, number> | null = null;
	private dirty: Record<Level, number> = { "1m": Infinity, "1h": Infinity };
	private flushing: Promise<void> | null = null;

	constructor(readonly retention: Retention = DEFAULT_RETENTION) {}

	add(seriesId: number, ts: number, value: number): void {
		if (Number.isFinite(value)) this.queue.push({ series_id: seriesId, ts, value });
	}

	flush(): Promise<void> {
		if (this.flushing) return this.flushing.then(() => this.flush());
		if (this.queue.length === 0) return Promise.resolve();
		const rows = this.queue;
		this.queue = [];
		this.flushing = this.write(rows).finally(() => (this.flushing = null));
		return this.flushing;
	}

	private async write(rows: ValueRow[]): Promise<void> {
		const done = await this.watermarks();
		let oldest = Infinity;
		for (const row of rows) if (row.ts < oldest) oldest = row.ts;
		await withWriteLock(() =>
			sql.begin(async (tx) => {
				// A series removed while its values waited here is skipped instead of failing the batch.
				const ids = [...new Set(rows.map((r) => r.series_id))];
				const known = new Set((await tx`SELECT id FROM om_series WHERE id IN ${sql(ids)}`).map((r: any) => Number(r.id)));
				const kept = rows.filter((r) => known.has(r.series_id));
				for (let i = 0; i < kept.length; i += INSERT_CHUNK) await tx`INSERT INTO om_raw ${sql(kept.slice(i, i + INSERT_CHUNK))} ON CONFLICT DO NOTHING`;
			}),
		);
		if (oldest < done["1m"]) this.dirty["1m"] = Math.min(this.dirty["1m"], oldest);
	}

	private async watermarks(): Promise<Record<Level, number>> {
		if (this.done) return this.done;
		const rows: { level: string; done_until: number | string }[] = await sql`SELECT level, done_until FROM om_rollups`;
		const done: Record<Level, number> = { "1m": 0, "1h": 0 };
		for (const row of rows) if (row.level === "1m" || row.level === "1h") done[row.level] = Number(row.done_until);
		this.done = done;
		return done;
	}

	private async rollLevel(level: Level, until: number): Promise<void> {
		const done = await this.watermarks();
		const size = SIZE[level];
		const to = Math.floor(until / size) * size;
		const from = Math.floor(Math.min(done[level], this.dirty[level]) / size) * size;
		if (from >= to) return;
		this.dirty[level] = Infinity;
		await withWriteLock(() =>
			sql.begin(async (tx) => {
				await tx`DELETE FROM ${table(level)} WHERE ts >= ${from} AND ts < ${to}`;
				if (level === "1m")
					await tx`INSERT INTO om_1m (series_id, ts, avg, min, max, samples)
						SELECT series_id, ts - (ts % 60), AVG(value), MIN(value), MAX(value), COUNT(*)
						FROM om_raw WHERE ts >= ${from} AND ts < ${to} GROUP BY series_id, 2`;
				else
					await tx`INSERT INTO om_1h (series_id, ts, avg, min, max, samples)
						SELECT series_id, ts - (ts % 3600), SUM(avg * samples) / SUM(samples), MIN(min), MAX(max), SUM(samples)
						FROM om_1m WHERE ts >= ${from} AND ts < ${to} GROUP BY series_id, 2`;
				await tx`INSERT INTO om_rollups (level, done_until) VALUES (${level}, ${to})
					ON CONFLICT (level) DO UPDATE SET done_until = excluded.done_until`;
			}),
		);
		done[level] = Math.max(done[level], to);
		if (level === "1m") this.dirty["1h"] = Math.min(this.dirty["1h"], from);
	}

	async rollup(now = Math.floor(Date.now() / 1000)): Promise<void> {
		await this.flush();
		await this.rollLevel("1m", now - SETTLE_SECONDS);
		await this.rollLevel("1h", (await this.watermarks())["1m"]);
	}

	async prune(now = Math.floor(Date.now() / 1000)): Promise<void> {
		const r = this.retention;
		await withWriteLock(async () => {
			await sql`DELETE FROM om_raw WHERE ts < ${now - r.rawHours * 3600}`;
			await sql`DELETE FROM om_1m WHERE ts < ${now - r.minuteDays * 86_400}`;
			await sql`DELETE FROM om_1h WHERE ts < ${now - r.hourDays * 86_400}`;
		});
	}
}

/** The values of a panel's series, one bucket per step, with null where nothing was read. */
export interface PanelData {
	range: Range | null;
	step: number;
	from: number;
	to: number;
	t: number[];
	series: { id: number; avg: (number | null)[]; min: (number | null)[]; max: (number | null)[] }[];
}

const STEPS = [10, 15, 20, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400];
export const PANEL_POINTS = 720;
export const MIN_PANEL_WINDOW = 60;

/** The smallest step at least `want` that whole rows of the table fit into. */
function stepFor(level: Table, want: number): number {
	const least = level === "raw" ? 1 : SIZE[level];
	return STEPS.find((s) => s >= want && s % least === 0) ?? STEPS[STEPS.length - 1]!;
}

async function readBuckets(ids: number[], level: Table, range: Range | null, step: number, from: number, to: number): Promise<PanelData> {
	const t: number[] = [];
	for (let b = from; b < to; b += step) t.push(b);
	const out: PanelData = {
		range,
		step,
		from,
		to,
		t,
		series: ids.map((id) => ({ id, avg: t.map(() => null), min: t.map(() => null), max: t.map(() => null) })),
	};
	if (ids.length === 0) return out;
	const rows: any[] =
		level === "raw"
			? await sql`SELECT series_id, ts - (ts % ${step}) AS b, AVG(value) AS avg, MIN(value) AS min, MAX(value) AS max
				FROM om_raw WHERE series_id IN ${sql(ids)} AND ts >= ${from} AND ts < ${to} GROUP BY 1, 2`
			: await sql`SELECT series_id, ts - (ts % ${step}) AS b, SUM(avg * samples) / SUM(samples) AS avg, MIN(min) AS min, MAX(max) AS max
				FROM ${table(level)} WHERE series_id IN ${sql(ids)} AND ts >= ${from} AND ts < ${to} GROUP BY 1, 2`;
	const index = new Map(out.series.map((s) => [s.id, s]));
	for (const r of rows) {
		const s = index.get(Number(r.series_id));
		const i = (Number(r.b) - from) / step;
		if (!s || i < 0 || i >= t.length) continue;
		s.avg[i] = Number(r.avg);
		s.min[i] = Number(r.min);
		s.max[i] = Number(r.max);
	}
	return out;
}

/**
 * A named range. Buckets are never finer than how often the series are read, so a series read every minute draws
 * a line instead of dots between gaps.
 */
export async function readRange(ids: number[], range: Range, interval: number, now = Math.floor(Date.now() / 1000)): Promise<PanelData> {
	const { seconds, level } = RANGES[range];
	const step = stepFor(level, Math.max(RANGES[range].step, interval));
	const to = Math.floor(now / step) * step + step;
	const from = to - Math.ceil(seconds / step) * step;
	return readBuckets(ids, level, range, step, from, to);
}

/** A zoomed window, from the finest table that still holds its start. */
export async function readPanelWindow(
	ids: number[],
	fromTime: number,
	toTime: number,
	interval: number,
	retention: Retention = DEFAULT_RETENTION,
	now = Math.floor(Date.now() / 1000),
): Promise<PanelData> {
	const level: Table = fromTime >= now - retention.rawHours * 3600 ? "raw" : fromTime >= now - retention.minuteDays * 86_400 ? "1m" : "1h";
	const span = Math.max(MIN_PANEL_WINDOW, toTime - fromTime);
	const least = level === "raw" ? interval : SIZE[level];
	const step = stepFor(level, Math.max(least, Math.ceil(span / PANEL_POINTS)));
	const from = Math.floor(fromTime / step) * step;
	const to = Math.max(Math.ceil(toTime / step) * step, from + step);
	return readBuckets(ids, level, null, step, from, to);
}
