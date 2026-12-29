import type { Clock } from "./display.ts";

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string | undefined, clock: Clock): Intl.DateTimeFormat {
	const key = `${timeZone ?? ""}|${clock}`;
	let found = formatters.get(key);
	if (!found) {
		const options: Intl.DateTimeFormatOptions = {
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: clock === "12h" ? "numeric" : "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: clock === "12h" ? "h12" : "h23",
		};
		try {
			found = new Intl.DateTimeFormat("en-CA", { ...options, timeZone });
		} catch {
			found = new Intl.DateTimeFormat("en-CA", options);
		}
		formatters.set(key, found);
	}
	return found;
}

export interface OutputTimeOptions {
	/** An IANA zone. The local zone when left out. */
	timeZone?: string;
	/** 24h by default, which also keeps the text sortable and parseable. */
	clock?: Clock;
	/** Leave out the seconds, like 2026-11-16 14:43. */
	seconds?: boolean;
}

/** A time like 2026-11-16 14:43:20, or 2026-11-16 2:43:20 PM on a 12 hour clock, in the given or local time zone. */
export function outputTime(date: Date, options: OutputTimeOptions = {}): string {
	const clock = options.clock ?? "24h";
	const parts: Record<string, string> = {};
	for (const part of formatter(options.timeZone, clock).formatToParts(date)) parts[part.type] = part.value;
	const time = `${parts.hour}:${parts.minute}${options.seconds === false ? "" : `:${parts.second}`}`;
	const period = clock === "12h" ? ` ${(parts.dayPeriod ?? "").replace(/\./g, "").toUpperCase()}` : "";
	return `${parts.year}-${parts.month}-${parts.day} ${time}${period}`;
}

/** The time zone this process uses, sent to browsers so logs and job output show the same clock. */
export function localTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * The moment a wall clock time such as 2026-11-16T14:43 names in a time zone, the local one when left out,
 * or null for text that is no such time. A time skipped when clocks go forward gives the moment an hour later.
 */
export function zonedTime(local: string, timeZone?: string): Date | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local.trim());
	if (!m) return null;
	const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
	if (Number.isNaN(wall) || Number(m[2]) > 12 || Number(m[3]) > 31 || Number(m[4]) > 23 || Number(m[5]) > 59) return null;
	/** What the clocks of the zone show at a moment, read as if it were UTC. */
	const shown = (at: number): number => {
		const parts: Record<string, number> = {};
		for (const part of formatter(timeZone, "24h").formatToParts(new Date(at))) parts[part.type] = Number(part.value);
		return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
	};
	let at = wall;
	for (let i = 0; i < 2; i++) at = wall - (shown(at) - at);
	return new Date(at);
}
