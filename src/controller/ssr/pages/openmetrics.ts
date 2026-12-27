import { formulaJson, PERCENTILES, percentileLabel, type Formula, type Selector } from "../../../shared/formula.ts";
import type { Discovery } from "../../../shared/scrape.ts";
import {
	BAR_SECONDS,
	INTERVALS,
	MAX_SERIES,
	MAX_SERIES_PER_ENDPOINT,
	PANEL_UNITS,
	type AlertRule,
	type Board,
	type Endpoint,
	type Panel,
	type StoredSeries,
} from "../../db/openmetrics.ts";
import type { Range } from "../../db/metrics.ts";
import type { EndpointState, LatestValue } from "../../openmetrics.ts";
import { ago } from "../format.ts";
import { html, type SafeHtml } from "../html.ts";
import { rangeRow } from "./metrics.ts";

const BAR_LABELS: Record<(typeof BAR_SECONDS)[number], string> = {
	0: "Automatic, by the range",
	60: "1 minute",
	300: "5 minutes",
	900: "15 minutes",
	3600: "1 hour",
	86_400: "1 day",
};

function csrfField(csrf: string): SafeHtml {
	return html`<input type="hidden" name="_csrf" value="${csrf}" />`;
}

function errorNote(error: string | null | undefined): SafeHtml | string {
	return error ? html`<p class="flash flash-error" role="alert">${error}</p>` : "";
}

/** Boards, endpoints and alert rules. Viewers and operators see the boards only. */
export function metricsTabs(current: "boards" | "endpoints" | "alerts", admin: boolean): SafeHtml {
	const tabs: [typeof current, string, string][] = [
		["boards", "/metrics", "Boards"],
		["endpoints", "/metrics/endpoints", "Endpoints"],
		["alerts", "/metrics/alerts", "Alert rules"],
	];
	return html`<nav class="tabs" aria-label="Metrics sections">
		${tabs
			.filter(([key]) => admin || key === "boards")
			.map(([key, href, label]) => html`<a href="${href}" ${key === current ? html`aria-current="page"` : ""}>${label}</a>`)}
	</nav>`;
}

/** How a series reads in lists: its key, and that a counter is shown as a rate. */
export function seriesLabel(s: StoredSeries): string {
	return s.kind === "counter" ? `${s.key} (per second)` : s.key;
}

/** A value as read. Rates and thresholds read better with fewer digits. */
export function formatNumber(value: number | null | undefined, digits = 6): string {
	if (value === null || value === undefined || !Number.isFinite(value)) return "no data";
	const size = Math.abs(value);
	if (size !== 0 && (size >= 1e9 || size < 0.001)) return value.toExponential(2);
	return Number(value.toPrecision(digits)).toLocaleString("en", { maximumFractionDigits: 6 });
}

// Boards

export interface BoardView {
	boards: Board[];
	board: Board;
	panels: (Panel & { lines: string[] })[];
	/** Panels with lines this account may not see are left out. This counts them. */
	hidden: number;
	range: Range;
	window: { from: number; to: number } | null;
	/** Whether the board marks changes of stacks. */
	marks: boolean;
	admin: boolean;
	csrf: string;
}

const WIDTH_CLASS = { quarter: " om-panel-quarter", half: "", full: " om-panel-full" } as const;

function boardTabs(boards: Board[], current: number | null, admin: boolean): SafeHtml {
	return html`<nav class="om-boards" aria-label="Boards">
		${boards.map((b) => html`<a class="om-board-tab" href="/metrics/boards/${b.id}" ${b.id === current ? html`aria-current="page"` : ""}>${b.name}</a>`)}
		${admin ? html`<a class="om-board-tab om-board-new" href="/metrics/boards/new">+ New board</a>` : ""}
	</nav>`;
}

export function noBoardsPage(input: { admin: boolean; endpoints: number }): SafeHtml {
	return html`${metricsTabs("boards", input.admin)}
		<section class="panel stack narrow">
			<h2>Metrics</h2>
			<p class="muted">
				RabbitHop reads Prometheus and OpenMetrics endpoints, such as node_exporter, cAdvisor or an app's own /metrics, keeps only the series you pick, and
				draws them on boards you build from panels. Values are rolled up into minutes and hours like host metrics, so old data takes little space.
			</p>
			${
				!input.admin
					? html`<p>No boards yet. An admin can add endpoints and build boards.</p>`
					: input.endpoints === 0
						? html`<p>Start by adding an endpoint, then pick the series to keep.</p>
								<div><a class="button primary" href="/metrics/endpoints/new">Add an endpoint</a></div>`
						: html`<p>Build a board, then add panels with the series you keep.</p>
								<div><a class="button primary" href="/metrics/boards/new">New board</a></div>`
			}
		</section>`;
}

