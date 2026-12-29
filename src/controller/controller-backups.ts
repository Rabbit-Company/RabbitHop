import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encryptStream } from "../agent/backup/crypto.ts";
import { openStore, type Store } from "../agent/backup/stores.ts";
import type { DestinationConfig } from "../shared/protocol.ts";
import { APP_NAME, VERSION } from "../shared/version.ts";
import { keepSet } from "./backups.ts";
import { config } from "./config.ts";
import { audit } from "./db/audit.ts";
import { getDestination } from "./db/backups.ts";
import { getHost } from "./db/hosts.ts";
import { AgentStore, type AgentLink } from "./lib/agent-store.ts";
import {
	controllerBackupKey,
	createControllerBackup,
	finishControllerBackup,
	getControllerPlan,
	keptControllerBackups,
	markControllerBackupDeleted,
	setControllerBackupPath,
	setControllerNextRun,
	type ControllerBackup,
	type ControllerPlan,
} from "./db/controller-backups.ts";
import { isPostgres, sql, sqliteFile, withWriteLock } from "./db/index.ts";
import { ApiError, notFound } from "./lib/errors.ts";
import { logger } from "./lib/logger.ts";
import { nextRun } from "./lib/schedule.ts";
import { secretsKey } from "./lib/secrets.ts";
import { checkDatabase, dropHistory, HISTORY_TABLES } from "./lib/snapshot.ts";

/** The folder at a destination that holds the controller's backups, one folder per backup. */
export const CONTROLLER_FOLDER = "rabbithop-controller";
/** The files of one backup. The database is one of the two, by where the controller keeps its data. */
export const SET_FILES = {
	sqlite: "database.sqlite.gz.dmbak",
	postgres: "database.pgdump.dmbak",
	key: "secret.key.dmbak",
	manifest: "manifest.json",
	readme: "README.txt",
};
/** The live topic that says a controller backup started, ended or was deleted. */
export const CONTROLLER_BACKUP_TOPIC = "controllerbackup";

const TEMP_PREFIX = ".rabbithop-backup-";
const gzip = () => new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;

type User = { id: number | null; ip: string | null };
/** Where a backup goes. The destination's own key is left out on purpose: see `controllerBackupKey`. */
type Target = { name: string; config: DestinationConfig; hostId: number | null };

/** Whether this controller may mount a share itself, which only root may. The script's service and the Docker image do not run as root. */
export const canMount = (): boolean => process.getuid?.() === 0;

export const CANNOT_MOUNT =
	"The controller does not run as root, so it cannot mount an SMB share or an NFS export itself. Choose a host that sends the backup on the Controller backup page.";

function stamp(d: Date): string {
	return d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

/** The command that starts this program once more, for a job that would otherwise hold up everything else. */
export function selfCommand(args: string[]): string[] {
	const compiled = Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/");
	return compiled ? [process.execPath, ...args] : [process.execPath, join(import.meta.dir, "index.ts"), ...args];
}

/** Where copies are made before they are sent: beside the database, so a copy never lands in memory backed /tmp. */
function workFolder(): string {
	return sqliteFile !== null && sqliteFile !== ":memory:" ? dirname(sqliteFile) : tmpdir();
}

/** Encrypts a stream into the store and returns the bytes stored. */
async function send(store: Store, key: string, source: ReadableStream<Uint8Array>, encryptionKey: string): Promise<number> {
	const writer = await store.writer(key);
	let size = 0;
	try {
		const reader = source.pipeThrough(encryptStream(encryptionKey)).getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			await writer.write(value);
		}
		await writer.end();
	} catch (err) {
		await writer.abort().catch(() => {});
		throw err;
	}
	return size;
}

const text = (value: string): ReadableStream<Uint8Array> => new Response(value).body as ReadableStream<Uint8Array>;

/**
 * A consistent copy of the SQLite database in `out`. A database in a file is copied by a second process over a
 * connection of its own, so a large one does not stop the controller from answering while it is read.
 */
