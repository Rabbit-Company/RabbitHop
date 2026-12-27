/**
 * Reads the Prometheus text format and OpenMetrics text format that exporters serve on /metrics. Only what RabbitHop
 * stores is kept: each sample's name, labels and value, and each family's type and help. Timestamps and exemplars
 * are dropped, because a sample is stored at the time it was read.
 */

export type FamilyType = "counter" | "gauge" | "histogram" | "gaugehistogram" | "summary" | "info" | "stateset" | "unknown";

export interface Sample {
	name: string;
	labels: Record<string, string>;
	value: number;
}

export interface Family {
	name: string;
	type: FamilyType;
	help: string;
	unit: string;
	samples: Sample[];
}

/** How a stored series is kept: a counter as its rate per second, everything else as it reads. */
export type SeriesKind = "gauge" | "counter";

export interface Exposition {
	families: Family[];
	/** Samples left out over the limit. */
	dropped: number;
}

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const TYPES = new Set<string>(["counter", "gauge", "histogram", "gaugehistogram", "summary", "info", "stateset", "unknown", "untyped"]);
/** Suffixes of the samples that belong to a family, longest first. */
const SUFFIXES = ["_total", "_created", "_count", "_sum", "_bucket", "_gcount", "_gsum", "_info"];

export class ExpositionError extends Error {}

function number(text: string): number | null {
	switch (text) {
		case "NaN":
			return Number.NaN;
		case "+Inf":
		case "Inf":
			return Number.POSITIVE_INFINITY;
		case "-Inf":
			return Number.NEGATIVE_INFINITY;
	}
	if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text) && !/^[+-]?0[xX][0-9a-fA-F]+$/.test(text)) return null;
	const value = Number(text);
	return Number.isNaN(value) ? null : value;
}

/** Reads `{a="x",b="y"}` from position `at`, which is the opening brace. Returns the labels and the position after. */
function readLabels(line: string, at: number): { labels: Record<string, string>; end: number } {
	const labels: Record<string, string> = {};
	let i = at + 1;
	const skip = () => {
		while (line[i] === " " || line[i] === "\t") i++;
	};
	for (;;) {
		skip();
		if (line[i] === "}") return { labels, end: i + 1 };
		const start = i;
		while (i < line.length && /[a-zA-Z0-9_]/.test(line[i]!)) i++;
		const name = line.slice(start, i);
		if (!LABEL_NAME.test(name)) throw new ExpositionError("A label name is not valid.");
		skip();
		if (line[i] !== "=") throw new ExpositionError(`Label ${name} has no value.`);
		i++;
		skip();
		if (line[i] !== '"') throw new ExpositionError(`The value of label ${name} is not quoted.`);
		i++;
		let value = "";
		for (;;) {
			if (i >= line.length) throw new ExpositionError(`The value of label ${name} is not closed.`);
			const c = line[i]!;
			if (c === "\\") {
				const next = line[i + 1];
				value += next === "n" ? "\n" : next === '"' ? '"' : next === "\\" ? "\\" : `\\${next ?? ""}`;
				i += 2;
				continue;
			}
			if (c === '"') {
				i++;
				break;
			}
			value += c;
			i++;
		}
		labels[name] = value;
		skip();
		if (line[i] === ",") {
			i++;
			continue;
		}
		if (line[i] === "}") return { labels, end: i + 1 };
		throw new ExpositionError("Labels are not separated by commas.");
	}
}

function familyOf(name: string, typed: Map<string, Family>): Family | undefined {
	const exact = typed.get(name);
	if (exact) return exact;
	for (const suffix of SUFFIXES) {
		if (!name.endsWith(suffix)) continue;
		const family = typed.get(name.slice(0, -suffix.length));
		if (family) return family;
	}
	return undefined;
}

/** Parses an exposition. Lines it cannot read end it with an error naming the line, as Prometheus does. */
export function parseExposition(text: string, limit = 50_000): Exposition {
	const families = new Map<string, Family>();
	const order: Family[] = [];
	let dropped = 0;
	let count = 0;
	const family = (name: string): Family => {
		let found = families.get(name);
		if (!found) {
			found = { name, type: "unknown", help: "", unit: "", samples: [] };
			families.set(name, found);
			order.push(found);
		}
		return found;
	};
	const lines = text.split("\n");
	for (let n = 0; n < lines.length; n++) {
		const line = lines[n]!.replace(/\r$/, "");
		if (line.trim() === "") continue;
		try {
			if (line.startsWith("#")) {
				const meta = /^#\s+(HELP|TYPE|UNIT)\s+(\S+)(?:\s(.*))?$/.exec(line);
				if (line.trim() === "# EOF") break;
				if (!meta || !NAME.test(meta[2]!)) continue;
				const target = family(meta[2]!);
				const rest = meta[3] ?? "";
				if (meta[1] === "HELP") target.help = rest.replace(/\\n/g, "\n").replace(/\\\\/g, "\\").slice(0, 500);
				else if (meta[1] === "UNIT") target.unit = rest.trim().slice(0, 64);
				else {
					const type = rest.trim().toLowerCase();
					if (!TYPES.has(type)) throw new ExpositionError(`Unknown type ${type}.`);
					target.type = type === "untyped" ? "unknown" : (type as FamilyType);
				}
				continue;
			}
			let i = 0;
			while (i < line.length && /[a-zA-Z0-9_:]/.test(line[i]!)) i++;
			const name = line.slice(0, i);
			if (!NAME.test(name)) throw new ExpositionError("A metric name is not valid.");
			let labels: Record<string, string> = {};
			if (line[i] === "{") {
				const read = readLabels(line, i);
				labels = read.labels;
				i = read.end;
			}
			// What follows is the value, then an optional timestamp, then an optional exemplar after " # ".
			const rest = line.slice(i).split(" # ")[0]!.trim().split(/\s+/);
			const value = number(rest[0] ?? "");
			if (value === null) throw new ExpositionError(`The value of ${name} is not a number.`);
			const owner = familyOf(name, families) ?? family(name);
			if (count >= limit) {
				dropped++;
				continue;
			}
			count++;
			owner.samples.push({ name, labels, value });
		} catch (err) {
			if (err instanceof ExpositionError) throw new ExpositionError(`Line ${n + 1}: ${err.message}`);
			throw err;
		}
	}
	return { families: order.filter((f) => f.samples.length > 0), dropped };
}

function escapeLabel(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

/** The labels of a sample as one string, sorted, such as `{code="200",method="get"}`, or "" without labels. */
export function labelText(labels: Record<string, string>): string {
	const names = Object.keys(labels).sort();
	return names.length === 0 ? "" : `{${names.map((n) => `${n}="${escapeLabel(labels[n]!)}"`).join(",")}}`;
}

/** The same series always gets the same key, whatever order the exporter writes its labels in. */
export function seriesKey(name: string, labels: Record<string, string>): string {
	return `${name}${labelText(labels)}`;
}

/** Counters and the counts and sums of histograms and summaries only go up, so their rate is what tells something. */
export function kindOf(family: FamilyType, sample: string): SeriesKind {
	if (family === "counter") return sample.endsWith("_created") ? "gauge" : "counter";
	if (family === "histogram" || family === "summary") return /_(count|sum|bucket)$/.test(sample) ? "counter" : "gauge";
	return "gauge";
}