export function boardPage(v: BoardView): SafeHtml {
	const base = `/metrics/boards/${v.board.id}`;
	return html`${metricsTabs("boards", v.admin)} ${boardTabs(v.boards, v.board.id, v.admin)}
		<section
			class="panel charts om-board"
			data-om-board="${v.board.id}"
			data-range="${v.range}"
			${v.window ? html`data-window-from="${v.window.from}" data-window-to="${v.window.to}"` : ""}
		>
			<div class="charts-head">
				<h2>${v.board.name}</h2>
				<div class="charts-tools">
					<button type="button" class="button small" data-chart-reset hidden>Reset zoom</button>
					${rangeRow(base, v.range)}
					${v.admin ? html`<a class="button small" href="${base}/panels/new">Add panel</a> <a class="button small" href="${base}/edit">Board settings</a>` : ""}
				</div>
			</div>
			<p class="charts-hint muted small">
				Drag across a chart to zoom in, Shift and drag to pan, double click to reset. Counters are shown per second, and in bars as how much they went up.
				${v.marks ? "Thin lines mark changes of stacks. Point at one to see what changed." : ""}
			</p>
			${
				v.panels.length === 0 && v.hidden > 0
					? ""
					: v.panels.length === 0
						? html`<p class="muted">${v.admin ? "This board has no panels yet. Add one with the series to draw." : "This board has no panels yet."}</p>`
						: html`<div class="om-panels">
								${v.panels.map(
									(p, i) =>
										html`<figure
											class="chart om-panel${WIDTH_CLASS[p.width]}${p.style === "stat" ? " om-panel-stat" : ""}"
											data-chart="${p.id}"
											data-om-style="${p.style}"
											${p.lines.length === 0 ? "data-om-empty" : ""}
										>
											<figcaption>
												<span class="chart-title">${p.title}</span>
												<span class="chart-caption-end">
													<span class="chart-note muted" data-chart-note></span>
													${
														v.admin
															? html`<span class="om-panel-tools">
																	${
																		i > 0
																			? html`<form method="post" action="${base}/panels/${p.id}/move" class="inline">
																					${csrfField(v.csrf)}<input type="hidden" name="by" value="-1" />
																					<button class="chart-full" type="submit" title="Move earlier">Earlier</button>
																				</form>`
																			: ""
																	}
																	${
																		i < v.panels.length - 1
																			? html`<form method="post" action="${base}/panels/${p.id}/move" class="inline">
																					${csrfField(v.csrf)}<input type="hidden" name="by" value="1" />
																					<button class="chart-full" type="submit" title="Move later">Later</button>
																				</form>`
																			: ""
																	}
																	<a class="chart-full" href="${base}/panels/${p.id}">Edit</a>
																</span>`
															: ""
													}
													${p.style === "stat" ? "" : html`<button type="button" class="chart-full" data-chart-full aria-pressed="false">Full screen</button>`}
												</span>
											</figcaption>
											<div class="${p.style === "stat" ? "om-stat" : "chart-plot"}" data-chart-plot>
												<p class="chart-empty muted">${p.lines.length === 0 ? "No series on this panel yet." : "Loading..."}</p>
											</div>
										</figure>`,
								)}
							</div>`
			}
			${v.hidden > 0 ? html`<p class="muted small">${v.hidden} ${v.hidden === 1 ? "panel shows" : "panels show"} hosts this account does not see.</p>` : ""}
		</section>`;
}

export function boardFormPage(input: {
	board: Board | null;
	name: string;
	/** Ids of the stacks whose changes the board marks. */
	stacks: number[];
	choices: { id: number; name: string; host: string }[];
	csrf: string;
	error?: string | null;
	importError?: string | null;
	panels?: number;
}): SafeHtml {
	const b = input.board;
	const chosen = new Set(input.stacks);
	const hosts = [...new Set(input.choices.map((c) => c.host))];
	return html`${metricsTabs("boards", true)}
		<div class="stack">
			<section class="panel narrow stack">
				<h2>${b ? `Settings of ${b.name}` : "New board"}</h2>
				${errorNote(input.error)}
				<form method="post" action="${b ? `/metrics/boards/${b.id}` : "/metrics/boards"}" class="stack">
					${csrfField(input.csrf)}
					<label>Name <input name="name" required maxlength="64" value="${input.name}" placeholder="Web servers" /></label>
					<fieldset class="om-choose">
						<legend>Mark changes of stacks</legend>
						<p class="muted small">
							Deploys, image updates, starts, stops and restarts of the ticked stacks show as thin lines on every chart of the board, so you can see what
							changed when a line went up or down.
						</p>
						${
							input.choices.length === 0
								? html`<p class="muted">No stacks yet.</p>`
								: hosts.map(
										(host) =>
											html`<div class="om-group">
												<h3 class="om-group-title">${host}</h3>
												${input.choices
													.filter((c) => c.host === host)
													.map(
														(c) =>
															html`<label class="check om-choice">
																<input type="checkbox" name="stack" value="${c.id}" ${chosen.has(c.id) ? "checked" : ""} />
																<span>${c.name}</span>
															</label>`,
													)}
											</div>`,
									)
						}
					</fieldset>
					<div class="actions">
						<button class="button primary" type="submit">${b ? "Save" : "Create board"}</button>
						<a class="button" href="${b ? `/metrics/boards/${b.id}` : "/metrics"}">Cancel</a>
					</div>
				</form>
			</section>
			${
				b
					? html`<section class="panel narrow stack">
							<h2>Export</h2>
							<p class="muted">
								Download the board as a file, to keep or to import on another RabbitHop. Series and endpoints go by name, so import works where they have the
								same names.
							</p>
							<div><a class="button" href="/metrics/boards/${b.id}/export.json" download>Export board</a></div>
						</section>`
					: html`<section class="panel narrow stack">
							<h2>Import a board</h2>
							${errorNote(input.importError)}
							<p class="muted">
								A board file from Export, from here or another RabbitHop. Lines whose endpoint or series is not kept here are left out and listed after the
								import.
							</p>
							<form method="post" action="/metrics/boards/import" enctype="multipart/form-data" class="stack">
								${csrfField(input.csrf)}
								<label>Board file <input type="file" name="file" accept=".json,application/json" required /></label>
								<label class="check">
									<input type="checkbox" name="keep" value="1" checked />
									<span>Keep what it reads on its endpoints</span>
								</label>
								<p class="muted small">
									Ticks the series it names, and keeps the metrics its sums, ratios and percentiles read whole, so their new series follow. Up to
									${MAX_SERIES_PER_ENDPOINT} series an endpoint.
								</p>
								<div class="actions"><button class="button" type="submit">Import board</button></div>
							</form>
						</section>`
			}
			${
				b
					? html`<section class="panel narrow stack danger-zone">
							<h2>Delete board</h2>
							<p class="muted">
								Removes the board and its ${input.panels ?? 0} ${input.panels === 1 ? "panel" : "panels"}. The series and their history stay, for other boards
								and alert rules.
							</p>
							<form method="post" action="/metrics/boards/${b.id}/delete">
								${csrfField(input.csrf)}
								<button class="button danger" type="submit">Delete board</button>
							</form>
						</section>`
					: ""
			}
		</div>`;
}