async function copySqlite(out: string, includeMetrics: boolean): Promise<void> {
	if (sqliteFile === ":memory:") {
		await withWriteLock(() => sql.unsafe(`VACUUM INTO '${out.replaceAll("'", "''")}'`));
		if (!includeMetrics) dropHistory(out);
		checkDatabase(out);
		return;
	}
	const child = Bun.spawn(selfCommand(["snapshot", sqliteFile!, out, includeMetrics ? "history" : "no-history"]), {
		stdout: "ignore",
		stderr: "pipe",
		stdin: "ignore",
	});
	const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (code !== 0) throw new Error(errors.trim().split("\n").pop() || `Copying the database failed with exit code ${code}.`);
}

export interface Dump {
	stream: ReadableStream<Uint8Array>;
	/** Resolves when pg_dump ended well, and throws what it printed when it did not. */
	finish(): Promise<void>;
	/** Ends a pg_dump whose output nobody reads any more, so it does not wait forever with a transaction open. */
	stop(): void;
}

/** A dump of the PostgreSQL database in the custom format of pg_dump, which pg_restore reads. */
export function dumpPostgres(includeMetrics: boolean, databaseUrl = config.database.url, command = "pg_dump"): Dump {
	if (!command.includes("/") && !Bun.which(command)) {
		throw new Error(
			"pg_dump is not installed where the controller runs. Install the PostgreSQL client tools of your server's version, or back the database up with your own tooling.",
		);
	}
	const url = new URL(databaseUrl);
	const password = decodeURIComponent(url.password);
	// The password goes through the environment, where other accounts on the machine cannot read it off the process list.
	url.password = "";
	const skip = includeMetrics ? [] : HISTORY_TABLES.map((table) => `--exclude-table-data=${table}`);
	const child = Bun.spawn([command, "--format=custom", "--no-owner", "--no-privileges", ...skip, `--dbname=${url.href}`], {
		env: { ...process.env, ...(password ? { PGPASSWORD: password } : {}) },
		stdout: "pipe",
		stderr: "pipe",
		stdin: "ignore",
	});
	const errors = new Response(child.stderr).text().catch(() => "");
	// This settles to what went wrong and never rejects. pg_dump can fail long before anyone waits for it, and a
	// rejection without a handler ends the whole controller.
	const failure = child.exited.then(async (code) => (code === 0 ? null : (await errors).trim().split("\n").pop() || `pg_dump failed with exit code ${code}.`));
	return {
		stream: child.stdout as ReadableStream<Uint8Array>,
		finish: async () => {
			const message = await failure;
			if (message !== null) throw new Error(message);
		},
		stop: () => {
			try {
				child.kill();
			} catch {
				// It ended on its own.
			}
		},
	};
}

/** Stores a dump, and counts it as stored only when pg_dump ended well: a dump cut short uploads without an error of its own. */
export async function storeDump(store: Store, key: string, dump: Dump, encryptionKey: string): Promise<number> {
	try {
		const size = await send(store, key, dump.stream, encryptionKey);
		await dump.finish();
		return size;
	} catch (err) {
		dump.stop();
		throw err;
	}
}

function readme(database: string): string {
	return [
		`This folder is a backup of a ${APP_NAME} controller: its database and the key that reads the secrets in it.`,
		"",
		`The files ending in .dmbak are encrypted with the recovery key of the controller backup, which ${APP_NAME} shows on its`,
		"Controller backup page. It is not the key of a backup destination. Without it nothing here can be read.",
		"",
		"To restore, download this folder to the machine of the new controller, stop the controller there and run:",
		"",
		"    rabbithop-controller restore --key <recovery key> --from <this folder>",
		"",
		database === "postgres"
			? "It writes the secrets key back and unpacks a dump of the PostgreSQL database, with the pg_restore command to load it."
			: "It writes the database and the secrets key back where the controller reads them. Then start the controller.",
		"",
	].join("\n");
}

/** Backs up the controller itself: its database and its secrets key, encrypted, to a backup destination. */
export class ControllerBackups {
	onFinished: ((run: { backupId: number; ok: boolean; error: string | null }) => void) | null = null;
	private current: { id: number; done: Promise<void> } | null = null;
	private starting = false;

