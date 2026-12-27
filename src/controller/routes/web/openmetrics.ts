import type { Web } from "@rabbit-company/web";
import {
	evaluateArrays,
	formulaEndpoints,
	formulaIsCounter,
	formulaSeries,
	formulaText,
	matching,
	parseFormula,
	parseSelector,
	PERCENTILES,
	selectorText,
	type Formula,
	type Selector,
} from "../../../shared/formula.ts";
import { MAX_KEY, scrapeProblem, type Discovery, type ScrapeTarget } from "../../../shared/scrape.ts";
import { checkCsrf, clientIp, field, formData, NO_STORE, page, redirect, type Auth } from "../../auth.ts";
import { boardNeeds, boardToFile, fileToBoard, MAX_FILE_BYTES, type BoardPlace, type FileNeeds } from "../../board-file.ts";
import { fileToRules, rulesNeeds, rulesToFile } from "../../rules-file.ts";
import { ruleSettings, firingAlerts } from "../../db/alerts.ts";
import { audit } from "../../db/audit.ts";
import { config } from "../../config.ts";
import { listHosts } from "../../db/hosts.ts";
import { listAllStacks } from "../../db/stacks.ts";
import { chartView, isRange } from "../../db/metrics.ts";
import {
	addSeries,
	BAR_SECONDS,
	boardNamed,
	boardStacks,
	countSeries,
	createBoard,
	createEndpoint,
	deleteAlertRule,
	deleteBoard,
	deleteEndpoint,
	deletePanel,
	endpointNamed,
	getAlertRule,
	getBoard,
	getEndpoint,
	getPanel,
	INTERVALS,
	keptMetrics,
	isPanelStat,
	isPanelStyle,
	isPanelUnit,
	isPanelWidth,
	listAlertRules,
	listBoards,
	listBoardMarks,
	listEndpoints,
	listPanels,
	listSeries,
	MAX_SERIES,
	MAX_SERIES_PER_ENDPOINT,
	MIN_PANEL_WINDOW,
	movePanel,
	readPanelWindow,
	readRange,
	renameBoard,
	saveAlertRule,
	savePanel,
	setBoardStacks,
	setKeptMetrics,
	setSeries,
	updateEndpoint,
	type AlertRule,
	type Board,
	type Endpoint,
	type Panel,
	type StoredSeries,
} from "../../db/openmetrics.ts";
import type { Hub } from "../../hub.ts";
import { ApiError, badRequest, notFound } from "../../lib/errors.ts";
import { explainScrape, type OpenMetrics } from "../../openmetrics.ts";
import { seesAllHosts, seesHost } from "../../permissions.ts";
import type { SafeHtml } from "../../ssr/html.ts";
import { shell, type Crumb } from "../../ssr/layout.ts";
import {
	alertRuleFormPage,
	alertRulesPage,
	boardFormPage,
	boardPage,
	endpointFormPage,
	endpointPage,
	endpointsPage,
	noBoardsPage,
	panelFormPage,
	type EndpointForm,
	type FormulaChoice,
	type PanelForm,
	type RuleForm,
} from "../../ssr/pages/openmetrics.ts";
import type { AppState } from "../../types.ts";
import { flash, intParam, popFlash, requireAuth, treeHosts } from "./common.ts";

