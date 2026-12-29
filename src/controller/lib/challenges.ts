import { randomToken } from "./crypto.ts";

/** What a challenge was made for. One made for signing in cannot finish adding a passkey, and the other way around. */
export type ChallengeKind = "login" | "second" | "register";

const TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 10_000;
const pending = new Map<string, { kind: ChallengeKind; challenge: string; userId: number | null; expires: number }>();

/**
 * Keeps a WebAuthn challenge until the browser answers it, and returns the id the browser sends back with its answer.
 * Kept in memory like the notes between a form and its page: an answer only counts within minutes, and once.
 */
export function keepChallenge(kind: ChallengeKind, challenge: string, userId: number | null): string {
	if (pending.size >= MAX_ENTRIES) {
		const now = Date.now();
		for (const [key, entry] of pending) if (entry.expires < now) pending.delete(key);
		if (pending.size >= MAX_ENTRIES) pending.clear();
	}
	const id = randomToken(18);
	pending.set(id, { kind, challenge, userId, expires: Date.now() + TTL_MS });
	return id;
}

/** The challenge behind an id, once. Null when it is unknown, used, expired or was made for something else. */
export function takeChallenge(id: unknown, kind: ChallengeKind): { challenge: string; userId: number | null } | null {
	if (typeof id !== "string") return null;
	const entry = pending.get(id);
	if (!entry || entry.kind !== kind) return null;
	pending.delete(id);
	if (entry.expires < Date.now()) return null;
	return { challenge: entry.challenge, userId: entry.userId };
}
