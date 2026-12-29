import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteStores } from "../src/agent/backup/remote.ts";
import { generateKey } from "../src/agent/backup/crypto.ts";
import { FileStore, type Store } from "../src/agent/backup/stores.ts";
import { AgentSession } from "../src/agent/connection.ts";
import { RuntimeClient } from "../src/agent/docker.ts";
import { enroll } from "../src/agent/state.ts";
import { canMount, CONTROLLER_FOLDER, ControllerBackups, SET_FILES } from "../src/controller/controller-backups.ts";
import { createDestination } from "../src/controller/db/backups.ts";
import { controllerBackupKey, getControllerBackup, getControllerPlan, listControllerBackups } from "../src/controller/db/controller-backups.ts";
import { createHost, deleteHost } from "../src/controller/db/hosts.ts";
import { isPostgres, sql } from "../src/controller/db/index.ts";
import { AgentOffline } from "../src/controller/hub.ts";
import { createApp, createHub } from "../src/controller/index.ts";
import { AgentStore, type AgentLink } from "../src/controller/lib/agent-store.ts";
import { restoreControllerBackup } from "../src/controller/restore.ts";
import { FakeRuntime } from "./fake-runtime.ts";
import { get, post, signIn, type SignedIn } from "./helpers.ts";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const SET = `${CONTROLLER_FOLDER}/20261229-030000-7`;

describe("the agent's side of a controller backup", () => {
	const work = mkdtempSync(join(tmpdir(), "dm-remote-store-"));
	afterAll(() => rmSync(work, { recursive: true, force: true }));
	const bytes = (text: string) => new TextEncoder().encode(text);

	test("pieces of a file land in order, and the file appears when its last piece is written", async () => {
		const root = join(work, "a");
		const stores = new RemoteStores();
		await stores.start("session-aaaa", { kind: "local", path: root });
		const key = `${SET}/database.sqlite.gz.dmbak`;
		// Sent without waiting for each other, as a busy connection may deliver them.
		const sent = [stores.write("session-aaaa", key, bytes("one "), false), stores.write("session-aaaa", key, bytes("two "), false)];
		expect((await Promise.all(sent)).map((r) => r.size)).toEqual([4, 8]);
		expect(existsSync(join(root, key))).toBe(false);
		expect(await stores.write("session-aaaa", key, bytes("three"), true)).toEqual({ size: 13 });
		expect(readFileSync(join(root, key), "utf8")).toBe("one two three");
		await stores.close("session-aaaa");
		expect(stores.open).toBe(0);
		expect(stores.write("session-aaaa", key, bytes("late"), true)).rejects.toThrow("not open on the host any more");
	});

	test("only folders and files of controller backups are written or removed", async () => {
		const root = join(work, "b");
		const stores = new RemoteStores();
		await stores.start("session-bbbb", { kind: "local", path: root });
		for (const key of ["rabbithop/nas/shop/20261229-030000/files.tar.gz.dmbak", `${SET}/../../escape`, `${SET}/sub/file`, SET, `${CONTROLLER_FOLDER}/x/file`]) {
			expect(stores.write("session-bbbb", key, bytes("x"), true)).rejects.toThrow("not a file of a controller backup");
		}
		for (const prefix of ["rabbithop", CONTROLLER_FOLDER, `${SET}/..`, "", `${SET}/manifest.json`]) {
			expect(stores.remove("session-bbbb", prefix)).rejects.toThrow("not the folder of a controller backup");
		}
		expect(stores.start("../../etc", { kind: "local", path: root })).rejects.toThrow("Bad session id");
		expect(stores.start("session-bbbb", { kind: "local", path: root })).rejects.toThrow("already open");
		await stores.write("session-bbbb", `${SET}/manifest.json`, bytes("{}"), true);
		await stores.remove("session-bbbb", SET);
		expect(existsSync(join(root, SET))).toBe(false);
		await stores.close("session-bbbb");
	});

	test("a share is mounted once for a backup and let go of when the controller goes quiet", async () => {
		const root = join(work, "c");
		let opened = 0;
		let closed = 0;
		const connect = async (): Promise<Store> => {
			opened++;
			return Object.assign(new FileStore(root), {
				close: async () => {
					closed++;
				},
			});
		};
		const stores = new RemoteStores(connect, 80);
		await stores.start("session-cccc", { kind: "nfs", export: "nas:/backups" });
		await stores.write("session-cccc", `${SET}/secret.key.dmbak`, bytes("whole"), true);
		await stores.write("session-cccc", `${SET}/database.sqlite.gz.dmbak`, bytes("half"), false);
		expect([opened, closed]).toEqual([1, 0]);
		await Bun.sleep(250);
		// The controller stopped sending: the share is unmounted and the half written file is gone.
		expect([opened, closed, stores.open]).toEqual([1, 1, 0]);
		expect(readdirSync(join(root, SET))).toEqual(["secret.key.dmbak"]);
	});
});