const METRICS: Crumb = { label: "Metrics", href: "/metrics" };
const NO_NEW_LINE = { newOf: "", newBy: "", newQ: "", newLabel: "" };
const NAME = /^[^<>"\n]{1,64}$/;
const MAX_LINES = 12;

/** An endpoint read by a host's agent is seen by accounts that see the host. One read by the controller by those that see all. */
function seesEndpoint(e: Endpoint): boolean {
	return e.hostId === null ? seesAllHosts() : seesHost(e.hostId);
}

/**
 * Line labels: what was typed, or else what tells the lines apart. Lines of one metric are named by the values of
 * the labels that differ between them, such as 200 and 500 for status codes.
 */
export function lineLabels(lines: { series: StoredSeries; label: string }[]): string[] {
	const sameName = lines.length > 1 && new Set(lines.map((l) => l.series.name)).size === 1;
	const keys = sameName ? [...new Set(lines.flatMap((l) => Object.keys(l.series.labels)))].sort() : [];
	const differ = keys.filter((k) => new Set(lines.map((l) => l.series.labels[k] ?? "")).size > 1);
	return lines.map((l) => {
		if (l.label) return l.label;
		const parts = differ.map((k) => l.series.labels[k] ?? "").filter((v) => v !== "");
		return parts.length > 0 ? parts.join(" | ") : l.series.key;
	});
}

const isBucket = (s: StoredSeries) => s.name.endsWith("_bucket") && "le" in s.labels;
const exact = (s: StoredSeries): Selector => ({ endpoint: s.endpointId, name: s.name, labels: s.labels });

/** What calculated lines and rules pick from on each endpoint: series, all series of a metric, and histograms. */
export function formulaChoices(list: { endpoint: Endpoint; series: StoredSeries[] }[]): FormulaChoice[] {
	return list
		.filter((c) => c.series.length > 0)
		.map(({ endpoint, series }) => {
			const plain = series.filter((s) => !isBucket(s));
			const names = new Map<string, number>();
			for (const s of plain) names.set(s.name, (names.get(s.name) ?? 0) + 1);
			const groups = [...names]
				.filter(([, count]) => count > 1)
				.map(([name, count]) => ({ selector: { endpoint: endpoint.id, name, labels: {} }, text: `All of ${name}, ${count} series added up` }));
			const sets = new Map<string, Selector>();
			for (const s of series.filter(isBucket)) {
				const labels = Object.fromEntries(Object.entries(s.labels).filter(([k]) => k !== "le"));
				const selector = { endpoint: endpoint.id, name: s.name, labels };
				sets.set(selectorText(selector, true), selector);
			}
			const perName = new Map<string, number>();
			for (const selector of sets.values()) perName.set(selector.name, (perName.get(selector.name) ?? 0) + 1);
			const histograms = [
				...[...sets].sort(([a], [b]) => a.localeCompare(b)).map(([text, selector]) => ({ selector, text })),
				...[...perName]
					.filter(([, count]) => count > 1)
					.map(([name, count]) => ({
						selector: { endpoint: endpoint.id, name, labels: {} },
						text: `All of ${name.replace(/_bucket$/, "")}, ${count} label sets together`,
					})),
			];
			return { endpoint, series: plain, groups, histograms };
		});
}

function selectorFromJson(raw: string): Selector | null {
	if (!raw || raw.length > 10_000) return null;
	try {
		return parseSelector(JSON.parse(raw));
	} catch {
		return null;
	}
}

/**
 * Checks a formula picked in a form: a series, a sum or a histogram from endpoints this account sees, with what it is
 * divided by, and a percentile exactly when it is a histogram. Gives the formula or what is wrong.
 */
export function checkFormula(of: Selector | null, byRaw: Selector | null | "bad", qRaw: string, all: StoredSeries[], seen: Set<number>): Formula | string {
	if (!of || !seen.has(of.endpoint)) return "Pick what the line is of.";
	const parts = matching(of, all);
	if (parts.length === 0) return "No kept series match what the line is of.";
	const histogram = of.name.endsWith("_bucket") && parts.some((p) => "le" in p.labels);
	const q = qRaw === "" ? null : Number(qRaw);
	if (q !== null && !(PERCENTILES as readonly number[]).includes(q)) return "Pick a percentile from the list.";
	if (histogram && q === null) return "Pick a percentile, as a histogram is drawn as one.";
	if (!histogram && q !== null) return "A percentile is worked out from a histogram. Pick one under Histograms.";
	if (byRaw === "bad" || (byRaw && !seen.has(byRaw.endpoint))) return "Pick what to divide by.";
	if (byRaw && histogram) return "A percentile cannot be divided by another series.";
	if (byRaw && matching(byRaw, all).length === 0) return "No kept series match what to divide by.";
	return { of, by: byRaw, q };
}

/** A checked panel form as the database keeps it. */
function panelValues(v: PanelForm): Parameters<typeof savePanel>[2] {
	return {
		title: v.title,
		unit: v.unit as Panel["unit"],
		width: isPanelWidth(v.width) ? v.width : "half",
		style: isPanelStyle(v.style) ? v.style : "lines",
		barSeconds: Number(v.bar),
		stat: isPanelStat(v.stat) ? v.stat : "last",
		series: v.series,
		calcs: v.calcs,
	};
}

const EMPTY_ENDPOINT: EndpointForm = { name: "", url: "", host: "", interval: "30", authKind: "none", authUser: "", insecure: false, enabled: true };

function endpointForm(e: Endpoint): EndpointForm {
	return {
		name: e.name,
		url: e.url,
		host: e.hostId === null ? "controller" : String(e.hostId),
		interval: String(e.intervalSeconds),
		authKind: e.auth.kind,
		authUser: e.auth.kind === "basic" ? e.auth.user : "",
		insecure: e.insecure,
		enabled: e.enabled,
	};
}

export function openmetricsRoutes(app: Web<AppState>, hub: Hub, om: OpenMetrics): void {
	async function render(auth: Auth, title: string, crumbs: Crumb[], content: SafeHtml, status = 200, watch: string[] = []) {
		const tree = await treeHosts(hub);
		return page(shell({ title, crumbs, section: "metrics", auth, tree, watch, flash: popFlash(auth) }, content), status);
	}

	const joinedHosts = async () => (await listHosts()).filter((h) => h.enrolled && seesHost(h.id));
	const hostNames = async () => {
		const names = new Map((await listHosts()).map((h) => [h.id, h.name]));
		return (id: number) => names.get(id) ?? `host ${id}`;
	};

	/** Every kept series this account may use, by endpoint. */
	const choices = async () => {
		const series = await listSeries();
		return (await listEndpoints()).filter(seesEndpoint).map((endpoint) => ({ endpoint, series: series.filter((s) => s.endpointId === endpoint.id) }));
	};

	const loadBoard = async (id: string | undefined) => {
		const board = await getBoard(intParam(id));
		if (!board) throw notFound("This board does not exist.");
		return board;
	};

	const loadEndpoint = async (id: string | undefined) => {
		const e = await getEndpoint(intParam(id));
		if (!e || !seesEndpoint(e)) throw notFound("This endpoint does not exist.");
		return e;
	};

	/** The panels of a board as this account sees them: lines on hosts it does not see are left out, and so are panels left without lines. */
	const visiblePanels = async (boardId: number) => {
		const endpoints = new Map((await listEndpoints()).map((e) => [e.id, e]));
		const all = await listSeries();
		const series = new Map(all.map((s) => [s.id, s]));
		const sees = (id: number) => endpoints.has(id) && seesEndpoint(endpoints.get(id)!);
		let hidden = 0;
		let interval = 0;
		const panels: (Panel & { lines: string[]; ids: number[]; counters: boolean[]; formulas: Formula[] })[] = [];
		for (const p of await listPanels(boardId)) {
			const lines = p.series.map((l) => ({ series: series.get(l.seriesId)!, label: l.label })).filter((l) => l.series && sees(l.series.endpointId));
			const calcs = p.calcs.filter((c) => formulaEndpoints(c.formula).every(sees));
			const total = p.series.length + p.calcs.length;
			if (lines.length + calcs.length < total && lines.length + calcs.length === 0) {
				hidden++;
				continue;
			}
			for (const l of lines) interval = Math.max(interval, endpoints.get(l.series.endpointId)!.intervalSeconds);
			for (const c of calcs) for (const e of formulaEndpoints(c.formula)) interval = Math.max(interval, endpoints.get(e)!.intervalSeconds);
			panels.push({
				...p,
				lines: [...lineLabels(lines), ...calcs.map((c) => c.label || formulaText(c.formula, all))],
				ids: lines.map((l) => l.series.id),
				counters: [...lines.map((l) => l.series.kind === "counter"), ...calcs.map((c) => formulaIsCounter(c.formula, all))],
				formulas: calcs.map((c) => c.formula),
			});
		}
		return { panels, hidden, interval: interval || 10, all };
	};

	app.get("/metrics", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const boards = await listBoards();
		if (boards.length > 0) return redirect(`/metrics/boards/${boards[0]!.id}${new URL(ctx.req.url).search}`);
		return render(
			auth,
			"Metrics",
			[{ label: "Datacenter", href: "/" }, { label: "Metrics" }],
			noBoardsPage({ admin: auth.user.role === "admin", endpoints: (await listEndpoints()).length }),
		);
	});

	/** Stacks a board can mark the changes of, on hosts this account sees, by host and name. */
	const stackChoices = async () => {
		const name = await hostNames();
		return (await listAllStacks())
			.filter((s) => seesHost(s.hostId))
			.map((s) => ({ id: s.id, name: s.name, host: name(s.hostId) }))
			.sort((a, b) => a.host.localeCompare(b.host) || a.name.localeCompare(b.name));
	};

	/** The ticked stacks of a board form that exist and this account sees. */
	const readStacks = async (form: FormData) => {
		const known = new Set((await stackChoices()).map((s) => s.id));
		return [...new Set(form.getAll("stack").map((v) => Number(v)))].filter((id) => known.has(id));
	};

	const boardForm = async (auth: Auth, board: Board | null, name: string, stacks: number[], error?: string, importError?: string) =>
		render(
			auth,
			board ? `Settings of ${board.name}` : "New board",
			[
				{ label: "Datacenter", href: "/" },
				METRICS,
				...(board ? [{ label: board.name, href: `/metrics/boards/${board.id}` }, { label: "Settings" }] : [{ label: "New board" }]),
			],
			boardFormPage({
				board,
				name,
				stacks,
				choices: await stackChoices(),
				csrf: auth.session.csrf,
				error,
				importError,
				panels: board ? (await listPanels(board.id)).length : 0,
			}),
			error || importError ? 400 : 200,
		);

	app.get("/metrics/boards/new", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return boardForm(auth, null, "", []);
	});

	/** What a board file is read against: the endpoints, series and stacks this account sees. */
	const boardPlace = async (): Promise<BoardPlace> => {
		const list = await choices();
		return { endpoints: list.map((c) => c.endpoint), series: list.flatMap((c) => c.series), stacks: await stackChoices() };
	};

	/**
	 * Keeps on each endpoint what an imported file reads: the series it names, and every metric its sums, ratios and
	 * percentiles read, kept whole so their new series follow. Gives what could not be kept, in words.
	 */
	const keepNeeded = async (needs: FileNeeds, userId: number, ip: string | null): Promise<string[]> => {
		const notes: string[] = [];
		const list = await choices();
		let changed = false;
		for (const [name, need] of needs) {
			const e = list.find((c) => c.endpoint.name === name)?.endpoint;
			if (!e) continue;
			let discovery: Discovery;
			try {
				discovery = await om.discover(e);
			} catch (err) {
				notes.push(`${name} could not be read to keep its series: ${explainScrape(err)}`);
				continue;
			}
			const families = discovery.families.filter((f) => f.series.some((s) => need.names.has(s.name)));
			const served = new Set(discovery.families.flatMap((f) => f.series.map((s) => s.name)));
			const absent = [...need.names].filter((n) => !served.has(n));
			if (absent.length > 0)
				notes.push(`${name} does not serve ${absent.slice(0, 5).join(", ")}${absent.length > 5 ? ` and ${absent.length - 5} more` : ""} yet`);
			const add = discovery.families.flatMap((f) =>
				f.series
					.filter((s) => need.keys.has(s.key) || families.includes(f))
					.map((s) => ({ key: s.key, name: s.name, labels: s.labels, kind: s.kind, help: f.help })),
			);
			if (families.length > 0)
				await setKeptMetrics(
					e.id,
					families.map((f) => f.name),
					true,
				);
			const { added, left } = await addSeries(e.id, add);
			if (left > 0) notes.push(`${left} series of ${name} did not fit, as an endpoint keeps up to ${MAX_SERIES_PER_ENDPOINT}`);
			if (added > 0 || families.length > 0) {
				changed = true;
				await audit({
					userId,
					hostId: e.hostId,
					action: "metrics.series",
					target: e.name,
					detail: `${added} added for an import${families.length > 0 ? `, ${families.length} metrics whole` : ""}`,
					ip,
				});
			}
		}
		if (changed) await om.reload();
		return notes;
	};

	/** Words for the end of an import's message: what was left out, and what about the endpoints should be known. */
	const importNotes = (left: string[], notes: string[]) =>
		(left.length > 0 ? ` Left out ${left.slice(0, 5).join(", ")}${left.length > 5 ? ` and ${left.length - 5} more` : ""}.` : "") +
		notes.map((n) => ` ${n.charAt(0).toUpperCase()}${n.slice(1)}.`).join("");

	app.get("/metrics/boards/:bid/export.json", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const board = await loadBoard(ctx.params.bid);
		const file = boardToFile(board, await listPanels(board.id), await boardStacks(board.id), await boardPlace());
		await audit({ userId: auth.user.id, action: "metrics.board.export", target: board.name, ip: clientIp(ctx) });
		const name =
			board.name
				.replace(/[^A-Za-z0-9._-]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 60) || "board";
		return new Response(`${JSON.stringify(file, null, "\t")}\n`, {
			headers: {
				"Content-Type": "application/json; charset=utf-8",
				"Content-Disposition": `attachment; filename="${name}.json"`,
				"Cache-Control": NO_STORE,
			},
		});
	});

	app.post("/metrics/boards/import", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const upload = form.get("file");
		const fail = (problem: string) => boardForm(auth, null, "", [], undefined, problem);
		if (!(upload instanceof Blob) || upload.size === 0) return fail("Pick a board file to import.");
		if (upload.size > MAX_FILE_BYTES) return fail("A board file is at most 1 MB.");
		let raw: unknown;
		try {
			raw = JSON.parse(await upload.text());
		} catch {
			return fail("The file is not a board file. Board files are JSON, as Export gives them.");
		}
		const checked = fileToBoard(raw, await boardPlace());
		if (typeof checked === "string") return fail(checked);
		const keep = field(form, "keep") === "1";
		const notes = keep ? await keepNeeded(boardNeeds(raw), auth.user.id, clientIp(ctx)) : [];
		const imported = keep ? (fileToBoard(raw, await boardPlace()) as typeof checked) : checked;
		// A board of the same name gets a number, so importing twice keeps both.
		let name = imported.name;
		for (let n = 2; await boardNamed(name); n++) name = `${imported.name.slice(0, 58)} ${n}`;
		const id = await createBoard(name);
		await setBoardStacks(id, imported.stackIds);
		for (const panel of imported.panels) await savePanel(id, null, panel);
		await audit({ userId: auth.user.id, action: "metrics.board.import", target: name, ip: clientIp(ctx) });
		const left = imported.skipped;
		flash(auth, {
			kind: left.length + notes.length > 0 ? "error" : "ok",
			text: `Imported ${name} with ${imported.panels.length} ${imported.panels.length === 1 ? "panel" : "panels"}.${importNotes(left, notes)}`,
		});
		return redirect(`/metrics/boards/${id}`);
	});

	const boardName = async (raw: string, keep: number | null): Promise<string | { problem: string }> => {
		const name = raw.trim();
		if (!NAME.test(name)) return { problem: "Give the board a name of up to 64 characters." };
		const same = await boardNamed(name);
		if (same && same.id !== keep) return { problem: `A board named ${name} already exists.` };
		return name;
	};

	app.post("/metrics/boards", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const name = await boardName(field(form, "name"), null);
		const stacks = await readStacks(form);
		if (typeof name !== "string") return boardForm(auth, null, field(form, "name"), stacks, name.problem);
		const id = await createBoard(name);
		await setBoardStacks(id, stacks);
		await audit({ userId: auth.user.id, action: "metrics.board.create", target: name, ip: clientIp(ctx) });
		return redirect(`/metrics/boards/${id}`);
	});

	app.get("/metrics/boards/:bid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const board = await loadBoard(ctx.params.bid);
		const { panels, hidden } = await visiblePanels(board.id);
		const view = chartView(new URL(ctx.req.url).searchParams, undefined, auth.user.prefs.chartRange);
		return render(
			auth,
			board.name,
			[{ label: "Datacenter", href: "/" }, METRICS, { label: board.name }],
			boardPage({
				boards: await listBoards(),
				board,
				panels,
				hidden,
				range: view.range,
				window: view.window,
				marks: (await boardStacks(board.id)).length > 0,
				admin: auth.user.role === "admin",
				csrf: auth.session.csrf,
			}),
		);
	});

	app.get("/metrics/boards/:bid/data.json", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response)
			return Response.json({ error: "unauthorized", message: "Sign in first." }, { status: 401, headers: { "Cache-Control": NO_STORE } });
		const board = await loadBoard(ctx.params.bid);
		const { panels, interval, all } = await visiblePanels(board.id);
		const ids = [...new Set(panels.flatMap((p) => [...p.ids, ...p.formulas.flatMap((f) => formulaSeries(f, all).map((s) => s.id))]))];
		const params = new URL(ctx.req.url).searchParams;
		let data;
		if (params.has("from") || params.has("to")) {
			const from = Number(params.get("from"));
			const to = Number(params.get("to"));
			const now = Math.floor(Date.now() / 1000);
			if (!Number.isInteger(from) || !Number.isInteger(to) || to - from < MIN_PANEL_WINDOW || from < now - 400 * 86_400 || to > now + 3600)
				throw badRequest("The time window is not valid.");
			data = await readPanelWindow(ids, from, to, interval, config.metrics, now);
		} else {
			const range = params.get("range");
			if (!isRange(range)) throw badRequest("Unknown range.");
			data = await readRange(ids, range, interval);
		}
		const byId = new Map(data.series.map((s) => [s.id, s]));
		const arrays = new Map(data.series.map((s) => [s.id, s.avg]));
		const calculated = (f: Formula) => evaluateArrays(f, all, arrays, data.t.length);
		const marks = (await listBoardMarks(board.id, data.from, data.to)).filter((m) => seesHost(m.hostId));
		return Response.json(
			{
				range: data.range,
				step: data.step,
				from: data.from,
				to: data.to,
				t: data.t,
				panels: panels.map((p) => ({
					id: p.id,
					unit: p.unit,
					style: p.style,
					bar: p.barSeconds,
					stat: p.stat,
					lines: [...p.ids.map((id) => byId.get(id)?.avg ?? []), ...p.formulas.map(calculated)].map((values, i) => ({
						label: p.lines[i]!,
						counter: p.counters[i]!,
						values,
					})),
				})),
				marks: marks.map((m) => ({
					id: m.id,
					at: m.at,
					stack: m.stack,
					host: m.host,
					action: m.action,
					status: m.status,
					version: m.version,
					message: m.message,
					by: m.username,
				})),
			},
			{ headers: { "Cache-Control": NO_STORE } },
		);
	});

	app.get("/metrics/boards/:bid/edit", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const board = await loadBoard(ctx.params.bid);
		return boardForm(auth, board, board.name, await boardStacks(board.id));
	});

	app.post("/metrics/boards/:bid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const board = await loadBoard(ctx.params.bid);
		const name = await boardName(field(form, "name"), board.id);
		const stacks = await readStacks(form);
		if (typeof name !== "string") return boardForm(auth, board, field(form, "name"), stacks, name.problem);
		// Stacks on hosts this account does not see stay marked, as it could not untick them.
		const seen = new Set((await stackChoices()).map((s) => s.id));
		const kept = (await boardStacks(board.id)).filter((id) => !seen.has(id));
		await renameBoard(board.id, name);
		await setBoardStacks(board.id, [...kept, ...stacks]);
		await audit({
			userId: auth.user.id,
			action: "metrics.board.update",
			target: board.name === name ? name : `${board.name} to ${name}`,
			ip: clientIp(ctx),
		});
		return redirect(`/metrics/boards/${board.id}`);
	});

	app.post("/metrics/boards/:bid/delete", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const board = await loadBoard(ctx.params.bid);
		await deleteBoard(board.id);
		await audit({ userId: auth.user.id, action: "metrics.board.delete", target: board.name, ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: `Board ${board.name} deleted.` });
		return redirect("/metrics");
	});

	const panelPage = async (auth: Auth, boardId: string | undefined, panelId: string | undefined, form?: PanelForm, error?: string) => {
		const board = await loadBoard(boardId);
		const panel = panelId === undefined ? null : await getPanel(board.id, intParam(panelId));
		if (panelId !== undefined && !panel) throw notFound("This panel does not exist.");
		const values: PanelForm =
			form ??
			(panel
				? {
						title: panel.title,
						unit: panel.unit,
						width: panel.width,
						style: panel.style,
						bar: String(panel.barSeconds),
						stat: panel.stat,
						series: panel.series,
						calcs: panel.calcs,
						...NO_NEW_LINE,
					}
				: { title: "", unit: "number", width: "half", style: "lines", bar: "0", stat: "last", series: [], calcs: [], ...NO_NEW_LINE });
		const list = await choices();
		return render(
			auth,
			panel ? `Edit ${panel.title}` : "New panel",
			[METRICS, { label: board.name, href: `/metrics/boards/${board.id}` }, { label: panel ? panel.title : "New panel" }],
			panelFormPage({
				board,
				panel,
				form: values,
				choices: list,
				formulas: formulaChoices(list),
				describe: (f) =>
					formulaText(
						f,
						list.flatMap((c) => c.series),
					),
				csrf: auth.session.csrf,
				error,
			}),
			error ? 400 : 200,
		);
	};

	app.get("/metrics/boards/:bid/panels/new", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return panelPage(auth, ctx.params.bid, undefined);
	});

	app.get("/metrics/boards/:bid/panels/:pid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return panelPage(auth, ctx.params.bid, ctx.params.pid);
	});

	/**
	 * Reads and checks a panel form. Lines keep the order of the list. A line filled in below the calculated ones is
	 * added, with Add line to stay on the form, or with saving.
	 */
	const readPanel = async (form: FormData): Promise<{ values: PanelForm; problem: string | null; stay: boolean }> => {
		const list = await choices();
		const all = list.flatMap((c) => c.series);
		const seen = new Set(list.map((c) => c.endpoint.id));
		const known = new Set(all.map((s) => s.id));
		const ids = form
			.getAll("series")
			.map((v) => Number(v))
			.filter((id) => Number.isSafeInteger(id) && known.has(id));
		const values: PanelForm = {
			title: field(form, "title").trim(),
			unit: field(form, "unit"),
			width: isPanelWidth(field(form, "width")) ? field(form, "width") : "half",
			style: isPanelStyle(field(form, "style")) ? field(form, "style") : "lines",
			bar: field(form, "bar") || "0",
			stat: isPanelStat(field(form, "stat")) ? field(form, "stat") : "last",
			series: [...new Set(ids)].map((seriesId) => ({ seriesId, label: field(form, `label:${seriesId}`).trim().slice(0, 60) })),
			calcs: form
				.getAll("calc")
				.map((raw, i) => ({ formula: typeof raw === "string" ? parseFormula(raw) : null, label: field(form, `calc_label:${i}`).trim().slice(0, 60) }))
				.filter((c): c is { formula: Formula; label: string } => c.formula !== null && formulaEndpoints(c.formula).every((e) => seen.has(e))),
			newOf: field(form, "new_of"),
			newBy: field(form, "new_by"),
			newQ: field(form, "new_q"),
			newLabel: field(form, "new_label").trim().slice(0, 60),
		};
		const intent = field(form, "intent");
		const removing = /^remove:(\d+)$/.exec(intent);
		if (removing) {
			values.calcs.splice(Number(removing[1]), 1);
			return { values, problem: null, stay: true };
		}
		if (values.newOf !== "" || intent === "add") {
			const by = values.newBy === "" ? null : (selectorFromJson(values.newBy) ?? "bad");
			const formula = checkFormula(selectorFromJson(values.newOf), by, values.newQ, all, seen);
			if (typeof formula === "string") return { values, problem: formula, stay: true };
			values.calcs.push({ formula, label: values.newLabel });
			Object.assign(values, NO_NEW_LINE);
			if (values.series.length + values.calcs.length > MAX_LINES) return { values, problem: `A panel draws up to ${MAX_LINES} lines.`, stay: true };
			if (intent === "add") return { values, problem: null, stay: true };
		}
		if (!/^[^<>\n]{1,80}$/.test(values.title)) return { values, problem: "Give the panel a title of up to 80 characters.", stay: false };
		if (!isPanelUnit(values.unit)) return { values, problem: "Pick what the values are.", stay: false };
		if (!(BAR_SECONDS as readonly number[]).includes(Number(values.bar))) return { values, problem: "Pick how much time each bar covers.", stay: false };
		if (values.series.length + values.calcs.length === 0)
			return { values, problem: "Tick at least one series to draw, or add a calculated line.", stay: false };
		if (values.series.length + values.calcs.length > MAX_LINES) return { values, problem: `A panel draws up to ${MAX_LINES} lines.`, stay: false };
		return { values, problem: null, stay: false };
	};

	app.post("/metrics/boards/:bid/panels", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const board = await loadBoard(ctx.params.bid);
		const { values, problem, stay } = await readPanel(form);
		if (problem || stay) return panelPage(auth, ctx.params.bid, undefined, values, problem ?? undefined);
		await savePanel(board.id, null, panelValues(values));
		await audit({ userId: auth.user.id, action: "metrics.panel.create", target: `${values.title} on ${board.name}`, ip: clientIp(ctx) });
		return redirect(`/metrics/boards/${board.id}`);
	});

	app.post("/metrics/boards/:bid/panels/:pid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const board = await loadBoard(ctx.params.bid);
		const panel = await getPanel(board.id, intParam(ctx.params.pid));
		if (!panel) throw notFound("This panel does not exist.");
		const { values, problem, stay } = await readPanel(form);
		if (problem || stay) return panelPage(auth, ctx.params.bid, ctx.params.pid, values, problem ?? undefined);
		await savePanel(board.id, panel.id, panelValues(values));
		await audit({ userId: auth.user.id, action: "metrics.panel.update", target: `${values.title} on ${board.name}`, ip: clientIp(ctx) });
		return redirect(`/metrics/boards/${board.id}`);
	});

	app.post("/metrics/boards/:bid/panels/:pid/move", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const board = await loadBoard(ctx.params.bid);
		await movePanel(board.id, intParam(ctx.params.pid), field(form, "by") === "-1" ? -1 : 1);
		return redirect(`/metrics/boards/${board.id}`);
	});

	app.post("/metrics/boards/:bid/panels/:pid/delete", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const board = await loadBoard(ctx.params.bid);
		const panel = await getPanel(board.id, intParam(ctx.params.pid));
		if (!panel) throw notFound("This panel does not exist.");
		await deletePanel(board.id, panel.id);
		await audit({ userId: auth.user.id, action: "metrics.panel.delete", target: `${panel.title} on ${board.name}`, ip: clientIp(ctx) });
		return redirect(`/metrics/boards/${board.id}`);
	});

	// Endpoints

	app.get("/metrics/endpoints", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const series = await listSeries();
		const endpoints = (await listEndpoints()).filter(seesEndpoint).map((endpoint) => ({
			endpoint,
			state: om.state(endpoint.id),
			series: series.filter((s) => s.endpointId === endpoint.id).length,
		}));
		return render(
			auth,
			"Metrics endpoints",
			[METRICS, { label: "Endpoints" }],
			endpointsPage({ endpoints, hostName: await hostNames(), total: series.length }),
			200,
			["openmetrics"],
		);
	});

	const endpointFormView = async (auth: Auth, e: Endpoint | null, form: EndpointForm, error?: string) => {
		const hosts = await joinedHosts();
		return render(
			auth,
			e ? `Edit ${e.name}` : "Add an endpoint",
			[METRICS, { label: "Endpoints", href: "/metrics/endpoints" }, { label: e ? e.name : "New" }],
			endpointFormPage({
				endpoint: e,
				form: { ...form, host: form.host || String(hosts[0]?.id ?? "controller") },
				hosts,
				csrf: auth.session.csrf,
				error,
				series: e ? (await listSeries(e.id)).length : 0,
			}),
			error ? 400 : 200,
		);
	};

	app.get("/metrics/endpoints/new", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return endpointFormView(auth, null, EMPTY_ENDPOINT);
	});

	/** Reads and checks an endpoint form. An empty secret keeps the saved one of the same kind. */
	const readEndpoint = async (form: FormData, keep: Endpoint | null): Promise<{ values: EndpointForm; endpoint?: Omit<Endpoint, "id">; problem?: string }> => {
		const values: EndpointForm = {
			name: field(form, "name").trim(),
			url: field(form, "url").trim(),
			host: field(form, "host"),
			interval: field(form, "interval"),
			authKind: field(form, "auth"),
			authUser: field(form, "auth_user").trim(),
			insecure: field(form, "insecure") === "1",
			enabled: field(form, "enabled") === "1",
		};
		if (!NAME.test(values.name)) return { values, problem: "Give the endpoint a name of up to 64 characters." };
		const same = await endpointNamed(values.name);
		if (same && same.id !== keep?.id) return { values, problem: `An endpoint named ${values.name} already exists.` };
		let hostId: number | null = null;
		if (values.host === "controller") {
			if (!seesAllHosts()) return { values, problem: "Only accounts that see every host can have the controller read an endpoint." };
		} else {
			hostId = Number(values.host);
			if (!(await joinedHosts()).some((h) => h.id === hostId)) return { values, problem: "Pick the host whose agent reads the endpoint." };
		}
		const interval = Number(values.interval);
		if (!(INTERVALS as readonly number[]).includes(interval)) return { values, problem: "Pick how often to read the endpoint." };
		const secret = field(form, "auth_secret");
		// Sent in a header, which cannot carry line breaks or other control characters.
		if (/[\x00-\x1f\x7f]/.test(secret + values.authUser)) return { values, problem: "The sign in fields cannot hold line breaks or other control characters." };
		if (values.authKind === "basic" && values.authUser.includes(":")) return { values, problem: "A user name cannot hold a colon." };
		let auth: ScrapeTarget["auth"];
		if (values.authKind === "bearer") {
			const token = secret || (keep?.auth.kind === "bearer" ? keep.auth.token : "");
			if (!token) return { values, problem: "Enter the token." };
			auth = { kind: "bearer", token };
		} else if (values.authKind === "basic") {
			const password = secret || (keep?.auth.kind === "basic" ? keep.auth.password : "");
			if (!values.authUser || !password) return { values, problem: "Enter the user name and password." };
			auth = { kind: "basic", user: values.authUser, password };
		} else auth = { kind: "none" };
		const endpoint = { name: values.name, url: values.url, hostId, intervalSeconds: interval, auth, insecure: values.insecure, enabled: values.enabled };
		const problem = scrapeProblem({ url: endpoint.url, auth, insecure: endpoint.insecure, timeoutMs: 1000 });
		if (problem) return { values, problem };
		return { values, endpoint };
	};

	app.post("/metrics/endpoints", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const result = await readEndpoint(form, null);
		if (!result.endpoint) return endpointFormView(auth, null, result.values, result.problem);
		const id = await createEndpoint(result.endpoint);
		await audit({
			userId: auth.user.id,
			hostId: result.endpoint.hostId,
			action: "metrics.endpoint.create",
			target: `${result.endpoint.name} (${result.endpoint.url})`,
			ip: clientIp(ctx),
		});
		await om.reload();
		return redirect(`/metrics/endpoints/${id}`);
	});

	app.get("/metrics/endpoints/:eid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const e = await loadEndpoint(ctx.params.eid);
		let discovery: Discovery | null = null;
		let discoveryError: string | null = null;
		// A live refresh only swaps the state panel, so the endpoint is not read again for it.
		if (ctx.req.headers.get("X-Live-Refresh") !== "1") {
			try {
				discovery = await om.discover(e);
			} catch (err) {
				discoveryError = explainScrape(err);
			}
		}
		const stored = await listSeries(e.id);
		const total = await countSeries();
		return render(
			auth,
			e.name,
			[METRICS, { label: "Endpoints", href: "/metrics/endpoints" }, { label: e.name }],
			endpointPage({
				endpoint: e,
				state: om.state(e.id),
				hostName: e.hostId === null ? "The controller" : `The agent on ${(await hostNames())(e.hostId)}`,
				stored,
				whole: await keptMetrics(e.id),
				discovery,
				discoveryError,
				csrf: auth.session.csrf,
				room: Math.min(MAX_SERIES_PER_ENDPOINT, MAX_SERIES - total + stored.length),
			}),
			200,
			["openmetrics"],
		);
	});

	app.post("/metrics/endpoints/:eid/series", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const e = await loadEndpoint(ctx.params.eid);
		const keep = new Set(form.getAll("keep").map(String));
		const whole = [...new Set(form.getAll("whole").map(String))].filter((name) => name !== "" && name.length <= MAX_KEY).slice(0, 1000);
		const stored = await listSeries(e.id);
		const total = await countSeries();
		const have = new Map(stored.map((s) => [s.key, s]));
		// New series, and every series of a metric kept whole, take their name, labels and kind from what the endpoint serves now.
		const served = new Map<string, Omit<StoredSeries, "id" | "endpointId">>();
		if ([...keep].some((key) => !have.has(key)) || whole.length > 0) {
			try {
				const discovery = await om.discover(e);
				const all = new Set(whole);
				for (const f of discovery.families)
					for (const s of f.series) {
						served.set(s.key, { key: s.key, name: s.name, labels: s.labels, kind: s.kind, help: f.help });
						if (all.has(f.name)) keep.add(s.key);
					}
			} catch (err) {
				// Metrics kept whole fill in at the next read. Series ticked one by one need their details now.
				if ([...keep].some((key) => !have.has(key)))
					throw new ApiError(502, "unreachable", `The endpoint could not be read to add new series: ${explainScrape(err)}`);
			}
		}
		const wanted = [...keep];
		if (wanted.length > MAX_SERIES_PER_ENDPOINT)
			throw new ApiError(
				400,
				"too_many",
				`Keep up to ${MAX_SERIES_PER_ENDPOINT} series of one endpoint. With the metrics kept whole, this is ${wanted.length}.`,
			);
		if (total - stored.length + wanted.length > MAX_SERIES) throw new ApiError(400, "too_many", `RabbitHop keeps up to ${MAX_SERIES} series in all.`);
		const chosen = wanted.map((key) => have.get(key) ?? served.get(key)).filter((s): s is NonNullable<typeof s> => s !== undefined);
		const { added, removed } = await setSeries(e.id, chosen);
		await setKeptMetrics(e.id, whole);
		await audit({
			userId: auth.user.id,
			hostId: e.hostId,
			action: "metrics.series",
			target: e.name,
			detail: `${added} added, ${removed} removed, ${chosen.length} kept${whole.length > 0 ? `, ${whole.length} metrics whole` : ""}`,
			ip: clientIp(ctx),
		});
		await om.reload();
		flash(auth, {
			kind: "ok",
			text: `Keeping ${chosen.length} ${chosen.length === 1 ? "series" : "series"} of ${e.name}${added + removed > 0 ? ` (${added} added, ${removed} removed)` : ""}.`,
		});
		return redirect(`/metrics/endpoints/${e.id}`);
	});

	app.get("/metrics/endpoints/:eid/edit", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const e = await loadEndpoint(ctx.params.eid);
		return endpointFormView(auth, e, endpointForm(e));
	});

	app.post("/metrics/endpoints/:eid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const e = await loadEndpoint(ctx.params.eid);
		const result = await readEndpoint(form, e);
		if (!result.endpoint) return endpointFormView(auth, e, result.values, result.problem);
		await updateEndpoint(e.id, result.endpoint);
		await audit({
			userId: auth.user.id,
			hostId: result.endpoint.hostId,
			action: "metrics.endpoint.update",
			target: `${result.endpoint.name} (${result.endpoint.url})`,
			ip: clientIp(ctx),
		});
		await om.reload();
		flash(auth, { kind: "ok", text: `${result.endpoint.name} saved.` });
		return redirect(`/metrics/endpoints/${e.id}`);
	});

	app.post("/metrics/endpoints/:eid/delete", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const e = await loadEndpoint(ctx.params.eid);
		await deleteEndpoint(e.id);
		await audit({ userId: auth.user.id, hostId: e.hostId, action: "metrics.endpoint.delete", target: e.name, ip: clientIp(ctx) });
		await om.reload();
		flash(auth, { kind: "ok", text: `${e.name} removed, with its series and their history.` });
		return redirect("/metrics/endpoints");
	});

	// Alert rules

	app.get("/metrics/alerts", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const endpoints = new Map((await listEndpoints()).map((e) => [e.id, e]));
		const all = await listSeries();
		const series = new Map(all.map((s) => [s.id, s]));
		const firing = new Set((await firingAlerts()).filter((a) => a.rule === "metric_rule").map((a) => a.target));
		const rules = (await listAlertRules())
			.map((rule) => {
				const s = rule.seriesId === null ? null : (series.get(rule.seriesId) ?? null);
				const endpointIds = s ? [s.endpointId] : rule.formula ? formulaEndpoints(rule.formula) : [];
				const seen = endpointIds.length > 0 && endpointIds.every((id) => endpoints.has(id) && seesEndpoint(endpoints.get(id)!));
				return {
					rule,
					series: s,
					watches: s ? s.key : rule.formula ? formulaText(rule.formula, all) : "?",
					endpoint: endpoints.get(endpointIds[0] ?? -1) ?? null,
					latest: om.latestOf(rule),
					firing: firing.has(`om-rule:${rule.id}`),
					seen,
				};
			})
			.filter((r) => r.seen);
		const settings = await ruleSettings();
		return render(
			auth,
			"Metric alert rules",
			[METRICS, { label: "Alert rules" }],
			alertRulesPage({ rules, ruleEnabled: settings.get("metric_rule")?.enabled !== false, csrf: auth.session.csrf }),
			200,
			["alerts"],
		);
	});

	const ruleFormView = async (auth: Auth, rule: AlertRule | null, form: RuleForm, error?: string) =>
		render(
			auth,
			rule ? `Edit ${rule.name}` : "New alert rule",
			[METRICS, { label: "Alert rules", href: "/metrics/alerts" }, { label: rule ? rule.name : "New" }],
			alertRuleFormPage({ rule, form, choices: await choices(), formulas: formulaChoices(await choices()), csrf: auth.session.csrf, error }),
			error ? 400 : 200,
		);

	/** A rule as its form shows it. A formula of one whole series, divided by another, shows that series picked. */
	const ruleForm = (r: AlertRule, all: StoredSeries[]): RuleForm => ({
		name: r.name,
		series:
			r.seriesId !== null
				? String(r.seriesId)
				: r.formula
					? (() => {
							const { of, q } = r.formula;
							const same = (s: StoredSeries) =>
								s.endpointId === of.endpoint &&
								s.name === of.name &&
								Object.keys(s.labels).length === Object.keys(of.labels).length &&
								Object.entries(of.labels).every(([k, v]) => s.labels[k] === v);
							const one = q === null || q === undefined ? all.find(same) : undefined;
							return one ? String(one.id) : JSON.stringify(of);
						})()
					: "",
		by: r.formula?.by ? JSON.stringify(r.formula.by) : "",
		q: r.formula?.q ? String(r.formula.q) : "",
		op: r.op,
		threshold: String(r.threshold),
		minutes: String(r.minutes),
		severity: r.severity,
		enabled: r.enabled,
	});

	/** Whether this account sees what a rule watches: its series, or every endpoint of its formula. */
	const ruleSeen = (list: Awaited<ReturnType<typeof choices>>) => {
		const usable = new Set(list.flatMap((c) => c.series.map((s) => s.id)));
		const seen = new Set(list.map((c) => c.endpoint.id));
		return (rule: AlertRule) =>
			rule.seriesId !== null ? usable.has(rule.seriesId) : rule.formula !== null && formulaEndpoints(rule.formula).every((e) => seen.has(e));
	};

	const loadRule = async (id: string | undefined) => {
		const rule = await getAlertRule(intParam(id));
		if (!rule || !ruleSeen(await choices())(rule)) throw notFound("This rule does not exist.");
		return rule;
	};

	const readRule = async (form: FormData): Promise<{ values: RuleForm; rule?: Omit<AlertRule, "id">; problem?: string }> => {
		const values: RuleForm = {
			name: field(form, "name").trim(),
			series: field(form, "series"),
			by: field(form, "by"),
			q: field(form, "q"),
			op: field(form, "op"),
			threshold: field(form, "threshold").trim(),
			minutes: field(form, "minutes").trim(),
			severity: field(form, "severity"),
			enabled: field(form, "enabled") === "1",
		};
		if (!/^[^<>\n]{1,80}$/.test(values.name)) return { values, problem: "Give the rule a name of up to 80 characters." };
		// A series alone is watched by its id. A sum, a ratio or a percentile is watched as a formula.
		const list = await choices();
		const all = list.flatMap((c) => c.series);
		const plain = /^\d+$/.test(values.series) ? all.find((s) => s.id === Number(values.series)) : undefined;
		if (/^\d+$/.test(values.series) && !plain) return { values, problem: "Pick the series to watch." };
		const seriesId: number | null = plain && values.by === "" && values.q === "" ? plain.id : null;
		let formula: Formula | null = null;
		if (seriesId === null) {
			const of = plain ? exact(plain) : selectorFromJson(values.series);
			const by = values.by === "" ? null : (selectorFromJson(values.by) ?? "bad");
			const checked = checkFormula(of, by, values.q, all, new Set(list.map((c) => c.endpoint.id)));
			if (typeof checked === "string") return { values, problem: values.series === "" ? "Pick the series to watch." : checked };
			formula = checked;
		}
		const threshold = Number(values.threshold.replace(",", "."));
		if (values.threshold === "" || !Number.isFinite(threshold)) return { values, problem: "The value must be a number." };
		const minutes = Number(values.minutes);
		if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) return { values, problem: "Minutes must be a whole number from 0 to 1440." };
		const severity = values.severity === "critical" || values.severity === "info" ? values.severity : "warning";
		return {
			values,
			rule: { name: values.name, seriesId, formula, op: values.op === "below" ? "below" : "above", threshold, minutes, severity, enabled: values.enabled },
		};
	};

	app.get("/metrics/alerts/new", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return ruleFormView(auth, null, { name: "", series: "", by: "", q: "", op: "above", threshold: "", minutes: "5", severity: "warning", enabled: true });
	});

	app.post("/metrics/alerts", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const result = await readRule(form);
		if (!result.rule) return ruleFormView(auth, null, result.values, result.problem);
		await saveAlertRule(null, result.rule);
		await audit({ userId: auth.user.id, action: "metrics.rule.create", target: result.rule.name, ip: clientIp(ctx) });
		return redirect("/metrics/alerts");
	});

	app.get("/metrics/alerts/export.json", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const list = await choices();
		const rules = (await listAlertRules()).filter(ruleSeen(list));
		const file = rulesToFile(rules, { endpoints: list.map((c) => c.endpoint), series: list.flatMap((c) => c.series) });
		await audit({ userId: auth.user.id, action: "metrics.rule.export", target: `${file.rules.length} rules`, ip: clientIp(ctx) });
		return new Response(`${JSON.stringify(file, null, "\t")}\n`, {
			headers: {
				"Content-Type": "application/json; charset=utf-8",
				"Content-Disposition": 'attachment; filename="alert-rules.json"',
				"Cache-Control": NO_STORE,
			},
		});
	});

	app.post("/metrics/alerts/import", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const upload = form.get("file");
		const fail = (text: string) => {
			flash(auth, { kind: "error", text });
			return redirect("/metrics/alerts");
		};
		if (!(upload instanceof Blob) || upload.size === 0) return fail("Pick a rules file to import.");
		if (upload.size > MAX_FILE_BYTES) return fail("A rules file is at most 1 MB.");
		let raw: unknown;
		try {
			raw = JSON.parse(await upload.text());
		} catch {
			return fail("The file is not a rules file. Rules files are JSON, as Export gives them.");
		}
		const place = async () => {
			const list = await choices();
			return { endpoints: list.map((c) => c.endpoint), series: list.flatMap((c) => c.series) };
		};
		const checked = fileToRules(raw, await place());
		if (typeof checked === "string") return fail(checked);
		const keep = field(form, "keep") === "1";
		const notes = keep ? await keepNeeded(rulesNeeds(raw), auth.user.id, clientIp(ctx)) : [];
		const imported = keep ? (fileToRules(raw, await place()) as typeof checked) : checked;
		// A rule whose name is taken is left out, so importing twice does not alert twice.
		const taken = new Set((await listAlertRules()).map((r) => r.name.toLowerCase()));
		const left = [...imported.skipped];
		let added = 0;
		for (const rule of imported.rules) {
			if (taken.has(rule.name.toLowerCase())) {
				left.push(`${rule.name}, as a rule of that name exists`);
				continue;
			}
			taken.add(rule.name.toLowerCase());
			await saveAlertRule(null, rule);
			added++;
		}
		await audit({ userId: auth.user.id, action: "metrics.rule.import", target: `${added} rules`, ip: clientIp(ctx) });
		flash(auth, {
			kind: left.length + notes.length > 0 ? "error" : "ok",
			text: `Imported ${added} ${added === 1 ? "rule" : "rules"}.${importNotes(left, notes)}`,
		});
		return redirect("/metrics/alerts");
	});

	app.get("/metrics/alerts/:aid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const rule = await loadRule(ctx.params.aid);
		return ruleFormView(auth, rule, ruleForm(rule, await listSeries()));
	});

	app.post("/metrics/alerts/:aid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const rule = await loadRule(ctx.params.aid);
		const result = await readRule(form);
		if (!result.rule) return ruleFormView(auth, rule, result.values, result.problem);
		await saveAlertRule(rule.id, result.rule);
		await audit({ userId: auth.user.id, action: "metrics.rule.update", target: result.rule.name, ip: clientIp(ctx) });
		return redirect("/metrics/alerts");
	});

	app.post("/metrics/alerts/:aid/delete", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const rule = await loadRule(ctx.params.aid);
		await deleteAlertRule(rule.id);
		await audit({ userId: auth.user.id, action: "metrics.rule.delete", target: rule.name, ip: clientIp(ctx) });
		return redirect("/metrics/alerts");
	});
}
