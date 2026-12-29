import type { DestinationConfig } from "../../shared/protocol.ts";
import { openStore, type Store, type StoreWriter } from "./stores.ts";

/** A backup of the controller: its folder at a destination, and the files in it. Nothing else is written or deleted here. */
const SET = /^rabbithop-controller\/\d{8}-\d{6}-\d+$/;
const SET_FILE = /^rabbithop-controller\/\d{8}-\d{6}-\d+\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SESSION = /^[a-zA-Z0-9_-]{8,64}$/;

/** A controller that went away in the middle of a backup stops sending. Its share is unmounted after this long. */
const IDLE_MS = 10 * 60_000;
const MAX_SESSIONS = 4;

interface Session {
	store: Store;
	writers: Map<string, { writer: StoreWriter; size: number }>;
	timer: ReturnType<typeof setTimeout>;
	/** One call at a time, in the order they came, so the pieces of a file land in order. */
	queue: Promise<unknown>;
}

/**
 * Writes the controller's own backup to a destination for it. The controller rarely runs as root, so it cannot mount an
 * SMB share or an NFS export, and a folder on the controller's machine is lost with that machine. The agent can do both.
 * What arrives is encrypted with a key that never leaves the controller, so this host stores the backup without being
 * able to read it.
 */
export class RemoteStores {
	private readonly sessions = new Map<string, Session>();

	constructor(
		private readonly connect: (config: DestinationConfig) => Promise<Store> = openStore,
		private readonly idleMs = IDLE_MS,
	) {}

	get open(): number {
		return this.sessions.size;
	}

	private session(id: unknown): Session {
		const session = typeof id === "string" ? this.sessions.get(id) : undefined;
		if (!session) throw new Error("This backup is not open on the host any more. It waited too long for its next part.");
		clearTimeout(session.timer);
		session.timer = setTimeout(() => void this.close(id as string), this.idleMs);
		return session;
	}

	private queued<T>(session: Session, task: () => Promise<T>): Promise<T> {
		const result = session.queue.then(task, task);
		session.queue = result.catch(() => {});
		return result;
	}

	/** Opens the destination, which mounts a share, and keeps it open until the controller closes it or goes quiet. */
	async start(id: unknown, config: DestinationConfig): Promise<void> {
		if (typeof id !== "string" || !SESSION.test(id)) throw new Error("Bad session id.");
		if (this.sessions.has(id)) throw new Error("This session is already open.");
		if (this.sessions.size >= MAX_SESSIONS) throw new Error("Too many backups of the controller are open on this host.");
		const store = await this.connect(config);
		this.sessions.set(id, {
			store,
			writers: new Map(),
			timer: setTimeout(() => void this.close(id), this.idleMs),
			queue: Promise.resolve(),
		});
	}

	/** Adds a piece to a file of the backup. The file appears at the destination when its last piece is written. */
	async write(id: unknown, key: unknown, data: Uint8Array, done: boolean): Promise<{ size: number }> {
		const session = this.session(id);
		if (typeof key !== "string" || !SET_FILE.test(key)) throw new Error("This is not a file of a controller backup.");
		return this.queued(session, async () => {
			let open = session.writers.get(key);
			if (!open) {
				open = { writer: await session.store.writer(key), size: 0 };
				session.writers.set(key, open);
			}
			try {
				if (data.length > 0) await open.writer.write(data);
				open.size += data.length;
				if (done) await open.writer.end();
			} catch (err) {
				session.writers.delete(key);
				await open.writer.abort().catch(() => {});
				throw err;
			}
			if (done) session.writers.delete(key);
			return { size: open.size };
		});
	}

	/** Deletes the folder of one backup of the controller. */
	async remove(id: unknown, prefix: unknown): Promise<void> {
		const session = this.session(id);
		if (typeof prefix !== "string" || !SET.test(prefix)) throw new Error("This is not the folder of a controller backup.");
		return this.queued(session, async () => {
			for (const [key, open] of session.writers) {
				if (!key.startsWith(`${prefix}/`)) continue;
				session.writers.delete(key);
				await open.writer.abort().catch(() => {});
			}
			await session.store.remove(prefix);
		});
	}

	/** Drops files that were not finished and lets go of the destination, which unmounts a share. */
	async close(id: unknown): Promise<void> {
		const session = typeof id === "string" ? this.sessions.get(id) : undefined;
		if (!session) return;
		this.sessions.delete(id as string);
		clearTimeout(session.timer);
		await session.queue;
		for (const open of session.writers.values()) await open.writer.abort().catch(() => {});
		await session.store.close().catch(() => {});
	}

	async closeAll(): Promise<void> {
		for (const id of [...this.sessions.keys()]) await this.close(id);
	}
}
