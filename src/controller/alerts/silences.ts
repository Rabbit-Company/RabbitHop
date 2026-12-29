import type { Silence } from "../db/alerts.ts";
import type { RuleId } from "./rules.ts";

/** How long a silence may last, a year, so a forgotten one cannot hide a host for good. */
export const MAX_SILENCE_MINUTES = 366 * 24 * 60;

/** The durations the form offers, in minutes. */
export const SILENCE_DURATIONS: [number, string][] = [
	[15, "15 minutes"],
	[30, "30 minutes"],
	[60, "1 hour"],
	[120, "2 hours"],
	[240, "4 hours"],
	[480, "8 hours"],
	[1440, "1 day"],
	[4320, "3 days"],
	[10_080, "7 days"],
	[43_200, "30 days"],
];

/** How long "Host offline" stays quiet after a reboot started from here. A host that is not back by then is reported. */
export const REBOOT_SILENCE_MINUTES = 10;

export function matchesSilence(s: Silence, alert: { rule: RuleId; hostId: number | null; target: string }): boolean {
	if (s.hostId !== null && s.hostId !== alert.hostId) return false;
	if (s.rule !== null && s.rule !== alert.rule) return false;
	return s.target === null || s.target === alert.target;
}

/** The silence that keeps an alert quiet at `now`, the one that lasts longest when several do, or null. */
export function silenceFor(silences: readonly Silence[], alert: { rule: RuleId; hostId: number | null; target: string }, now = Date.now()): Silence | null {
	let found: Silence | null = null;
	for (const s of silences) {
		if (Date.parse(s.startsAt) > now || Date.parse(s.endsAt) <= now || !matchesSilence(s, alert)) continue;
		if (!found || Date.parse(s.endsAt) > Date.parse(found.endsAt)) found = s;
	}
	return found;
}
