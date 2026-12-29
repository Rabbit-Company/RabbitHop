import { Database } from "bun:sqlite";

/**
 * Tables that hold the history behind charts. They are most of a database and the only part a restored controller
 * can do without: hosts fill them again within seconds.
 */
export const HISTORY_TABLES = ["metrics_raw", "metrics_1m", "metrics_1h", "om_raw", "om_1m", "om_1h", "ups_samples", "ups_samples_1h"];

/** Empties the history tables of a database file and gives the space back. */
export function dropHistory(file: string): void {
	const db = new Database(file);
	try {
		const existing = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
		for (const table of HISTORY_TABLES) if (existing.has(table)) db.exec(`DELETE FROM ${table}`);
		db.exec("VACUUM");
	} finally {
		db.close();
	}
}

/** Fails for a database file SQLite finds damaged, so a broken copy is never stored as a backup or put back by a restore. */
export function checkDatabase(file: string): void {
	const db = new Database(file, { readonly: true });
	try {
		const result = db.query("PRAGMA quick_check").all() as { quick_check: string }[];
		if (result.length !== 1 || result[0]!.quick_check !== "ok") throw new Error(`The database copy is damaged: ${result[0]?.quick_check ?? "no answer"}.`);
	} finally {
		db.close();
	}
}

/**
 * A copy made for a backup holds that backup as still running, because its own row is written before the copy is made.
 * Once the copy is restored from, the backup evidently finished, so it is listed and aged out like any other.
 */
export function settleOwnBackup(file: string, bytes: number, finishedAt: string): void {
	const db = new Database(file);
	try {
		if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'controller_backups'").get()) return;
		db.query("UPDATE controller_backups SET status = 'ok', bytes = ?, finished_at = ? WHERE status = 'running'").run(bytes, finishedAt);
	} finally {
		db.close();
	}
}

/**
 * Writes a consistent copy of a SQLite database to `out` through a connection of its own. The controller keeps
 * reading and writing meanwhile, which is why this runs in a process of its own: see `snapshot` in the entry point.
 */
export function snapshotSqlite(source: string, out: string, includeHistory: boolean): void {
	const db = new Database(source, { readwrite: true, create: false });
	try {
		db.exec("PRAGMA busy_timeout = 30000");
		db.query("VACUUM INTO ?").run(out);
	} finally {
		db.close();
	}
	if (!includeHistory) dropHistory(out);
	checkDatabase(out);
}
