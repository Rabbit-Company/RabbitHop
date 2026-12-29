import { generateKey } from "../../agent/backup/crypto.ts";
import { decrypt, encrypt } from "../lib/secrets.ts";
import { iso, sql, timestamp } from "./index.ts";
import type { JobStatus } from "./backups.ts";

/**
 * The key that encrypts backups of the controller, made the first time it is asked for. It is not the key of a
 * destination: those are sent to the agents that back up to them, and a backup that holds every secret of every host
 * must not open with a key a single host knows. This one never leaves the controller.
 */
export async function controllerBackupKey(): Promise<{ key: string; created: boolean }> {
	const read = async () => (await sql`SELECT key_secret FROM controller_backup_key WHERE id = 1`)[0];
	const existing = await read();
	if (existing) return { key: decrypt(existing.key_secret), created: false };
	const key = generateKey();
	await sql`INSERT INTO controller_backup_key (id, key_secret) VALUES (1, ${encrypt(key)}) ON CONFLICT (id) DO NOTHING`;
	const stored = decrypt((await read()).key_secret);
	return { key: stored, created: stored === key };
}

/** When and where the controller backs itself up. There is one, or none. */
export interface ControllerPlan {
	destinationId: number;
	/** The host whose agent writes the backup to the destination, or null when the controller does so itself. */
	hostId: number | null;
	schedule: string;
	keepDaily: number;
	keepWeekly: number;
	keepMonthly: number;
	/** Whether the history behind the charts goes along. It is most of the database and the only part a restore can do without. */
	includeMetrics: boolean;
	enabled: boolean;
	nextRunAt: string | null;
}

export interface ControllerBackup {
	id: number;
	destinationId: number;
	/** The host this backup was sent through, which is also the one that can delete it. */
	hostId: number | null;
	/** The folder of this backup at the destination. */
	setPath: string;
	status: JobStatus;
	trigger: "schedule" | "manual";
	includeMetrics: boolean;
	bytes: number;
	/** What went wrong, for a backup that failed. */
	output: string;
	username: string | null;
	startedAt: string;
	finishedAt: string | null;
	deletedAt: string | null;
}

function toPlan(r: any): ControllerPlan {
	return {
		destinationId: Number(r.destination_id),
		hostId: r.host_id === null || r.host_id === undefined ? null : Number(r.host_id),
		schedule: r.schedule,
		keepDaily: Number(r.keep_daily),
		keepWeekly: Number(r.keep_weekly),
		keepMonthly: Number(r.keep_monthly),
		includeMetrics: Number(r.include_metrics) === 1,
		enabled: Number(r.enabled) === 1,
		nextRunAt: r.next_run_at ? iso(r.next_run_at) : null,
	};
}

export async function getControllerPlan(): Promise<ControllerPlan | null> {
	const [r] = await sql`
		SELECT destination_id, host_id, schedule, keep_daily, keep_weekly, keep_monthly, include_metrics, enabled, next_run_at FROM controller_backup_plan WHERE id = 1`;
	return r ? toPlan(r) : null;
}

export async function saveControllerPlan(plan: ControllerPlan): Promise<void> {
	const next = plan.nextRunAt ? timestamp(new Date(plan.nextRunAt)) : null;
	await sql`
		INSERT INTO controller_backup_plan (id, destination_id, host_id, schedule, keep_daily, keep_weekly, keep_monthly, include_metrics, enabled, next_run_at)
		VALUES (1, ${plan.destinationId}, ${plan.hostId}, ${plan.schedule}, ${plan.keepDaily}, ${plan.keepWeekly}, ${plan.keepMonthly}, ${plan.includeMetrics ? 1 : 0}, ${plan.enabled ? 1 : 0}, ${next})
		ON CONFLICT (id) DO UPDATE SET destination_id = excluded.destination_id, host_id = excluded.host_id, schedule = excluded.schedule, keep_daily = excluded.keep_daily,
			keep_weekly = excluded.keep_weekly, keep_monthly = excluded.keep_monthly, include_metrics = excluded.include_metrics, enabled = excluded.enabled,
			next_run_at = excluded.next_run_at`;
}

