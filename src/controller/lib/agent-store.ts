import type { Store, StoreWriter } from "../../agent/backup/stores.ts";
import { MAX_CHUNK_BYTES } from "../../shared/files.ts";
import type { DestinationConfig } from "../../shared/protocol.ts";
import { AgentOffline, type Hub } from "../hub.ts";
import { randomToken } from "./crypto.ts";

/** What of the hub a backup sent through a host needs. */
export type AgentLink = Pick<Hub, "request">;

/** Mounting a share and finishing a large upload both take their time. */
const OPEN_TIMEOUT_MS = 2 * 60_000;
const PIECE_TIMEOUT_MS = 2 * 60_000;
const END_TIMEOUT_MS = 10 * 60_000;

/** Says what a failed call to the host means for the backup, in place of the bare error of the connection. */
function explained(err: unknown, host: string): Error {
	if (err instanceof AgentOffline) return new Error(`${host} is not connected, and the backup of the controller is sent through it.`);
	const message = (err as Error).message ?? "";
	if (/^Unknown method store\./.test(message)) {
		return new Error(`The agent on ${host} is too old to send the controller's backup. Update it to 1.7.0 or newer.`);
	}
	return err as Error;
}

/**
 * A backup destination reached through the agent of a host. The host mounts the share or holds the folder, and gets only
 * what is already encrypted. It writes and deletes backups of the controller and nothing else, so the rest of a Store is
 * not offered.
 */
export class AgentStore implements Store {
	private constructor(
		private readonly hub: AgentLink,
		private readonly hostId: number,
		private readonly host: string,
		private readonly session: string,
	) {}

	static async open(hub: AgentLink, host: { id: number; name: string }, destination: DestinationConfig): Promise<AgentStore> {
		const session = randomToken(12);
		try {
			await hub.request(host.id, "store.open", { session, destination }, OPEN_TIMEOUT_MS);
		} catch (err) {
			throw explained(err, host.name);
		}
		return new AgentStore(hub, host.id, host.name, session);
	}

	private async piece(key: string, data: Uint8Array, done: boolean): Promise<void> {
		try {
			await this.hub.request(
				this.hostId,
				"store.write",
				{ session: this.session, key, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"), done },
				done ? END_TIMEOUT_MS : PIECE_TIMEOUT_MS,
			);
		} catch (err) {
			throw explained(err, this.host);
		}
	}

	async writer(key: string): Promise<StoreWriter> {
		let pending: Uint8Array[] = [];
		let size = 0;
		const flush = async (done: boolean) => {
			const all = Buffer.concat(pending);
			pending = [];
			size = 0;
			let at = 0;
			// Whole pieces go as they fill. The rest waits for more, or goes with the end of the file.
			while (all.length - at > MAX_CHUNK_BYTES) {
				await this.piece(key, all.subarray(at, at + MAX_CHUNK_BYTES), false);
				at += MAX_CHUNK_BYTES;
			}
			if (done) await this.piece(key, all.subarray(at), true);
			else if (at < all.length) {
				pending = [all.subarray(at)];
				size = all.length - at;
			}
		};
		return {
			write: async (chunk) => {
				pending.push(chunk);
				size += chunk.length;
				if (size > MAX_CHUNK_BYTES) await flush(false);
			},
			end: () => flush(true),
			// The host drops what is unfinished when the folder is removed or the store closes.
			abort: async () => {
				pending = [];
			},
		};
	}

	async put(key: string, data: Uint8Array): Promise<void> {
		const writer = await this.writer(key);
		await writer.write(data);
		await writer.end();
	}

	async remove(prefix: string): Promise<void> {
		try {
			await this.hub.request(this.hostId, "store.remove", { session: this.session, prefix }, END_TIMEOUT_MS);
		} catch (err) {
			throw explained(err, this.host);
		}
	}

	async close(): Promise<void> {
		await this.hub.request(this.hostId, "store.close", { session: this.session }, OPEN_TIMEOUT_MS);
	}

	read(): ReadableStream<Uint8Array> {
		throw new Error("A backup sent through a host is not read back through it.");
	}

	async list(): Promise<{ key: string; size: number }[]> {
		throw new Error("A backup sent through a host is not listed through it.");
	}

	async keys(): Promise<string[]> {
		throw new Error("A backup sent through a host is not listed through it.");
	}

	async get(): Promise<Uint8Array> {
		throw new Error("A backup sent through a host is not read back through it.");
	}

	async delete(): Promise<void> {
		throw new Error("Single files of a backup sent through a host are not deleted.");
	}
}