	constructor(
		private readonly publish: (topic: string, data: string) => void = () => {},
		/** The way to the agents, for a backup that is sent through a host. */
		private readonly hub: AgentLink | null = null,
	) {}

	/**
	 * Opens the destination, through a host when one was chosen. The controller itself only reaches S3 storage and a folder
	 * of its own machine in most installs: a share has to be mounted, and neither the service nor the Docker image runs as root.
	 */
	private async open(destination: Target): Promise<Store> {
		if (destination.hostId !== null) {
			const host = await getHost(destination.hostId);
			if (!host || !this.hub) throw new Error("The host this backup is sent through is gone. Choose another on the Controller backup page.");
			return AgentStore.open(this.hub, host, destination.config);
		}
		if (!canMount() && (destination.config.kind === "smb" || destination.config.kind === "nfs")) throw new Error(CANNOT_MOUNT);
		return openStore(destination.config);
	}

	/** The backup that is running, if one is. */
	get runningId(): number | null {
		return this.current?.id ?? null;
	}

	get busy(): boolean {
		return this.starting || this.current !== null;
	}

	/** Resolves when no backup is running. */
	async wait(): Promise<void> {
		while (this.current) await this.current.done;
	}

	private changed(): void {
		this.publish(CONTROLLER_BACKUP_TOPIC, JSON.stringify({ type: "changed", topic: CONTROLLER_BACKUP_TOPIC }));
	}

	/** Removes copies a controller that was stopped in the middle of a backup left beside the database. */
	async cleanUp(): Promise<void> {
		const folder = workFolder();
		for (const name of await readdir(folder).catch(() => [] as string[])) {
			if (name.startsWith(TEMP_PREFIX)) await rm(join(folder, name), { recursive: true, force: true }).catch(() => {});
		}
	}

	async start(
		input: { destinationId: number; hostId?: number | null; includeMetrics: boolean; trigger: "schedule" | "manual"; plan?: ControllerPlan | null },
		user: User,
	): Promise<number> {
		if (this.busy) throw new ApiError(409, "busy", "A backup of the controller is already running.");
		this.starting = true;
		try {
			const destination = await getDestination(input.destinationId);
			if (!destination) throw notFound("This destination does not exist.");
			const id = await createControllerBackup({
				destinationId: destination.id,
				hostId: input.hostId ?? null,
				trigger: input.trigger,
				includeMetrics: input.includeMetrics,
				userId: user.id,
			});
			const setPath = `${CONTROLLER_FOLDER}/${stamp(new Date())}-${id}`;
			await setControllerBackupPath(id, setPath);
			await audit({ userId: user.id, action: "controller.backup", target: destination.name, ip: user.ip });
			const target = { name: destination.name, config: destination.config, hostId: input.hostId ?? null };
			const done = this.run(id, target, setPath, input.includeMetrics, input.plan ?? null).finally(() => {
				this.current = null;
				this.changed();
			});
			this.current = { id, done };
			this.changed();
			return id;
		} finally {
			this.starting = false;
		}
	}

	private async run(id: number, destination: Target, setPath: string, includeMetrics: boolean, plan: ControllerPlan | null): Promise<void> {
		let error: string | null = null;
		let bytes = 0;
		try {
			bytes = await this.write(destination, setPath, includeMetrics);
		} catch (err) {
			error = (err as Error).message || "The backup failed.";
		}
		try {
			await finishControllerBackup(id, error === null ? "ok" : "failed", error ?? "", bytes);
			if (error === null && plan) await this.prune(plan).catch((err: Error) => logger.warn(`Removing old controller backups failed: ${err.message}`));
		} catch (err) {
			logger.error(`Recording the controller backup failed: ${(err as Error).message}`);
		}
		if (error !== null) logger.warn(`The backup of the controller to ${destination.name} failed: ${error}`);
		this.onFinished?.({ backupId: id, ok: error === null, error });
	}