export async function setControllerNextRun(at: Date | null): Promise<void> {
	await sql`UPDATE controller_backup_plan SET next_run_at = ${at ? timestamp(at) : null} WHERE id = 1`;
}

function toBackup(r: any): ControllerBackup {
	return {
		id: Number(r.id),
		destinationId: Number(r.destination_id),
		hostId: r.host_id === null || r.host_id === undefined ? null : Number(r.host_id),
		setPath: r.set_path,
		status: r.status,
		trigger: r.trigger,
		includeMetrics: Number(r.include_metrics) === 1,
		bytes: Number(r.bytes),
		output: r.output ?? "",
		username: r.username ?? null,
		startedAt: iso(r.started_at),
		finishedAt: r.finished_at ? iso(r.finished_at) : null,
		deletedAt: r.deleted_at ? iso(r.deleted_at) : null,
	};
}

const columns = () =>
	sql`b.id, b.destination_id, b.host_id, b.set_path, b.status, b.trigger, b.include_metrics, b.bytes, b.output, u.username, b.started_at, b.finished_at, b.deleted_at`;

export async function createControllerBackup(input: {
	destinationId: number;
	hostId: number | null;
	trigger: "schedule" | "manual";
	includeMetrics: boolean;
	userId: number | null;
}): Promise<number> {
	const [r] = await sql`
		INSERT INTO controller_backups (destination_id, host_id, set_path, status, trigger, include_metrics, user_id)
		VALUES (${input.destinationId}, ${input.hostId}, '', 'running', ${input.trigger}, ${input.includeMetrics ? 1 : 0}, ${input.userId})
		RETURNING id`;
	return Number(r.id);
}

/** The folder is named after the backup's own number, so it is known only once the row exists. */
export async function setControllerBackupPath(id: number, setPath: string): Promise<void> {
	await sql`UPDATE controller_backups SET set_path = ${setPath} WHERE id = ${id}`;
}

export async function finishControllerBackup(id: number, status: Exclude<JobStatus, "running">, output: string, bytes = 0): Promise<void> {
	await sql`UPDATE controller_backups SET status = ${status}, output = ${output}, bytes = ${bytes}, finished_at = ${timestamp(new Date())} WHERE id = ${id}`;
}

export async function markControllerBackupDeleted(id: number): Promise<void> {
	await sql`UPDATE controller_backups SET deleted_at = ${timestamp(new Date())} WHERE id = ${id}`;
}

export async function getControllerBackup(id: number): Promise<ControllerBackup | null> {
	const [r] = await sql`SELECT ${columns()} FROM controller_backups b LEFT JOIN users u ON u.id = b.user_id WHERE b.id = ${id}`;
	return r ? toBackup(r) : null;
}

/** The newest first, without the ones already deleted from their destination. */
export async function listControllerBackups(limit = 50): Promise<ControllerBackup[]> {
	const rows = await sql`
		SELECT ${columns()} FROM controller_backups b LEFT JOIN users u ON u.id = b.user_id
		WHERE b.deleted_at IS NULL ORDER BY b.id DESC LIMIT ${limit}`;
	return rows.map(toBackup);
}

/** Complete backups at one destination, the ones retention chooses between. */
export async function keptControllerBackups(destinationId: number): Promise<ControllerBackup[]> {
	const rows = await sql`
		SELECT ${columns()} FROM controller_backups b LEFT JOIN users u ON u.id = b.user_id
		WHERE b.destination_id = ${destinationId} AND b.status = 'ok' AND b.deleted_at IS NULL ORDER BY b.id DESC`;
	return rows.map(toBackup);
}

/** A backup that was running when the controller stopped did not finish. */
export async function interruptRunningControllerBackups(): Promise<number> {
	const rows = await sql`UPDATE controller_backups SET status = 'interrupted', finished_at = ${timestamp(new Date())} WHERE status = 'running' RETURNING id`;
	return rows.length;
}