export interface PanelForm {
	title: string;
	unit: string;
	width: string;
	style: string;
	/** Seconds each bar covers, 0 for automatic. */
	bar: string;
	/** What a big number shows, last or total. */
	stat: string;
	/** Chosen series ids in order, with their labels. */
	series: { seriesId: number; label: string }[];
	/** Calculated lines, after the series. */
	calcs: { label: string; formula: Formula }[];
	/** A calculated line being filled in: selectors as JSON and the percentile. */
	newOf: string;
	newBy: string;
	newQ: string;
	newLabel: string;
}

/** What calculated lines and rules pick from on one endpoint. */
export interface FormulaChoice {
	endpoint: Endpoint;
	/** Series other than histogram buckets. */
	series: StoredSeries[];
	/** All series of a metric with more than one, added up. */
	groups: { selector: Selector; text: string }[];
	/** Each label set of a histogram, and all of them together. */
	histograms: { selector: Selector; text: string }[];
}

const selectorValue = (selector: Selector) => JSON.stringify({ endpoint: selector.endpoint, name: selector.name, labels: selector.labels });

/** Options for what a line is of, or what it is divided by, by endpoint. Histograms only for what it is of. */
export function formulaOptions(choices: FormulaChoice[], selected: string, histograms: boolean): SafeHtml {
	const option = (selector: Selector, text: string) => {
		const value = selectorValue(selector);
		return html`<option value="${value}" ${value === selected ? "selected" : ""}>${text}</option>`;
	};
	return html`${choices.map(
		(c) =>
			html`${
				c.series.length > 0
					? html`<optgroup label="${c.endpoint.name}">
							${c.series.map((s) => option({ endpoint: s.endpointId, name: s.name, labels: s.labels }, s.key))}
							${c.groups.map((g) => option(g.selector, g.text))}
						</optgroup>`
					: ""
			}
			${histograms && c.histograms.length > 0 ? html`<optgroup label="${c.endpoint.name}, histograms">${c.histograms.map((h) => option(h.selector, h.text))}</optgroup>` : ""}`,
	)}`;
}

export function percentileOptions(selected: string, none: string): SafeHtml {
	return html`<option value="">${none}</option>
		${PERCENTILES.map((q) => html`<option value="${q}" ${selected === String(q) ? "selected" : ""}>${percentileLabel(q)}, ${Number((q * 100).toPrecision(4))}% are at or under it</option>`)}`;
}

