import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BackupIntegrityError, decryptStream } from "../agent/backup/crypto.ts";
import { SET_FILES } from "./controller-backups.ts";
import { checkDatabase, settleOwnBackup } from "./lib/snapshot.ts";

const gunzip = () => new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;

export class RestoreError extends Error {}

export interface RestoreInput {
	/** The folder of one backup, downloaded from the destination. */
	from: string;
	/** The recovery key of the controller backup, as its page shows it. */
	key: string;
	/** Where the controller keeps its SQLite database, or null when it is set up for PostgreSQL. */
	sqliteFile: string | null;
	/** Where the controller reads its secrets key. */
	keyFile: string;
	/** SECRETS_KEY from the environment, which wins over the key file when set. */
	envKey: string;
	/** Where a PostgreSQL dump is unpacked to. */
	dumpFile: string;
	/** Replace a database and key that are already there. */
	force: boolean;
}

/** The unit the install script sets up. Its settings say where that controller keeps its data. */
export const SERVICE_UNIT = "/etc/systemd/system/rabbithop-controller.service";

/** KEY=VALUE pairs of one line, as systemd and env files write them: bare, or in double quotes when they hold spaces. */
function assignments(line: string): [string, string][] {
	const found: [string, string][] = [];
	for (const match of line.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)=([^"]*)"|([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|(\S*))/g)) {
		found.push(match[1] !== undefined ? [match[1], match[2] ?? ""] : [match[3]!, match[4] ?? match[5] ?? match[6] ?? ""]);
	}
	return found;
}

/** The environment a controller installed as a service runs with: the unit's own lines, then its environment file. Null without a unit. */
export function serviceEnvironment(unit: string): Record<string, string> | null {
	if (!existsSync(unit)) return null;
	const env: Record<string, string> = {};
	const files: string[] = [];
	for (const line of readFileSync(unit, "utf8").split("\n")) {
		const environment = /^\s*Environment=(.*)$/.exec(line);
		if (environment) for (const [key, value] of assignments(environment[1]!)) env[key] = value;
		const file = /^\s*EnvironmentFile=-?(\S+)\s*$/.exec(line);
		if (file) files.push(file[1]!);
	}
	for (const file of files) {
		if (!existsSync(file)) continue;
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			throw new RestoreError(`${file} cannot be read. Run the restore as root: the settings of the service say where its data is.`);
		}
		for (const line of text.split("\n")) if (!/^\s*[#;]/.test(line)) for (const [key, value] of assignments(line)) env[key] = value;
	}
	return env;
}

export interface RestoreTargets {
	sqliteFile: string | null;
	keyFile: string;
	envKey: string;
	/** Set when the paths came from the service the install script set up, and from which unit. */
	service: string | null;
}

/**
 * Where a restore puts things: what the command line names, else what this shell's environment says, else the settings
 * of the installed service, else the defaults of a controller started by hand. The service matters most: its paths are
 * set in the unit, not in the shell of whoever runs the restore.
 */
export function restoreTargets(options: { database?: string; keyFile?: string }, env: Record<string, string | undefined>, unit = SERVICE_UNIT): RestoreTargets {
	const service = env.DATABASE_URL === undefined && env.SECRETS_KEY_FILE === undefined ? serviceEnvironment(unit) : null;
	const url = options.database
		? /^[a-z]+:\/\//i.test(options.database)
			? options.database
			: `sqlite://${options.database}`
		: (env.DATABASE_URL ?? service?.DATABASE_URL ?? "sqlite://./data/controller.sqlite");
	const keyFile = options.keyFile ?? env.SECRETS_KEY_FILE ?? service?.SECRETS_KEY_FILE ?? "./data/secret.key";
	const used = service !== null && ((!options.database && service.DATABASE_URL !== undefined) || (!options.keyFile && service.SECRETS_KEY_FILE !== undefined));
	return {
		sqliteFile: /^postgres(ql)?:/i.test(url) ? null : url.replace(/^(sqlite|file):\/\//i, ""),
		keyFile,
		envKey: env.SECRETS_KEY ?? service?.SECRETS_KEY ?? "",
		service: used ? unit : null,
	};
}

/**
 * Gives a restored file to whoever owns the folder it is in. Root restores for a service that runs as a user of its
 * own, and that user has to read the key and write the database.
 */
function handOver(file: string): void {
	if (process.getuid?.() !== 0) return;
	const owner = statSync(dirname(file));
	if (owner.uid !== 0 || owner.gid !== 0) chownSync(file, owner.uid, owner.gid);
}

/** When the backup in a folder was made, from its manifest, or now when the folder has none. */
function madeAt(folder: string): string {
	try {
		const at = Date.parse(JSON.parse(readFileSync(join(folder, SET_FILES.manifest), "utf8")).createdAt);
		if (Number.isFinite(at)) return new Date(at).toISOString();
	} catch {
		// A folder without a manifest still restores.
	}
	return new Date().toISOString();
}

function decrypted(file: string, key: string): ReadableStream<Uint8Array> {
	return (Bun.file(file).stream() as ReadableStream<Uint8Array>).pipeThrough(decryptStream(key));
}

async function opened<T>(read: () => Promise<T>): Promise<T> {
	try {
		return await read();
	} catch (err) {
		if (err instanceof BackupIntegrityError)
			throw new RestoreError(
				"The recovery key does not open this backup, or the backup is damaged. It takes the key of the controller backup, not of a destination.",
			);
		throw err;
	}
}

/**
 * Puts a controller backup back: the database and the secrets key, where a controller on this machine reads them.
 * Nothing is written before every check passed, and the database is replaced in one step. Returns what was done, to print.
 */
export async function restoreControllerBackup(input: RestoreInput): Promise<string[]> {
	const from = resolve(input.from);
	const file = (name: string) => join(from, name);
	const sqliteBackup = existsSync(file(SET_FILES.sqlite));
	const postgresBackup = existsSync(file(SET_FILES.postgres));
	if (!existsSync(file(SET_FILES.key)) || (!sqliteBackup && !postgresBackup)) {
		throw new RestoreError(`${from} is not a controller backup. One holds ${SET_FILES.key} and ${SET_FILES.sqlite} or ${SET_FILES.postgres}.`);
	}
	if (Buffer.from(input.key, "base64url").length !== 32) throw new RestoreError("A recovery key is 43 letters, digits, dashes and underscores.");

	const secret = (await opened(() => new Response(decrypted(file(SET_FILES.key), input.key)).text())).trim();
	if (Buffer.from(secret, "base64url").length !== 32) throw new RestoreError("The secrets key in this backup is not a key.");

	const done: string[] = [];
	const keyFile = resolve(input.keyFile);
	const present = existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "";
	if (present !== "" && present !== secret && !input.force) {
		throw new RestoreError(`${keyFile} holds a different key, of a controller that was set up here. Pass --force to replace it and its database.`);
	}

	if (sqliteBackup) {
		if (input.sqliteFile === null) {
			throw new RestoreError("This backup holds a SQLite database and DATABASE_URL points at PostgreSQL. Point it at a SQLite file to restore.");
		}
		if (input.sqliteFile === ":memory:") throw new RestoreError("DATABASE_URL names a database in memory. Point it at a file to restore.");
		const target = resolve(input.sqliteFile);
		if (existsSync(target) && statSync(target).size > 0 && !input.force) {
			throw new RestoreError(`${target} already holds a database. Stop the controller and pass --force to replace it.`);
		}
		mkdirSync(dirname(target), { recursive: true });
		const copy = `${target}.restoring`;
		try {
			// The database holds every secret there is, so nobody but its owner gets to read it, from the first byte on.
			writeFileSync(copy, "", { mode: 0o600 });
			await opened(() => Bun.write(copy, new Response(decrypted(file(SET_FILES.sqlite), input.key).pipeThrough(gunzip()))));
			chmodSync(copy, 0o600);
			checkDatabase(copy);
			settleOwnBackup(copy, statSync(file(SET_FILES.sqlite)).size + statSync(file(SET_FILES.key)).size, madeAt(from));
			for (const suffix of ["-wal", "-shm"]) rmSync(`${copy}${suffix}`, { force: true });
			handOver(copy);
			// What an earlier database left in its write ahead log must not be replayed into this one.
			for (const suffix of ["-wal", "-shm"]) rmSync(`${target}${suffix}`, { force: true });
			renameSync(copy, target);
		} finally {
			rmSync(copy, { force: true });
		}
		done.push(`Restored the database to ${target}.`);
	} else {
		const target = resolve(input.dumpFile);
		mkdirSync(dirname(target), { recursive: true });
		// The dump is the whole database in the clear, password hashes and authenticator secrets included.
		writeFileSync(target, "", { mode: 0o600 });
		await opened(() => Bun.write(target, new Response(decrypted(file(SET_FILES.postgres), input.key))));
		chmodSync(target, 0o600);
		done.push(`Unpacked the PostgreSQL dump to ${target}. Load it into an empty database with:`);
		done.push(`  pg_restore --no-owner --dbname "$DATABASE_URL" ${target}`);
		done.push(`Delete ${target} once it is loaded. It holds the whole database unencrypted.`);
	}

	mkdirSync(dirname(keyFile), { recursive: true });
	writeFileSync(keyFile, `${secret}\n`, { mode: 0o600 });
	chmodSync(keyFile, 0o600);
	handOver(keyFile);
	done.push(`Restored the secrets key to ${keyFile}.`);
	if (input.envKey !== "" && input.envKey !== secret) {
		done.push(`SECRETS_KEY is set to a different key and wins over the key file. Remove it, or set it to the contents of ${keyFile}.`);
	}
	done.push(sqliteBackup ? "Start the controller. Hosts connect again on their own." : "Then start the controller. Hosts connect again on their own.");
	return done;
}