describe("controller backups sent through a host", () => {
	const fake = new FakeRuntime();
	const work = mkdtempSync(join(tmpdir(), "dm-controller-backup-host-"));
	let server: { port: number; stop(close?: boolean): Promise<void>; publish(t: string, d: string): unknown };
	const hub = createHub((t, d) => server?.publish(t, d));
	const backups = new ControllerBackups(undefined, hub);
	const app = createApp(
		hub,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		backups,
	);
	let session: AgentSession;
	let running: Promise<void>;
	let host: { id: number; name: string };
	let admin: SignedIn;
	let counter = 0;
	const folder = async (path = join(work, `store-${++counter}`)) => ({
		id: await createDestination(`via-host-${++counter}`, { kind: "local", path }, generateKey()),
		path,
	});

	beforeAll(async () => {
		server = (await app.listen({ port: 0, hostname: "127.0.0.1" })) as unknown as typeof server;
		const base = `http://127.0.0.1:${server.port}`;
		const created = await createHost("nas");
		host = created.host;
		const runtime = new RuntimeClient(fake.socket);
		await runtime.connect();
		session = new AgentSession(await enroll(base, created.token, "nas"), runtime, quiet);
		running = session.run();
		const end = Date.now() + 5000;
		while (hub.snapshot(host.id) === null) {
			if (Date.now() > end) throw new Error("The agent did not connect");
			await Bun.sleep(20);
		}
		admin = await signIn(app);
	});

	afterAll(async () => {
		session.close();
		await running;
		await server.stop(true);
		fake.stop();
		rmSync(work, { recursive: true, force: true });
	});

	test("a large file crosses to the host in pieces and arrives whole", async () => {
		const root = join(work, "pieces");
		const store = await AgentStore.open(hub, host, { kind: "local", path: root });
		const data = new Uint8Array(3 * 1024 * 1024 + 4321);
		for (let i = 0; i < data.length; i++) data[i] = (i * 31 + (i >> 9)) & 0xff;
		const writer = await store.writer(`${SET}/database.sqlite.gz.dmbak`);
		// In uneven chunks, the way an encrypted stream hands them over.
		for (let at = 0; at < data.length; at += 700_001) await writer.write(data.subarray(at, Math.min(data.length, at + 700_001)));
		await writer.end();
		await store.put(`${SET}/manifest.json`, new TextEncoder().encode("{}\n"));
		expect(Buffer.compare(readFileSync(join(root, SET, "database.sqlite.gz.dmbak")), Buffer.from(data))).toBe(0);
		expect(readFileSync(join(root, SET, "manifest.json"), "utf8")).toBe("{}\n");
		expect(store.keys()).rejects.toThrow("not listed");
		await store.remove(SET);
		expect(existsSync(join(root, SET))).toBe(false);
		await store.close();
		expect(session.remoteStores.open).toBe(0);
	});

	test.skipIf(isPostgres)("a backup sent through a host is written by its agent, restores, and is deleted through it", async () => {
		const store = await folder();
		const id = await backups.start({ destinationId: store.id, hostId: host.id, includeMetrics: false, trigger: "manual" }, { id: null, ip: null });
		await backups.wait();
		const backup = (await getControllerBackup(id))!;
		expect(backup).toMatchObject({ status: "ok", output: "", hostId: host.id });
		const set = join(store.path, backup.setPath);
		expect(readdirSync(set).sort()).toEqual([SET_FILES.readme, SET_FILES.sqlite, SET_FILES.manifest, SET_FILES.key].sort());
		expect(session.remoteStores.open).toBe(0);
		// What the host holds opens with the controller's recovery key, and with nothing the host was given.
		const target = join(work, "restored");
		const { key } = await controllerBackupKey();
		await restoreControllerBackup({
			from: set,
			key,
			sqliteFile: join(target, "controller.sqlite"),
			keyFile: join(target, "secret.key"),
			envKey: "",
			dumpFile: join(target, "dump"),
			force: false,
		});
		const restored = new Database(join(target, "controller.sqlite"), { readonly: true });
		expect(restored.query("SELECT name FROM hosts WHERE id = ?").get(host.id)).toEqual({ name: "nas" });
		restored.close();
		await backups.remove(backup, { id: null, ip: null });
		expect(existsSync(set)).toBe(false);
		expect((await getControllerBackup(id))!.deletedAt).not.toBeNull();
	});

	test.skipIf(isPostgres)("a host that is offline or too old fails the backup with what to do about it", async () => {
		const store = await folder();
		const run = async (link: AgentLink) => {
			const engine = new ControllerBackups(undefined, link);
			const id = await engine.start({ destinationId: store.id, hostId: host.id, includeMetrics: false, trigger: "manual" }, { id: null, ip: null });
			await engine.wait();
			return (await getControllerBackup(id))!;
		};
		const offline = await run({ request: () => Promise.reject(new AgentOffline()) });
		expect(offline).toMatchObject({ status: "failed", output: "nas is not connected, and the backup of the controller is sent through it." });
		const old = await run({ request: () => Promise.reject(new Error("Unknown method store.open.")) });
		expect(old).toMatchObject({ status: "failed", output: "The agent on nas is too old to send the controller's backup. Update it to 1.7.0 or newer." });
		expect(existsSync(join(store.path, CONTROLLER_FOLDER))).toBe(false);
	});

	test("the plan says who sends the backup, and a share needs a host when the controller is not root", async () => {
		await sql`DELETE FROM controller_backup_plan`;
		const local = await folder();
		const share = await createDestination("nas-share", { kind: "smb", share: "//nas/backups", username: "hop", password: "secret" }, generateKey());
		const fields = { _csrf: admin.csrf, preset: "0 3 * * *", keep_daily: "7", keep_weekly: "4", keep_monthly: "6", enabled: "1", intent: "save" };
		const html = await (await get(app, "/backups/controller", admin.cookie)).text();
		expect(html).toContain("Sent by");
		expect(html).toContain(`<option value="${host.id}" >nas</option>`);

		if (!canMount()) {
			expect(html).toContain("It does not run as root, so it cannot mount an SMB share or an NFS export.");
			expect((await post(app, "/backups/controller", { ...fields, destination: String(share), via: "" }, admin.cookie)).status).toBe(303);
			expect(await getControllerPlan()).toBeNull();
			expect(await (await get(app, "/backups/controller", admin.cookie)).text()).toContain("Choose a host that sends the backup under Sent by.");
		}
		expect((await post(app, "/backups/controller", { ...fields, destination: String(share), via: "987654" }, admin.cookie)).status).toBe(404);
		expect((await post(app, "/backups/controller", { ...fields, destination: String(share), via: String(host.id) }, admin.cookie)).status).toBe(303);
		expect(await getControllerPlan()).toMatchObject({ destinationId: share, hostId: host.id });
		expect(await (await get(app, "/backups/controller", admin.cookie)).text()).toContain(`<option value="${host.id}" selected>nas</option>`);

		// Sent by the controller again.
		expect((await post(app, "/backups/controller", { ...fields, destination: String(local.id), via: "" }, admin.cookie)).status).toBe(303);
		expect(await getControllerPlan()).toMatchObject({ destinationId: local.id, hostId: null });
	});

	test.skipIf(isPostgres)("the list says which host a backup went through, and a removed host does not take the plan with it", async () => {
		await sql`DELETE FROM controller_backup_plan`;
		const store = await folder();
		const gone = (await createHost("old-nas")).host;
		const fields = {
			_csrf: admin.csrf,
			destination: String(store.id),
			preset: "0 3 * * *",
			keep_daily: "7",
			keep_weekly: "4",
			keep_monthly: "6",
			enabled: "1",
		};
		expect((await post(app, "/backups/controller", { ...fields, via: String(host.id), intent: "run" }, admin.cookie)).status).toBe(303);
		await backups.wait();
		const [latest] = await listControllerBackups();
		expect(latest).toMatchObject({ status: "ok", hostId: host.id });
		expect(await (await get(app, "/backups/controller", admin.cookie)).text()).toContain("through nas");

		expect((await post(app, "/backups/controller", { ...fields, via: String(gone.id), intent: "save" }, admin.cookie)).status).toBe(303);
		await deleteHost(gone.id);
		expect(await getControllerPlan()).toMatchObject({ destinationId: store.id, hostId: null });
	});
});