export function panelFormPage(input: {
	board: Board;
	panel: Panel | null;
	form: PanelForm;
	choices: { endpoint: Endpoint; series: StoredSeries[] }[];
	formulas: FormulaChoice[];
	describe: (f: Formula) => string;
	csrf: string;
	error?: string | null;
}): SafeHtml {
	const base = `/metrics/boards/${input.board.id}`;
	const chosen = new Map(input.form.series.map((s) => [s.seriesId, s.label]));
	const any = input.choices.some((c) => c.series.length > 0);
	return html`${metricsTabs("boards", true)}
		<div class="stack">
			<section class="panel stack">
				<h2>${input.panel ? `Edit ${input.panel.title}` : `New panel on ${input.board.name}`}</h2>
				${errorNote(input.error)}
				<form method="post" action="${input.panel ? `${base}/panels/${input.panel.id}` : `${base}/panels`}" class="stack">
					${csrfField(input.csrf)}
					<button type="submit" class="visually-hidden" tabindex="-1" aria-hidden="true">${input.panel ? "Save panel" : "Add panel"}</button>
					<div class="field-row three">
						<label>Title <input name="title" required maxlength="80" value="${input.form.title}" placeholder="Requests" /></label>
						<label
							>Values are
							<select name="unit">
								${Object.entries(PANEL_UNITS).map(([key, label]) => html`<option value="${key}" ${key === input.form.unit ? "selected" : ""}>${label}</option>`)}
							</select>
						</label>
						<label
							>Width
							<select name="width">
								<option value="quarter" ${input.form.width === "quarter" ? "selected" : ""}>A quarter of the board</option>
								<option value="half" ${input.form.width !== "full" && input.form.width !== "quarter" ? "selected" : ""}>Half of the board</option>
								<option value="full" ${input.form.width === "full" ? "selected" : ""}>Whole board</option>
							</select>
						</label>
					</div>
					<div class="field-row three">
						<label
							>Draw as
							<select name="style">
								<option value="lines" ${input.form.style === "lines" ? "selected" : ""}>Lines</option>
								<option value="bars" ${input.form.style === "bars" ? "selected" : ""}>Bars side by side</option>
								<option value="stacked" ${input.form.style === "stacked" ? "selected" : ""}>Bars stacked, adding up to a total</option>
								<option value="stat" ${input.form.style === "stat" ? "selected" : ""}>A big number</option>
							</select>
						</label>
						<label
							>Each bar covers
							<select name="bar">
								${BAR_SECONDS.map((s) => html`<option value="${s}" ${input.form.bar === String(s) ? "selected" : ""}>${BAR_LABELS[s]}</option>`)}
							</select>
						</label>
						<label
							>A big number shows
							<select name="stat">
								<option value="last" ${input.form.stat !== "total" ? "selected" : ""}>The latest value</option>
								<option value="total" ${input.form.stat === "total" ? "selected" : ""}>The total over the shown time</option>
							</select>
						</label>
					</div>
					<p class="muted small">
						In bars, a counter shows how much it went up in each bar, such as the invoices issued in each hour, and other series show their average. Hours and
						days start on the hour and at midnight in the time zone from your settings.
					</p>
					<p class="muted small">
						A big number shows one value for each series. The total over the shown time is how much a counter went up, such as the invoices of the last 24
						hours, and the average of other series. A zoomed in chart narrows it to the zoomed time.
					</p>
					<fieldset class="om-choose">
						<legend>Series to draw</legend>
						${
							!any
								? html`<p class="muted">No series kept yet. <a href="/metrics/endpoints">Pick series on an endpoint</a> first.</p>`
								: html`<input class="om-filter" type="search" placeholder="Filter series" data-om-filter aria-label="Filter series" /> ${input.choices
											.filter((c) => c.series.length > 0)
											.map(
												(c) =>
													html`<div class="om-group" data-om-group>
														<h3 class="om-group-title">${c.endpoint.name}</h3>
														${c.series.map(
															(s) =>
																html`<div class="om-choice" data-om-row data-om-text="${`${c.endpoint.name} ${s.key}`.toLowerCase()}">
																	<label class="check">
																		<input type="checkbox" name="series" value="${s.id}" ${chosen.has(s.id) ? "checked" : ""} />
																		<span class="mono small">${s.key}</span>
																		${s.kind === "counter" ? html`<span class="muted small">per second</span>` : ""}
																	</label>
																	<input
																		class="om-line-label"
																		name="label:${s.id}"
																		maxlength="60"
																		value="${chosen.get(s.id) ?? ""}"
																		placeholder="Line label (optional)"
																		aria-label="Line label for ${s.key}"
																	/>
																</div>`,
														)}
													</div>`,
											)}`
						}
					</fieldset>
					<p class="muted small">Up to 12 lines. Counters, such as totals of requests or bytes, are drawn as their rate per second.</p>
					${
						any
							? html`<fieldset class="om-choose">
									<legend>Calculated lines</legend>
									<p class="muted small">
										Add up all series of a metric, divide one by another, such as errors by all requests with values shown as a ratio, or draw a percentile of a
										histogram, such as the p95 of request durations: 95% of requests took that long or less. For a histogram, keep all of its
										<span class="mono">_bucket</span> series on the endpoint.
									</p>
									${input.form.calcs.map(
										(c, i) =>
											html`<div class="om-choice om-calc">
												<input type="hidden" name="calc" value="${formulaJson(c.formula)}" />
												<span class="mono small om-calc-text">${input.describe(c.formula)}</span>
												<input
													class="om-line-label"
													name="calc_label:${i}"
													maxlength="60"
													value="${c.label}"
													placeholder="Line label (optional)"
													aria-label="Line label for ${input.describe(c.formula)}"
												/>
												<button class="button small" type="submit" name="intent" value="remove:${i}" formnovalidate>Remove</button>
											</div>`,
									)}
									<div class="field-row three">
										<label
											>Line of
											<select name="new_of">
												<option value="">Pick a series, a sum or a histogram</option>
												${formulaOptions(input.formulas, input.form.newOf, true)}
											</select>
										</label>
										<label
											>Divided by
											<select name="new_by">
												<option value="">Nothing</option>
												${formulaOptions(input.formulas, input.form.newBy, false)}
											</select>
										</label>
										<label
											>Percentile
											<select name="new_q">
												${percentileOptions(input.form.newQ, "None, not a histogram")}
											</select>
										</label>
									</div>
									<div class="om-calc-add">
										<input
											class="om-line-label"
											name="new_label"
											maxlength="60"
											value="${input.form.newLabel}"
											placeholder="Line label (optional)"
											aria-label="Label of the new line"
										/>
										<button class="button small" type="submit" name="intent" value="add" formnovalidate>Add line</button>
									</div>
								</fieldset>`
							: ""
					}
					<div class="actions">
						<button class="button primary" type="submit">${input.panel ? "Save panel" : "Add panel"}</button>
						<a class="button" href="${base}">Cancel</a>
					</div>
				</form>
			</section>
			${
				input.panel
					? html`<section class="panel narrow stack danger-zone">
							<h2>Remove panel</h2>
							<form method="post" action="${base}/panels/${input.panel.id}/delete">
								${csrfField(input.csrf)}
								<button class="button danger" type="submit">Remove panel</button>
							</form>
						</section>`
					: ""
			}
		</div>`;
}