	/** Writes one backup into its folder at the destination and returns its size there. A backup that fails leaves no folder behind. */
	private async write(destination: Target, setPath: string, includeMetrics: boolean): Promise<number> {
		const { key } = await controllerBackupKey();
		const store = await this.open(destination);
		const work = await mkdtemp(join(workFolder(), TEMP_PREFIX));
		try {
			const database = isPostgres ? "postgres" : "sqlite";
			const files: { name: string; bytes: number }[] = [];
			if (isPostgres) {
				// The custom format of pg_dump is compressed already.
				const size = await storeDump(store, `${setPath}/${SET_FILES.postgres}`, dumpPostgres(includeMetrics), key);
				files.push({ name: SET_FILES.postgres, bytes: size });
			} else {
				const copy = join(work, "controller.sqlite");
				await copySqlite(copy, includeMetrics);
				const source = Bun.file(copy).stream() as ReadableStream<Uint8Array>;
				files.push({ name: SET_FILES.sqlite, bytes: await send(store, `${setPath}/${SET_FILES.sqlite}`, source.pipeThrough(gzip()), key) });
			}
			files.push({ name: SET_FILES.key, bytes: await send(store, `${setPath}/${SET_FILES.key}`, text(`${secretsKey()}\n`), key) });
			const manifest = { format: 1, app: APP_NAME, version: VERSION, createdAt: new Date().toISOString(), database, includesMetrics: includeMetrics, files };
			await store.put(`${setPath}/${SET_FILES.readme}`, new TextEncoder().encode(readme(database)));
			// The manifest goes last: a folder with one is a backup that was written whole.
			await store.put(`${setPath}/${SET_FILES.manifest}`, new TextEncoder().encode(`${JSON.stringify(manifest, null, "\t")}\n`));
			return files.reduce((sum, file) => sum + file.bytes, 0);
		} catch (err) {
			await store.remove(setPath).catch(() => {});
			throw err;
		} finally {
			await rm(work, { recursive: true, force: true }).catch(() => {});
			await store.close().catch(() => {});
		}
	}

	/** Deletes a backup's folder at its destination. */
	async remove(backup: ControllerBackup, user: User): Promise<void> {
		if (backup.status === "running") throw new ApiError(409, "busy", "This backup is still running.");
		const destination = await getDestination(backup.destinationId);
		// The folder name comes from the database. This keeps a damaged row from naming anything but a backup of the controller.
		if (destination && backup.deletedAt === null && /^rabbithop-controller\/\d{8}-\d{6}-\d+$/.test(backup.setPath)) {
			const store = await this.open({ name: destination.name, config: destination.config, hostId: backup.hostId });
			try {
				await store.remove(backup.setPath);
			} finally {
				await store.close().catch(() => {});
			}
		}
		await markControllerBackupDeleted(backup.id);
		await audit({ userId: user.id, action: "controller.backup.remove", target: backup.setPath, ip: user.ip });
		this.changed();
	}

	/** Deletes the backups retention no longer keeps. Only complete backups at the plan's destination count. */
	async prune(plan: ControllerPlan): Promise<number> {
		const list = await keptControllerBackups(plan.destinationId);
		const keep = keepSet(list, { daily: plan.keepDaily, weekly: plan.keepWeekly, monthly: plan.keepMonthly });
		let removed = 0;
		for (const backup of list) {
			if (keep.has(backup.id)) continue;
			await this.remove(backup, { id: null, ip: null });
			removed++;
		}
		return removed;
	}

	/** Starts the scheduled backup when it is due. One that cannot start now is tried again on the next tick. */
	async tick(now = new Date()): Promise<boolean> {
		const plan = await getControllerPlan();
		if (!plan || !plan.enabled || !plan.nextRunAt || Date.parse(plan.nextRunAt) > now.getTime() || this.busy) return false;
		await setControllerNextRun(nextRun(plan.schedule, now));
		try {
			await this.start(
				{ destinationId: plan.destinationId, hostId: plan.hostId, includeMetrics: plan.includeMetrics, trigger: "schedule", plan },
				{ id: null, ip: null },
			);
			return true;
		} catch (err) {
			logger.warn(`The scheduled backup of the controller did not start: ${(err as Error).message}`);
			return false;
		}
	}
}
