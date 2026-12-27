import { addNeeds, formulaFromFile, MAX_FILE_BYTES, selectorToFile, text, type BoardPlace, type FileNeeds, type FileSelector } from "./board-file.ts";
import type { AlertRule } from "./db/openmetrics.ts";

export { MAX_FILE_BYTES };

/**
 * Alert rules as a file, to keep or to bring to another RabbitHop. A rule of one series names it by endpoint and key,
 * and a sum, a ratio or a percentile names its series by endpoint, metric and labels, as ids differ between installs.
 */
export interface RulesFile {
	format: "rabbithop-alert-rules";
	version: 1;
	rules: {
		name: string;
		series: { endpoint: string; series: string } | null;
		formula: { of: FileSelector; by: FileSelector | null; q: number | null } | null;
		op: AlertRule["op"];
		threshold: number;
		minutes: number;
		severity: AlertRule["severity"];
		enabled: boolean;
	}[];
}

const MAX_RULES = 500;
const NAME = /^[^<>\n]{1,80}$/;
const SEVERITIES = new Set(["critical", "warning", "info"]);

export function rulesToFile(rules: AlertRule[], place: Pick<BoardPlace, "endpoints" | "series">): RulesFile {
	const endpoints = new Map(place.endpoints.map((e) => [e.id, e.name]));
	const series = new Map(place.series.map((s) => [s.id, s]));
	return {
		format: "rabbithop-alert-rules",
		version: 1,
		rules: rules.flatMap((r) => {
			const s = r.seriesId === null ? undefined : series.get(r.seriesId);
			if (r.seriesId !== null && !s) return [];
			return [
				{
					name: r.name,
					series: s ? { endpoint: endpoints.get(s.endpointId) ?? "", series: s.key } : null,
					formula: r.formula
						? { of: selectorToFile(r.formula.of, endpoints), by: r.formula.by ? selectorToFile(r.formula.by, endpoints) : null, q: r.formula.q ?? null }
						: null,
					op: r.op,
					threshold: r.threshold,
					minutes: r.minutes,
					severity: r.severity,
					enabled: r.enabled,
				},
			];
		}),
	};
}

/** The series and metrics a rules file watches, by endpoint name. */
export function rulesNeeds(raw: unknown): FileNeeds {
	const rules = raw && typeof raw === "object" && Array.isArray((raw as { rules?: unknown }).rules) ? (raw as { rules: unknown[] }).rules : [];
	const needs: FileNeeds = new Map();
	for (const rule of rules) {
		if (!rule || typeof rule !== "object") continue;
		const r = rule as Record<string, unknown>;
		const f = r.formula && typeof r.formula === "object" ? (r.formula as Record<string, unknown>) : null;
		addNeeds(needs, r.series ? [r.series] : [], f ? [f.of, f.by] : []);
	}
	return needs;
}

export interface ImportedRules {
	rules: Omit<AlertRule, "id">[];
	/** What was left out, such as rules whose endpoint is not here, in words. */
	skipped: string[];
}

/**
 * Reads a rules file against this install. Rules whose endpoint or series is missing are left out and listed. Gives
 * what is wrong when it is not a rules file at all.
 */
export function fileToRules(raw: unknown, place: Pick<BoardPlace, "endpoints" | "series">): ImportedRules | string {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "This is not a rules file.";
	const file = raw as Record<string, unknown>;
	if (file.format !== "rabbithop-alert-rules") return "This is not an alert rules file exported from RabbitHop.";
	if (file.version !== 1) return "This rules file comes from a newer RabbitHop. Update this one first.";
	if (!Array.isArray(file.rules) || file.rules.length > MAX_RULES) return `A rules file holds up to ${MAX_RULES} rules.`;
	const endpoints = new Map(place.endpoints.map((e) => [e.name, e.id]));
	const rules: ImportedRules["rules"] = [];
	const skipped: string[] = [];
	for (const item of file.rules as unknown[]) {
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		const name = text(r.name, 80);
		if (!NAME.test(name)) {
			skipped.push("a rule without a usable name");
			continue;
		}
		const threshold = typeof r.threshold === "number" ? r.threshold : Number.NaN;
		const minutes = typeof r.minutes === "number" ? r.minutes : 5;
		if (!Number.isFinite(threshold) || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
			skipped.push(`${name}, as its value or minutes are not usable`);
			continue;
		}
		let seriesId: number | null = null;
		let formula: AlertRule["formula"] = null;
		if (r.series && typeof r.series === "object") {
			const s = r.series as Record<string, unknown>;
			const endpointName = text(s.endpoint, 200);
			const key = text(s.series, 20_000);
			const endpoint = endpoints.get(endpointName);
			const found = endpoint === undefined ? undefined : place.series.find((x) => x.endpointId === endpoint && x.key === key);
			if (!found) {
				skipped.push(endpoint === undefined ? `${name}, as there is no endpoint named ${endpointName}` : `${name}, as ${endpointName} does not keep ${key}`);
				continue;
			}
			seriesId = found.id;
		} else if (r.formula && typeof r.formula === "object") {
			const f = r.formula as Record<string, unknown>;
			formula = formulaFromFile(f.of, f.by, f.q, endpoints);
			if (!formula) {
				skipped.push(`${name}, as its endpoint is missing here`);
				continue;
			}
		} else {
			skipped.push(`${name}, as it watches nothing`);
			continue;
		}
		rules.push({
			name,
			seriesId,
			formula,
			op: r.op === "below" ? "below" : "above",
			threshold,
			minutes,
			severity: typeof r.severity === "string" && SEVERITIES.has(r.severity) ? (r.severity as AlertRule["severity"]) : "warning",
			enabled: r.enabled !== false,
		});
	}
	return { rules, skipped };
}