// Endpoints

function statusBadge(e: Endpoint, state: EndpointState | null, seriesCount: number): SafeHtml {
	if (!e.enabled) return html`<span class="badge">Paused</span>`;
	if (seriesCount === 0) return html`<span class="badge">No series picked</span>`;
	if (!state) return html`<span class="badge">Waiting</span>`;
	if (state.error) return html`<span class="badge badge-bad">Failing</span>`;
	return html`<span class="badge badge-ok">OK</span>`;
}

function readBy(e: Endpoint, hostName: (id: number) => string): string {
	return e.hostId === null ? "the controller" : hostName(e.hostId);
}

export function endpointsPage(input: {
	endpoints: { endpoint: Endpoint; state: EndpointState | null; series: number }[];
	hostName: (id: number) => string;
	total: number;
}): SafeHtml {
	return html`${metricsTabs("endpoints", true)}
		<section class="panel stack" data-live="om-endpoints">
			<div class="charts-head">
				<h2>Endpoints</h2>
				<a class="button primary small" href="/metrics/endpoints/new">Add endpoint</a>
			</div>
			<p class="muted">
				Each endpoint is read at its interval by the agent of its host, so exporters that only listen on that host work, or by the controller. Only the series
				picked on an endpoint are kept: ${input.total} of ${MAX_SERIES} so far.
			</p>
			${
				input.endpoints.length === 0
					? html`<p class="muted">No endpoints yet.</p>`
					: html`<div class="table-wrap">
							<table class="table">
								<thead>
									<tr>
										<th>Endpoint</th>
										<th>Read by</th>
										<th>Every</th>
										<th>Series</th>
										<th>State</th>
									</tr>
								</thead>
								<tbody>
									${input.endpoints.map(
										({ endpoint: e, state, series }) =>
											html`<tr>
												<td>
													<strong><a href="/metrics/endpoints/${e.id}">${e.name}</a></strong>
													<div class="muted small mono">${e.url}</div>
												</td>
												<td>${readBy(e, input.hostName)}</td>
												<td>${e.intervalSeconds} s</td>
												<td>${series}</td>
												<td>
													${statusBadge(e, state, series)}
													${
														state?.error
															? html`<div class="muted small">${state.error}</div>`
															: state?.lastOkAt
																? html`<div class="muted small">
																		Read
																		${ago(state.lastOkAt)}${state.durationMs !== null ? ` in ${state.durationMs} ms` : ""}${
																			state.missing > 0 ? ` | ${state.missing} not served` : ""
																		}
																	</div>`
																: ""
													}
												</td>
											</tr>`,
									)}
								</tbody>
							</table>
						</div>`
			}
		</section>`;
}

export interface EndpointForm {
	name: string;
	url: string;
	host: string;
	interval: string;
	authKind: string;
	authUser: string;
	insecure: boolean;
	enabled: boolean;
}

export function endpointFormPage(input: {
	endpoint: Endpoint | null;
	form: EndpointForm;
	hosts: { id: number; name: string }[];
	csrf: string;
	error?: string | null;
	series?: number;
}): SafeHtml {
	const e = input.endpoint;
	const f = input.form;
	return html`${metricsTabs("endpoints", true)}
		<div class="stack">
			<section class="panel narrow stack">
				<h2>${e ? `Edit ${e.name}` : "Add an endpoint"}</h2>
				${errorNote(input.error)}
				<form method="post" action="${e ? `/metrics/endpoints/${e.id}` : "/metrics/endpoints"}" class="stack">
					${csrfField(input.csrf)}
					<label>Name <input name="name" required maxlength="64" value="${f.name}" placeholder="node on nas" /></label>
					<label
						>Address
						<input name="url" required maxlength="2000" value="${f.url}" placeholder="http://localhost:9100/metrics" autocomplete="off" class="mono" />
						<small>The address as the host that reads it sees it, so localhost means that host.</small>
					</label>
					<label
						>Read by
						<select name="host">
							${input.hosts.map((h) => html`<option value="${h.id}" ${f.host === String(h.id) ? "selected" : ""}>The agent on ${h.name}</option>`)}
							<option value="controller" ${f.host === "controller" ? "selected" : ""}>The controller</option>
						</select>
					</label>
					<label
						>Read every
						<select name="interval">
							${INTERVALS.map((s) => html`<option value="${s}" ${f.interval === String(s) ? "selected" : ""}>${s < 60 ? `${s} seconds` : `${s / 60} ${s === 60 ? "minute" : "minutes"}`}</option>`)}
						</select>
					</label>
					<label
						>Sign in
						<select name="auth">
							<option value="none" ${f.authKind === "none" ? "selected" : ""}>None</option>
							<option value="bearer" ${f.authKind === "bearer" ? "selected" : ""}>Bearer token</option>
							<option value="basic" ${f.authKind === "basic" ? "selected" : ""}>User name and password</option>
						</select>
					</label>
					<div class="field-row om-auth">
						<label>User name <input name="auth_user" maxlength="200" value="${f.authUser}" autocomplete="off" /></label>
						<label
							>Token or password
							<input
								name="auth_secret"
								type="password"
								maxlength="4000"
								value=""
								autocomplete="new-password"
								placeholder="${e && e.auth.kind !== "none" ? "Leave empty to keep the saved one" : ""}"
							/>
						</label>
					</div>
					<p class="muted small">The user name is only used with a password. Tokens and passwords are stored encrypted and sent only to the host that reads.</p>
					<label class="check"
						><input type="checkbox" name="insecure" value="1" ${f.insecure ? "checked" : ""} /> Accept a certificate that does not check out, such as a self
						signed one</label
					>
					<label class="check"><input type="checkbox" name="enabled" value="1" ${f.enabled ? "checked" : ""} /> Read this endpoint</label>
					<div class="actions">
						<button class="button primary" type="submit">${e ? "Save" : "Add and pick series"}</button>
						<a class="button" href="${e ? `/metrics/endpoints/${e.id}` : "/metrics/endpoints"}">Cancel</a>
					</div>
				</form>
			</section>
			${
				e
					? html`<section class="panel narrow stack danger-zone">
							<h2>Remove endpoint</h2>
							<p class="muted">
								Deletes its ${input.series ?? 0} ${input.series === 1 ? "series" : "series"} with all their history, and the panel lines and alert rules that
								use them.
							</p>
							<form method="post" action="/metrics/endpoints/${e.id}/delete">
								${csrfField(input.csrf)}
								<button class="button danger" type="submit">Remove endpoint</button>
							</form>
						</section>`
					: ""
			}
		</div>`;
}

