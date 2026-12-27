import { kindOf, parseExposition, seriesKey, type FamilyType, type SeriesKind } from "./openmetrics.ts";

/** How an endpoint is reached. The secret travels to the agent that reads it, never to browsers. */
export interface ScrapeTarget {
	url: string;
	auth: { kind: "none" } | { kind: "bearer"; token: string } | { kind: "basic"; user: string; password: string };
	/** Accepts a certificate that does not check out, such as a self signed one. */
	insecure: boolean;
	timeoutMs: number;
}

/** One series of an endpoint, as the picker lists it. */
export interface FoundSeries {
	key: string;
	name: string;
	labels: Record<string, string>;
	value: number;
	kind: SeriesKind;
}

export interface FoundFamily {
	name: string;
	type: FamilyType;
	help: string;
	unit: string;
	series: FoundSeries[];
}

export interface Discovery {
	families: FoundFamily[];
	/** Series left out over the limit. */
	dropped: number;
	durationMs: number;
}

export interface Reading {
	/** Values of the series asked for that the endpoint served, by key. */
	values: Record<string, number>;
	/** Series of the metrics kept whole that were not asked for, such as a label set served for the first time. */
	found?: (FoundSeries & { help: string })[];
	durationMs: number;
}

/** The most an endpoint may answer, so a wrong address cannot fill memory. */
export const MAX_BODY = 10 * 1024 * 1024;
/** The most series the picker lists from one endpoint. */
export const MAX_FOUND = 5000;
/** Longer series names and labels are not offered, so every key fits the database's index. */
export const MAX_KEY = 1000;
export const MIN_TIMEOUT_MS = 1000;
export const MAX_TIMEOUT_MS = 30_000;

export function scrapeProblem(target: ScrapeTarget): string | null {
	let url: URL;
	try {
		url = new URL(target.url);
	} catch {
		return "The address is not a URL.";
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return "The address must start with http:// or https://.";
	if (url.username || url.password) return "Put a user name and password in the sign in fields, not in the address.";
	if (target.url.length > 2000) return "The address is too long.";
	return null;
}

async function readBody(res: Response): Promise<string> {
	if (!res.body) return "";
	const declared = Number(res.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_BODY) throw new EndpointError(`The endpoint answered more than ${MAX_BODY / 1024 / 1024} MB.`);
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > MAX_BODY) {
			await reader.cancel().catch(() => {});
			throw new EndpointError(`The endpoint answered more than ${MAX_BODY / 1024 / 1024} MB.`);
		}
		chunks.push(value);
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}

/** A problem with what the endpoint answered, told as it is. */
class EndpointError extends Error {}

function failure(err: unknown, timeoutMs: number): Error {
	if (err instanceof EndpointError) return err;
	const e = err as { name?: string; code?: string; message?: string };
	if (e?.name === "TimeoutError" || e?.name === "AbortError") return new Error(`No answer within ${Math.round(timeoutMs / 1000)} seconds.`);
	if (e?.code === "ECONNREFUSED" || /refused/i.test(e?.message ?? "")) return new Error("Connection refused. Check the address and that the exporter runs.");
	if (e?.code === "ENOTFOUND" || /resolve|getaddrinfo/i.test(e?.message ?? "")) return new Error("The host name does not resolve.");
	if (/certificate|self.signed|SSL|TLS/i.test(e?.message ?? "")) return new Error(`The certificate does not check out: ${e?.message}`);
	return new Error((e?.message ?? String(err)).slice(0, 300));
}

/** Fetches an endpoint and parses what it serves. */
async function fetchExposition(target: ScrapeTarget, fetcher: typeof fetch) {
	const problem = scrapeProblem(target);
	if (problem) throw new Error(problem);
	const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, target.timeoutMs));
	const headers: Record<string, string> = {
		Accept: "application/openmetrics-text;version=1.0.0;q=0.9,text/plain;version=0.0.4;q=0.8,*/*;q=0.1",
		"User-Agent": "RabbitHop",
	};
	if (target.auth.kind === "bearer") headers.Authorization = `Bearer ${target.auth.token}`;
	if (target.auth.kind === "basic") headers.Authorization = `Basic ${Buffer.from(`${target.auth.user}:${target.auth.password}`).toString("base64")}`;
	const start = performance.now();
	let text: string;
	try {
		const res = await fetcher(target.url, {
			headers,
			redirect: "manual",
			signal: AbortSignal.timeout(timeoutMs),
			...(target.insecure ? { tls: { rejectUnauthorized: false } } : {}),
		} as RequestInit);
		if (res.status >= 300 && res.status < 400)
			throw new EndpointError(`The endpoint redirects to ${res.headers.get("location") ?? "another address"}. Use that address.`);
		if (res.status === 401 || res.status === 403) throw new EndpointError(`The endpoint refused the sign in (HTTP ${res.status}).`);
		if (!res.ok) throw new EndpointError(`The endpoint answered HTTP ${res.status}.`);
		text = await readBody(res);
	} catch (err) {
		throw failure(err, timeoutMs);
	}
	return { exposition: parseExposition(text), durationMs: Math.round(performance.now() - start) };
}

/** Everything an endpoint serves, for picking what to keep. Timestamps of counters (`_created`) are left out. */
export async function discover(target: ScrapeTarget, fetcher: typeof fetch = fetch): Promise<Discovery> {
	const { exposition, durationMs } = await fetchExposition(target, fetcher);
	let room = MAX_FOUND;
	let dropped = exposition.dropped;
	const families: FoundFamily[] = [];
	for (const family of exposition.families) {
		const series: FoundSeries[] = [];
		for (const sample of family.samples) {
			if (sample.name.endsWith("_created")) continue;
			const key = seriesKey(sample.name, sample.labels);
			if (room <= 0 || key.length > MAX_KEY) {
				dropped++;
				continue;
			}
			room--;
			series.push({
				key,
				name: sample.name,
				labels: sample.labels,
				value: sample.value,
				kind: kindOf(family.type, sample.name),
			});
		}
		if (series.length > 0) families.push({ name: family.name, type: family.type, help: family.help, unit: family.unit, series });
	}
	return { families, dropped, durationMs };
}

/** The most new series one read reports, as an endpoint keeps no more than this anyway. */
export const MAX_NEW = 200;

/**
 * The values of the series asked for. A series the endpoint no longer serves is missing from the result. Series of the
 * metrics kept whole that were not asked for come back as found, so they can be kept from now on.
 */
export async function read(target: ScrapeTarget, keys: string[], fetcher: typeof fetch = fetch, metrics: string[] = []): Promise<Reading> {
	const { exposition, durationMs } = await fetchExposition(target, fetcher);
	const wanted = new Set(keys);
	const whole = new Set(metrics);
	const values: Record<string, number> = {};
	const found: NonNullable<Reading["found"]> = [];
	for (const family of exposition.families) {
		const keepAll = whole.has(family.name);
		for (const sample of family.samples) {
			const key = seriesKey(sample.name, sample.labels);
			if (wanted.has(key)) values[key] = sample.value;
			else if (keepAll && found.length < MAX_NEW && key.length <= MAX_KEY && !sample.name.endsWith("_created"))
				found.push({ key, name: sample.name, labels: sample.labels, value: sample.value, kind: kindOf(family.type, sample.name), help: family.help });
		}
	}
	return whole.size > 0 ? { values, found, durationMs } : { values, durationMs };
}