export function endpointPage(input: {
	endpoint: Endpoint;
	state: EndpointState | null;
	hostName: string;
	stored: StoredSeries[];
	/** The metrics kept whole, by family name. */
	whole: string[];
	discovery: Discovery | null;
	discoveryError: string | null;
	csrf: string;
	room: number;
}): SafeHtml {
	const e = input.endpoint;
	const s = input.state;
	const kept = new Set(input.stored.map((x) => x.key));
	const whole = new Set(input.whole);
	const served = new Set(input.discovery?.families.flatMap((f) => f.series.map((x) => x.key)) ?? []);
	const gone = input.stored.filter((x) => !served.has(x.key));
	const servedFamilies = new Set(input.discovery?.families.map((f) => f.name) ?? []);
	const goneWhole = input.whole.filter((name) => !servedFamilies.has(name));
	return html`${metricsTabs("endpoints", true)}
		<div class="stack">
			<section class="panel stack" data-live="om-endpoint-${e.id}">
				<div class="charts-head">
					<h2>${e.name}</h2>
					<a class="button small" href="/metrics/endpoints/${e.id}/edit">Edit</a>
				</div>
				<dl class="facts">
					<div>
						<dt>Address</dt>
						<dd class="mono">${e.url}</dd>
					</div>
					<div>
						<dt>Read by</dt>
						<dd>${input.hostName}, every ${e.intervalSeconds} s${e.enabled ? "" : " (paused)"}</dd>
					</div>
					<div>
						<dt>Last read</dt>
						<dd>
							${statusBadge(e, s, input.stored.length)} ${s?.lastOkAt ? ` ${ago(s.lastOkAt)}${s.durationMs !== null ? `, in ${s.durationMs} ms` : ""}` : ""}
							${s?.error ? html`<div class="warn-text">${s.error}</div>` : ""}
							${s && s.missing > 0 && !s.error ? html`<div class="muted small">${s.missing} kept series were not served in the last read.</div>` : ""}
							${
								s?.unkept
									? html`<div class="warn-text">
											${s.unkept} new series of metrics kept whole did not fit, as an endpoint keeps up to ${MAX_SERIES_PER_ENDPOINT}.
										</div>`
									: ""
							}
						</dd>
					</div>
					<div>
						<dt>Kept series</dt>
						<dd>
							${input.stored.length} of ${MAX_SERIES_PER_ENDPOINT} for this
							endpoint${whole.size > 0 ? ` | ${whole.size} ${whole.size === 1 ? "metric" : "metrics"} kept whole, with new series added as they appear` : ""}
						</dd>
					</div>
				</dl>
			</section>
			<section class="panel stack">
				<h2>Pick the series to keep</h2>
				${
					input.discoveryError
						? html`<p class="warn-text" role="alert">The endpoint could not be read just now: ${input.discoveryError}</p>
								<p class="muted small">The series kept so far are listed below. Fix the address or sign in with Edit, then open this page again.</p>`
						: html`<p class="muted">
								What the endpoint serves right now. Only ticked series are stored. Counters are stored as their rate per second, everything else as it reads.
								Unticking a series deletes its history, and the panel lines and alert rules that use it. A metric kept whole also keeps the series it serves
								later, such as the first request with a new status.
							</p>`
				}
				<form method="post" action="/metrics/endpoints/${e.id}/series" class="stack">
					${csrfField(input.csrf)}
					<div class="om-pick-tools">
						<input class="om-filter" type="search" placeholder="Filter by name or label" data-om-filter aria-label="Filter series" />
						<span class="muted small" data-om-count data-om-room="${input.room}">${kept.size} ticked</span>
						<button class="button primary" type="submit">Save choice</button>
					</div>
					${
						gone.length + goneWhole.length > 0
							? html`<div class="om-group" data-om-group>
									<h3 class="om-group-title">Kept, but not served right now</h3>
									${goneWhole.map(
										(name) =>
											html`<label class="check om-choice" data-om-row data-om-text="${name.toLowerCase()}">
												<input type="checkbox" name="whole" value="${name}" checked />
												<span class="small">All of <span class="mono">${name}</span>, also new series</span>
											</label>`,
									)}
									${gone.map(
										(x) =>
											html`<label class="check om-choice" data-om-row data-om-text="${x.key.toLowerCase()}">
												<input type="checkbox" name="keep" value="${x.key}" checked />
												<span class="mono small">${seriesLabel(x)}</span>
											</label>`,
									)}
								</div>`
							: ""
					}
					${(input.discovery?.families ?? []).map((f) => {
						const open = f.series.some((x) => kept.has(x.key));
						return html`<details class="om-family" data-om-group ${open ? "open" : ""}>
							<summary>
								<span class="mono">${f.name}</span>
								<span class="badge">${f.type === "unknown" ? "untyped" : f.type}</span>
								<span class="muted small">${f.series.length} ${f.series.length === 1 ? "series" : "series"}${f.help ? ` | ${f.help}` : ""}</span>
							</summary>
							<div class="om-family-tools">
								<label class="check small">
									<input type="checkbox" name="whole" value="${f.name}" data-om-whole ${whole.has(f.name) ? "checked" : ""} />
									<span>Keep all of <span class="mono">${f.name}</span>, also series it serves later</span>
								</label>
								${
									f.type === "histogram" || f.type === "gaugehistogram"
										? html`<span class="muted small">Percentiles need every <span class="mono">_bucket</span> series of a label set.</span>`
										: ""
								}
							</div>
							${f.series.map(
								(x) =>
									html`<label class="check om-choice" data-om-row data-om-text="${`${x.key} ${f.help}`.toLowerCase()}">
										<input type="checkbox" name="keep" value="${x.key}" ${kept.has(x.key) ? "checked" : ""} />
										<span class="mono small">${x.key}</span>
										<span class="om-value muted small">${formatNumber(x.value)}${x.kind === "counter" ? " (counter, kept per second)" : ""}</span>
									</label>`,
							)}
						</details>`;
					})}
					${
						input.discovery && input.discovery.dropped > 0
							? html`<p class="muted small">The endpoint serves ${input.discovery.dropped} more series than this list shows.</p>`
							: ""
					}
				</form>
			</section>
		</div>`;
}

// Alert rules

export interface RuleForm {
	name: string;
	/** A series id, or a selector as JSON for a sum or a histogram. */
	series: string;
	/** What it is divided by, a selector as JSON, or empty. */
	by: string;
	/** The percentile of a histogram, or empty. */
	q: string;
	op: string;
	threshold: string;
	minutes: string;
	severity: string;
	enabled: boolean;
}

export function alertRulesPage(input: {
	rules: { rule: AlertRule; series: StoredSeries | null; watches: string; endpoint: Endpoint | null; latest: LatestValue | null; firing: boolean }[];
	ruleEnabled: boolean;
	csrf: string;
}): SafeHtml {
	return html`${metricsTabs("alerts", true)}
		<section class="panel stack" data-live="om-rules">
			<div class="charts-head">
				<h2>Alert rules</h2>
				<div class="actions">
					${input.rules.length > 0 ? html`<a class="button small" href="/metrics/alerts/export.json" download>Export rules</a>` : ""}
					<a class="button primary small" href="/metrics/alerts/new">New rule</a>
				</div>
			</div>
			<p class="muted">
				Each rule watches one series, a sum, a ratio or a percentile of a histogram, and alerts when it stays above or below a value for some minutes. Alerts go
				to the channels set for
				<a href="/alerts#rules">Metric rules</a> on the Alerts page. A counter is compared as its rate per second.
			</p>
			${input.ruleEnabled ? "" : html`<p class="warn-text">Metric rules are turned off on the Alerts page, so none of these alert.</p>`}
			${
				input.rules.length === 0
					? html`<p class="muted">No rules yet.</p>`
					: html`<div class="table-wrap">
							<table class="table">
								<thead>
									<tr>
										<th>Rule</th>
										<th>Watches</th>
										<th>When</th>
										<th>Now</th>
										<th>State</th>
									</tr>
								</thead>
								<tbody>
									${input.rules.map(
										({ rule: r, series, watches, endpoint, latest, firing }) =>
											html`<tr>
												<td>
													<strong><a href="/metrics/alerts/${r.id}">${r.name}</a></strong>
												</td>
												<td>
													<span class="mono small">${watches}</span>
													${series?.kind === "counter" ? html`<span class="muted small">per second</span>` : ""}
													<div class="muted small">${endpoint?.name ?? ""}</div>
												</td>
												<td>${r.op} ${formatNumber(r.threshold)} for ${r.minutes} min</td>
												<td>${latest ? formatNumber(latest.value, 3) : html`<span class="muted">no data</span>`}</td>
												<td class="om-state">
													${
														!r.enabled
															? html`<span class="badge">Off</span>`
															: firing
																? html`<span class="badge badge-bad">Firing</span>`
																: html`<span class="badge badge-ok">OK</span>`
													}
													<span class="badge">${r.severity}</span>
												</td>
											</tr>`,
									)}
								</tbody>
							</table>
						</div>`
			}
		</section>
		<section class="panel narrow stack">
			<h2>Import rules</h2>
			<p class="muted">
				A rules file from Export, from here or another RabbitHop. Rules whose endpoint or series is not kept here, and rules whose name is taken, are left out
				and listed after the import.
			</p>
			<form method="post" action="/metrics/alerts/import" enctype="multipart/form-data" class="stack">
				${csrfField(input.csrf)}
				<label>Rules file <input type="file" name="file" accept=".json,application/json" required /></label>
				<label class="check">
					<input type="checkbox" name="keep" value="1" checked />
					<span>Keep what it reads on its endpoints</span>
				</label>
				<p class="muted small">
					Ticks the series it names, and keeps the metrics its sums, ratios and percentiles read whole, so their new series follow. Up to
					${MAX_SERIES_PER_ENDPOINT} series an endpoint.
				</p>
				<div class="actions"><button class="button" type="submit">Import rules</button></div>
			</form>
		</section>`;
}

export function alertRuleFormPage(input: {
	rule: AlertRule | null;
	form: RuleForm;
	choices: { endpoint: Endpoint; series: StoredSeries[] }[];
	formulas: FormulaChoice[];
	csrf: string;
	error?: string | null;
}): SafeHtml {
	const r = input.rule;
	const f = input.form;
	const any = input.choices.some((c) => c.series.length > 0);
	return html`${metricsTabs("alerts", true)}
		<div class="stack">
			<section class="panel narrow stack">
				<h2>${r ? `Edit ${r.name}` : "New alert rule"}</h2>
				${errorNote(input.error)}
				${
					!any
						? html`<p class="muted">No series kept yet. <a href="/metrics/endpoints">Pick series on an endpoint</a> first.</p>`
						: html`<form method="post" action="${r ? `/metrics/alerts/${r.id}` : "/metrics/alerts"}" class="stack">
								${csrfField(input.csrf)}
								<label>Name <input name="name" required maxlength="80" value="${f.name}" placeholder="Too many errors" /></label>
								<label
									>Watches
									<select name="series" required>
										${input.choices
											.filter((c) => c.series.length > 0)
											.map(
												(c) =>
													html`<optgroup label="${c.endpoint.name}">
														${c.series.map((s) => html`<option value="${s.id}" ${f.series === String(s.id) ? "selected" : ""}>${seriesLabel(s)}</option>`)}
													</optgroup>`,
											)}
										${input.formulas.map((c) => {
											const option = (selector: Selector, text: string) => {
												const value = selectorValue(selector);
												return html`<option value="${value}" ${f.series === value ? "selected" : ""}>${text}</option>`;
											};
											return html`${c.groups.length > 0 ? html`<optgroup label="${c.endpoint.name}, sums">${c.groups.map((g) => option(g.selector, g.text))}</optgroup>` : ""}
											${c.histograms.length > 0 ? html`<optgroup label="${c.endpoint.name}, histograms">${c.histograms.map((h) => option(h.selector, h.text))}</optgroup>` : ""}`;
										})}
									</select>
								</label>
								<div class="field-row">
									<label
										>Divided by
										<select name="by">
											<option value="">Nothing</option>
											${formulaOptions(input.formulas, f.by, false)}
										</select>
									</label>
									<label
										>Percentile
										<select name="q">
											${percentileOptions(f.q, "None, not a histogram")}
										</select>
									</label>
								</div>
								<p class="muted small">
									Divide to watch a ratio, such as errors by all requests, where 0.05 is 5%. Pick a percentile to watch a histogram, such as p95 above 0.5 for
									requests that take longer than half a second.
								</p>
								<div class="field-row three">
									<label
										>Alert when it is
										<select name="op">
											<option value="above" ${f.op !== "below" ? "selected" : ""}>Above</option>
											<option value="below" ${f.op === "below" ? "selected" : ""}>Below</option>
										</select>
									</label>
									<label>Value <input name="threshold" required inputmode="decimal" value="${f.threshold}" placeholder="100" /></label>
									<label>For minutes <input name="minutes" type="number" min="0" max="1440" required value="${f.minutes}" /></label>
								</div>
								<label
									>Severity
									<select name="severity">
										${(["critical", "warning", "info"] as const).map((s) => html`<option value="${s}" ${f.severity === s ? "selected" : ""}>${s[0]!.toUpperCase()}${s.slice(1)}</option>`)}
									</select>
								</label>
								<label class="check"><input type="checkbox" name="enabled" value="1" ${f.enabled ? "checked" : ""} /> Rule is on</label>
								<p class="muted small">
									0 minutes alerts at the first reading past the value. While the endpoint cannot be read, the rule waits instead of alerting or resolving.
								</p>
								<div class="actions">
									<button class="button primary" type="submit">${r ? "Save rule" : "Create rule"}</button>
									<a class="button" href="/metrics/alerts">Cancel</a>
								</div>
							</form>`
				}
			</section>
			${
				r
					? html`<section class="panel narrow stack danger-zone">
							<h2>Delete rule</h2>
							<form method="post" action="/metrics/alerts/${r.id}/delete">
								${csrfField(input.csrf)}
								<button class="button danger" type="submit">Delete rule</button>
							</form>
						</section>`
					: ""
			}
		</div>`;
}
