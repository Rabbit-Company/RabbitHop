import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decryptStream, encryptStream, generateKey } from "../src/agent/backup/crypto.ts";
import { FileStore } from "../src/agent/backup/stores.ts";
import { Alerting } from "../src/controller/alerts/engine.ts";
import { defaultSetting } from "../src/controller/alerts/rules.ts";
import { saveRuleSetting } from "../src/controller/db/alerts.ts";
import { CONTROLLER_FOLDER, ControllerBackups, dumpPostgres, selfCommand, SET_FILES, storeDump } from "../src/controller/controller-backups.ts";
import { createDestination, deleteDestination, destinationInUse } from "../src/controller/db/backups.ts";
import {
	controllerBackupKey,
	getControllerBackup,
	getControllerPlan,
	interruptRunningControllerBackups,
	listControllerBackups,
	saveControllerPlan,
	type ControllerPlan,
} from "../src/controller/db/controller-backups.ts";
import { createHost } from "../src/controller/db/hosts.ts";
import { isPostgres, sql, timestamp } from "../src/controller/db/index.ts";
import { createApp, createHub } from "../src/controller/index.ts";
import { secretsKey } from "../src/controller/lib/secrets.ts";
import { checkDatabase, dropHistory, snapshotSqlite } from "../src/controller/lib/snapshot.ts";
import { RestoreError, restoreControllerBackup, restoreTargets, serviceEnvironment } from "../src/controller/restore.ts";
import { get, post, signIn } from "./helpers.ts";

const work = mkdtempSync(join(tmpdir(), "dm-controller-backup-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

let counter = 0;
async function destination(path = join(work, `store-${++counter}`)) {
	const key = generateKey();
	const id = await createDestination(`controller-store-${++counter}`, { kind: "local", path }, key);
	return { id, key, path };
}
const plan = (destinationId: number, extra: Partial<ControllerPlan> = {}): ControllerPlan => ({
	destinationId,
	hostId: null,
	schedule: "0 3 * * *",
	keepDaily: 7,
	keepWeekly: 4,
	keepMonthly: 6,
	includeMetrics: false,
	enabled: true,
	nextRunAt: null,
	...extra,
});
/** The app with a controller backup engine of the test's own, and everything else as it comes. */
const appWith = (hub: ReturnType<typeof createHub>, backups: ControllerBackups, alerting?: Alerting) =>
	createApp(
		hub,
		undefined,
		undefined,
		undefined,
		alerting,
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
const folders = (path: string) => (existsSync(join(path, CONTROLLER_FOLDER)) ? readdirSync(join(path, CONTROLLER_FOLDER)).sort() : []);
const metricRow = async () => {
	const { host } = await createHost(`metric-host-${++counter}`);
	await sql`INSERT INTO metrics_raw (host_id, target, ts, cpu, mem, mem_limit) VALUES (${host.id}, 'host', ${timestamp(new Date())}, 1, 2, 3)`;
};

describe.skipIf(isPostgres)("controller backups", () => {
	test("a backup holds the database and the secrets key, and a restore puts both back", async () => {
		const { host } = await createHost("backed-up-host");
		await metricRow();
		const store = await destination();
		const backups = new ControllerBackups();
		const id = await backups.start({ destinationId: store.id, includeMetrics: false, trigger: "manual" }, { id: null, ip: null });
		expect(backups.runningId).toBe(id);
		await backups.wait();
		const backup = (await getControllerBackup(id))!;
		expect(backup).toMatchObject({ status: "ok", trigger: "manual", includeMetrics: false, output: "" });
		expect(backup.setPath).toMatch(/^rabbithop-controller\/\d{8}-\d{6}-\d+$/);
		expect(backup.bytes).toBeGreaterThan(1000);

		const set = join(store.path, backup.setPath);
		expect(readdirSync(set).sort()).toEqual([SET_FILES.readme, SET_FILES.sqlite, SET_FILES.key, SET_FILES.manifest].sort());
		const manifest = JSON.parse(readFileSync(join(set, SET_FILES.manifest), "utf8"));
		expect(manifest).toMatchObject({ format: 1, database: "sqlite", includesMetrics: false });
		expect(manifest.files.reduce((sum: number, f: { bytes: number }) => sum + f.bytes, 0)).toBe(backup.bytes);
		// Nothing readable leaves the controller: neither the key nor a host name is in the stored files.
		for (const name of [SET_FILES.sqlite, SET_FILES.key]) {
			const stored = readFileSync(join(set, name));
			expect(stored.subarray(0, 8).toString()).toBe("DMBAK001");
			expect(stored.includes(secretsKey())).toBe(false);
			expect(stored.includes("backed-up-host")).toBe(false);
		}
		expect(readFileSync(join(set, SET_FILES.readme), "utf8")).toContain("rabbithop-controller restore --key");

		const target = join(work, "restored");
		const lines = await restoreControllerBackup({
			from: set,
			key: (await controllerBackupKey()).key,
			sqliteFile: join(target, "controller.sqlite"),
			keyFile: join(target, "secret.key"),
			envKey: "",
			dumpFile: join(target, "dump"),
			force: false,
		});
		expect(lines.join("\n")).toContain("Restored the database");
		expect(readFileSync(join(target, "secret.key"), "utf8").trim()).toBe(secretsKey());
		const restored = new Database(join(target, "controller.sqlite"), { readonly: true });
		expect(restored.query("SELECT name FROM hosts WHERE id = ?").get(host.id)).toEqual({ name: "backed-up-host" });
		// The copy was made without chart history, and with everything else.
		expect(restored.query("SELECT COUNT(*) AS n FROM metrics_raw").get()).toEqual({ n: 0 });
		expect((restored.query("SELECT COUNT(*) AS n FROM backup_destinations").get() as { n: number }).n).toBeGreaterThan(0);
		// The copy was made while this very backup ran. Restored, it is listed as the finished backup it is, with its size.
		expect(restored.query("SELECT status, bytes FROM controller_backups WHERE id = ?").get(id)).toEqual({ status: "ok", bytes: backup.bytes });
		expect(restored.query("SELECT COUNT(*) AS n FROM controller_backups WHERE status = 'running'").get()).toEqual({ n: 0 });
		restored.close();
		// Both files hold secrets, so only their owner reads them.
		expect(statSync(join(target, "controller.sqlite")).mode & 0o777).toBe(0o600);
		expect(statSync(join(target, "secret.key")).mode & 0o777).toBe(0o600);
		expect(readdirSync(target).sort()).toEqual(["controller.sqlite", "secret.key"]);
	});

	test("chart history goes along when asked for", async () => {
		await metricRow();
		const store = await destination();
		const backups = new ControllerBackups();
		const id = await backups.start({ destinationId: store.id, includeMetrics: true, trigger: "manual" }, { id: null, ip: null });
		await backups.wait();
		const backup = (await getControllerBackup(id))!;
		expect(backup).toMatchObject({ status: "ok", includeMetrics: true });
		const target = join(work, "restored-history");
		await restoreControllerBackup({
			from: join(store.path, backup.setPath),
			key: (await controllerBackupKey()).key,
			sqliteFile: join(target, "controller.sqlite"),
			keyFile: join(target, "secret.key"),
			envKey: "another-key",
			dumpFile: join(target, "dump"),
			force: false,
		}).then((lines) => expect(lines.join("\n")).toContain("SECRETS_KEY is set to a different key"));
		const restored = new Database(join(target, "controller.sqlite"), { readonly: true });
		expect((restored.query("SELECT COUNT(*) AS n FROM metrics_raw").get() as { n: number }).n).toBeGreaterThan(0);
		restored.close();
	});

	test("a restore refuses the wrong key, a folder that is no backup and a controller that is already set up", async () => {
		const store = await destination();
		const backups = new ControllerBackups();
		const id = await backups.start({ destinationId: store.id, includeMetrics: false, trigger: "manual" }, { id: null, ip: null });
		await backups.wait();
		const set = join(store.path, (await getControllerBackup(id))!.setPath);
		const target = join(work, "refused");
		const input = {
			from: set,
			key: (await controllerBackupKey()).key,
			sqliteFile: join(target, "controller.sqlite"),
			keyFile: join(target, "secret.key"),
			envKey: "",
			dumpFile: "",
			force: false,
		};

		expect(restoreControllerBackup({ ...input, key: generateKey() })).rejects.toThrow("The recovery key does not open this backup");
		// The destination's key goes to every host that backs up there. It must not open the controller's backup.
		expect(store.key).not.toBe((await controllerBackupKey()).key);
		expect(restoreControllerBackup({ ...input, key: store.key })).rejects.toThrow("The recovery key does not open this backup");
		expect(restoreControllerBackup({ ...input, key: "short" })).rejects.toThrow(RestoreError);
		expect(restoreControllerBackup({ ...input, from: work })).rejects.toThrow("is not a controller backup");
		expect(restoreControllerBackup({ ...input, sqliteFile: null })).rejects.toThrow("DATABASE_URL points at PostgreSQL");
		await Bun.sleep(50);
		expect(existsSync(target)).toBe(false);

		// A database that is there stays, unless the restore is forced. An empty file is no database.
		mkdirSync(target, { recursive: true });
		writeFileSync(join(target, "controller.sqlite"), "");
		await restoreControllerBackup(input);
		writeFileSync(join(target, "controller.sqlite-wal"), "left over");
		expect(restoreControllerBackup(input)).rejects.toThrow("already holds a database");
		await Bun.sleep(50);
		expect(existsSync(join(target, "controller.sqlite-wal"))).toBe(true);
		await restoreControllerBackup({ ...input, force: true });
		expect(existsSync(join(target, "controller.sqlite-wal"))).toBe(false);
		checkDatabase(join(target, "controller.sqlite"));

		// So does the key of another controller.
		writeFileSync(join(target, "secret.key"), `${generateKey()}\n`);
		rmSync(join(target, "controller.sqlite"));
		expect(restoreControllerBackup(input)).rejects.toThrow("holds a different key");
		await Bun.sleep(50);
		expect(existsSync(join(target, "controller.sqlite"))).toBe(false);

		// A file changed on the way is noticed and nothing is put in place.
		const damaged = join(work, "damaged");
		mkdirSync(damaged);
		for (const name of [SET_FILES.sqlite, SET_FILES.key]) writeFileSync(join(damaged, name), readFileSync(join(set, name)));
		const bytes = readFileSync(join(damaged, SET_FILES.sqlite));
		bytes[bytes.length - 40] = bytes[bytes.length - 40]! ^ 1;
		writeFileSync(join(damaged, SET_FILES.sqlite), bytes);
		const fresh = join(work, "fresh");
		expect(
			restoreControllerBackup({ ...input, from: damaged, sqliteFile: join(fresh, "controller.sqlite"), keyFile: join(fresh, "secret.key") }),
		).rejects.toThrow("or the backup is damaged");
		await Bun.sleep(50);
		expect(existsSync(join(fresh, "controller.sqlite"))).toBe(false);
		expect(existsSync(join(fresh, "secret.key"))).toBe(false);
	});

	test("a failed backup says why, leaves nothing behind and raises an alert", async () => {
		const blocker = join(work, "a-file");
		writeFileSync(blocker, "not a folder");
		const store = await destination(join(blocker, "inside"));
		const hub = createHub();
		const backups = new ControllerBackups();
		const alerting = new Alerting(hub, "http://controller.test");
		appWith(hub, backups, alerting);
		// Other tests switch rules off through the settings form.
		await saveRuleSetting("backup_failed", defaultSetting("backup_failed"));
		const id = await backups.start({ destinationId: store.id, includeMetrics: false, trigger: "schedule" }, { id: null, ip: null });
		await backups.wait();
		const backup = (await getControllerBackup(id))!;
		expect(backup.status).toBe("failed");
		expect(backup.output.length).toBeGreaterThan(0);
		const find = async () => (await sql`SELECT rule, host_id, title, link FROM alerts WHERE target = ${`controllerbackup:${id}`}`)[0];
		for (let i = 0; i < 100 && !(await find()); i++) await Bun.sleep(20);
		const alert = await find();
		expect(alert).toMatchObject({
			rule: "backup_failed",
			host_id: null,
			title: "Backup of the controller failed",
			link: "http://controller.test/backups/controller",
		});
		// Rows of backups that failed do not keep a destination from being removed.
		expect(await destinationInUse(store.id)).toEqual({ plans: 0, backups: 0 });
		await deleteDestination(store.id);
		expect(await getControllerBackup(id)).toBeNull();
	});

	test("only one runs at a time, and one cut short by a restart is marked", async () => {
		const store = await destination();
		const backups = new ControllerBackups();
		const first = backups.start({ destinationId: store.id, includeMetrics: false, trigger: "manual" }, { id: null, ip: null });
		expect(backups.start({ destinationId: store.id, includeMetrics: false, trigger: "manual" }, { id: null, ip: null })).rejects.toThrow("already running");
		const id = await first;
		expect(backups.remove((await getControllerBackup(id))!, { id: null, ip: null })).rejects.toThrow("still running");
		await backups.wait();
		expect(backups.busy).toBe(false);
		expect((await getControllerBackup(id))!.status).toBe("ok");
		expect(backups.start({ destinationId: 987654, includeMetrics: false, trigger: "manual" }, { id: null, ip: null })).rejects.toThrow("does not exist");

		await sql`INSERT INTO controller_backups (destination_id, set_path, status, trigger) VALUES (${store.id}, 'rabbithop-controller/20260101-000000-0', 'running', 'manual')`;
		expect(await interruptRunningControllerBackups()).toBe(1);
		expect((await listControllerBackups(1))[0]!.status).toBe("interrupted");
	});

	test("the schedule starts a backup when it is due and retention removes old ones", async () => {
		const store = await destination();
		const backups = new ControllerBackups();
		const old = new Date(Date.now() - 40 * 86_400_000);
		// Three older backups: retention of one a day keeps none of them next to today's.
		for (let i = 0; i < 3; i++) {
			const id = await backups.start({ destinationId: store.id, includeMetrics: false, trigger: "manual" }, { id: null, ip: null });
			await backups.wait();
			await sql`UPDATE controller_backups SET started_at = ${timestamp(new Date(old.getTime() - i * 86_400_000))} WHERE id = ${id}`;
		}
		expect(folders(store.path)).toHaveLength(3);
		expect(await destinationInUse(store.id)).toEqual({ plans: 0, backups: 3 });

		await saveControllerPlan(plan(store.id, { keepDaily: 1, keepWeekly: 0, keepMonthly: 0, nextRunAt: new Date(Date.now() + 3_600_000).toISOString() }));
		expect(await backups.tick()).toBe(false);
		await saveControllerPlan(
			plan(store.id, { keepDaily: 1, keepWeekly: 0, keepMonthly: 0, enabled: false, nextRunAt: new Date(Date.now() - 1000).toISOString() }),
		);
		expect(await backups.tick()).toBe(false);
		await saveControllerPlan(plan(store.id, { keepDaily: 1, keepWeekly: 0, keepMonthly: 0, nextRunAt: new Date(Date.now() - 1000).toISOString() }));
		expect(await backups.tick()).toBe(true);
		// It is not started twice, and the next run is set ahead at once.
		expect(await backups.tick()).toBe(false);
		expect(Date.parse((await getControllerPlan())!.nextRunAt!)).toBeGreaterThan(Date.now());
		await backups.wait();

		const left = (await listControllerBackups()).filter((b) => b.destinationId === store.id);
		expect(left).toHaveLength(1);
		expect(left[0]).toMatchObject({ status: "ok", trigger: "schedule" });
		expect(folders(store.path)).toEqual([left[0]!.setPath.split("/")[1]!]);
		expect(await destinationInUse(store.id)).toEqual({ plans: 1, backups: 1 });
	});

	test("admins set the plan up, run it and delete backups on the page", async () => {
		const store = await destination();
		const other = await destination();
		const hub = createHub();
		const backups = new ControllerBackups();
		const app = appWith(hub, backups);
		const admin = await signIn(app);
		await sql`DELETE FROM controller_backup_plan`;
		await sql`DELETE FROM controller_backup_key`;

		expect(await (await get(app, "/backups", admin.cookie)).text()).toContain("RabbitHop itself is not backed up");
		const empty = await (await get(app, "/backups/controller", admin.cookie)).text();
		expect(empty).toContain("What is backed up");
		expect(empty).toContain("rabbithop-controller restore --key RECOVERY_KEY");

		const fields = {
			_csrf: admin.csrf,
			destination: String(store.id),
			preset: "custom",
			cron: "15 1 * * *",
			keep_daily: "3",
			keep_weekly: "0",
			keep_monthly: "900",
		};
		expect((await post(app, "/backups/controller", { ...fields, cron: "nonsense" }, admin.cookie)).status).toBe(303);
		expect(await getControllerPlan()).toBeNull();
		expect((await post(app, "/backups/controller", { ...fields, destination: "987654" }, admin.cookie)).status).toBe(404);
		expect((await post(app, "/backups/controller", { ...fields, enabled: "1", include_metrics: "1", intent: "save" }, admin.cookie)).status).toBe(303);
		const saved = (await getControllerPlan())!;
		expect(saved).toMatchObject({
			destinationId: store.id,
			schedule: "15 1 * * *",
			keepDaily: 3,
			keepWeekly: 0,
			keepMonthly: 240,
			includeMetrics: true,
			enabled: true,
		});
		expect(Date.parse(saved.nextRunAt!)).toBeGreaterThan(Date.now());
		// Saving the first plan makes the key of the controller backup and shows it once, without being asked.
		const first = await (await get(app, "/backups/controller", admin.cookie)).text();
		expect(first).toContain(`id="recovery-key">${(await controllerBackupKey()).key}<`);
		expect(await (await get(app, "/backups/controller", admin.cookie)).text()).not.toContain('id="recovery-key"');
		expect(await (await get(app, "/backups", admin.cookie)).text()).not.toContain("RabbitHop itself is not backed up");

		// Unticked boxes pause the schedule and leave chart history out. Back up now saves and runs.
		expect((await post(app, "/backups/controller", { ...fields, destination: String(other.id), intent: "run" }, admin.cookie)).status).toBe(303);
		expect(await getControllerPlan()).toMatchObject({ destinationId: other.id, includeMetrics: false, enabled: false, nextRunAt: null });
		await backups.wait();
		const [made] = await listControllerBackups(1);
		expect(made).toMatchObject({ destinationId: other.id, status: "ok", trigger: "manual", username: admin.username, includeMetrics: false });
		expect(folders(other.path)).toHaveLength(1);
		const listed = await (await get(app, "/backups/controller", admin.cookie)).text();
		expect(listed).toContain(made!.setPath);
		expect(listed).toContain(`action="/backups/controller/${made!.id}/delete"`);

		for (const role of ["operator", "viewer"] as const) {
			const user = await signIn(app, { role });
			expect((await get(app, "/backups/controller", user.cookie)).status).toBe(403);
			expect((await post(app, "/backups/controller", { ...fields, _csrf: user.csrf }, user.cookie)).status).toBe(403);
			expect((await post(app, `/backups/controller/${made!.id}/delete`, { _csrf: user.csrf }, user.cookie)).status).toBe(403);
			const overview = await (await get(app, "/backups", user.cookie)).text();
			expect(overview).not.toContain("/backups/controller");
		}

		// The key is shown on request, to admins, and the request is in the audit log.
		expect(listed).not.toContain((await controllerBackupKey()).key);
		expect((await post(app, "/backups/controller/key", { _csrf: admin.csrf }, admin.cookie)).status).toBe(303);
		const shown = await (await get(app, "/backups/controller", admin.cookie)).text();
		expect(shown).toContain(`id="recovery-key">${(await controllerBackupKey()).key}<`);
		expect(await (await get(app, "/backups/controller", admin.cookie)).text()).not.toContain((await controllerBackupKey()).key);
		expect((await sql`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'controller.backup.key' AND user_id = ${admin.id}`)[0].n).toBe(1);
		const operator = await signIn(app, { role: "operator" });
		expect((await post(app, "/backups/controller/key", { _csrf: operator.csrf }, operator.cookie)).status).toBe(403);

		expect((await post(app, `/backups/controller/${made!.id}/delete`, {}, admin.cookie)).status).toBe(403);
		expect((await post(app, `/backups/controller/${made!.id}/delete`, { _csrf: admin.csrf }, admin.cookie)).status).toBe(303);
		expect(folders(other.path)).toEqual([]);
		expect((await getControllerBackup(made!.id))!.deletedAt).not.toBeNull();
		expect((await post(app, `/backups/controller/${made!.id}/delete`, { _csrf: admin.csrf }, admin.cookie)).status).toBe(404);
		expect(await (await get(app, "/backups/controller", admin.cookie)).text()).not.toContain(made!.setPath);
	});
});

describe("restore targets", () => {
	test("the restore goes by the command line, then the environment, then the installed service", () => {
		const unit = join(work, "rabbithop-controller.service");
		const envFile = join(work, "controller.env");
		expect(serviceEnvironment(unit)).toBeNull();
		writeFileSync(
			unit,
			[
				"[Service]",
				"DynamicUser=yes",
				"Environment=DATABASE_URL=sqlite:///var/lib/rabbithop/controller.sqlite",
				'Environment="SECRETS_KEY_FILE=/var/lib/rabbithop/secret.key" BIND_ADDRESS=127.0.0.1',
				`EnvironmentFile=-${envFile}`,
				"ExecStart=/usr/local/bin/rabbithop-controller",
			].join("\n"),
		);
		// Started by hand, without a service: the defaults of the controller.
		expect(restoreTargets({}, {}, join(work, "no-such.service"))).toEqual({
			sqliteFile: "./data/controller.sqlite",
			keyFile: "./data/secret.key",
			envKey: "",
			service: null,
		});
		// Installed with the script: the admin's shell knows nothing, the unit does.
		expect(restoreTargets({}, {}, unit)).toEqual({
			sqliteFile: "/var/lib/rabbithop/controller.sqlite",
			keyFile: "/var/lib/rabbithop/secret.key",
			envKey: "",
			service: unit,
		});
		// The environment file of the service wins over the unit, as it does for systemd.
		writeFileSync(envFile, '# settings\nDOMAIN=https://hop.example.com\nDATABASE_URL="postgres://hop:secret@db/hop"\nSECRETS_KEY=abc\n');
		expect(restoreTargets({}, {}, unit)).toEqual({ sqliteFile: null, keyFile: "/var/lib/rabbithop/secret.key", envKey: "abc", service: unit });
		// What this shell or the command line says wins over the service.
		expect(restoreTargets({}, { DATABASE_URL: "sqlite:///srv/hop.sqlite", SECRETS_KEY_FILE: "/srv/key" }, unit)).toEqual({
			sqliteFile: "/srv/hop.sqlite",
			keyFile: "/srv/key",
			envKey: "",
			service: null,
		});
		expect(restoreTargets({ database: "/mnt/new/controller.sqlite", keyFile: "/mnt/new/secret.key" }, {}, unit)).toMatchObject({
			sqliteFile: "/mnt/new/controller.sqlite",
			keyFile: "/mnt/new/secret.key",
			service: null,
		});
		// A settings file that cannot be read stops the restore, and does not send it to the wrong place.
		if (process.getuid?.() !== 0) {
			chmodSync(envFile, 0o000);
			expect(() => restoreTargets({}, {}, unit)).toThrow("Run the restore as root");
			chmodSync(envFile, 0o600);
		}
	});

	test("a PostgreSQL dump is unpacked for its owner only, with a reminder to delete it", async () => {
		const key = generateKey();
		const set = join(work, "pg-set");
		mkdirSync(set);
		const sealed = async (name: string, content: string) =>
			Bun.write(join(set, name), new Response((new Response(content).body as ReadableStream<Uint8Array>).pipeThrough(encryptStream(key))));
		await sealed(SET_FILES.postgres, "PGDMP pretend dump");
		await sealed(SET_FILES.key, `${generateKey()}\n`);
		const target = join(work, "pg-new");
		const lines = await restoreControllerBackup({
			from: set,
			key,
			sqliteFile: null,
			keyFile: join(target, "secret.key"),
			envKey: "",
			dumpFile: join(target, "controller.pgdump"),
			force: false,
		});
		expect(readFileSync(join(target, "controller.pgdump"), "utf8")).toBe("PGDMP pretend dump");
		expect(statSync(join(target, "controller.pgdump")).mode & 0o777).toBe(0o600);
		expect(lines.join("\n")).toContain("pg_restore --no-owner");
		expect(lines.join("\n")).toContain("It holds the whole database unencrypted");
	});
});

describe("PostgreSQL dumps", () => {
	const script = (name: string, body: string) => {
		const file = join(work, name);
		writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		return file;
	};
	const url = "postgres://hop:s3cr%40t@db.internal:5432/hop";
	const read = async (store: FileStore, name: string, key: string) => new Response(store.read(name).pipeThrough(decryptStream(key))).text();

	test("the password reaches pg_dump through the environment, never the command line, and chart history is left out", async () => {
		const key = generateKey();
		const store = new FileStore(join(work, "pg-store-1"));
		const echo = script("pg-echo.sh", 'echo "args: $*"; echo "password: $PGPASSWORD"');
		expect(await storeDump(store, "dump.dmbak", dumpPostgres(false, url, echo), key)).toBeGreaterThan(0);
		const output = await read(store, "dump.dmbak", key);
		expect(output).toContain("password: s3cr@t");
		expect(output.split("\n")[0]).not.toContain("s3cr");
		expect(output).toContain("--dbname=postgres://hop@db.internal:5432/hop");
		expect(output).toContain("--exclude-table-data=metrics_raw");
		expect(await new Response(dumpPostgres(true, url, echo).stream).text()).not.toContain("--exclude-table-data");
		expect(() => dumpPostgres(false, url, "pg_dump-that-is-not-installed")).toThrow("pg_dump is not installed");
	});

	test("a pg_dump that fails fails the backup with what it printed, and the controller lives on", async () => {
		const store = new FileStore(join(work, "pg-store-2"));
		const failing = script("pg-fail.sh", 'echo "half a dump"; echo "pg_dump: error: aborting because of server version mismatch" >&2; exit 1');
		// pg_dump is long gone before anything waits for it. That must not count as an error nobody handled.
		const dump = dumpPostgres(false, url, failing);
		await Bun.sleep(200);
		expect(storeDump(store, "dump.dmbak", dump, generateKey())).rejects.toThrow("server version mismatch");
		const silent = dumpPostgres(false, url, script("pg-silent.sh", "exit 3"));
		await Bun.sleep(200);
		expect(silent.finish()).rejects.toThrow("pg_dump failed with exit code 3");
	});

	test("a pg_dump whose upload failed is ended, not left waiting with a transaction open", async () => {
		const blocked = script("pg-block.sh", 'echo "first part"; exec sleep 30');
		const dump = dumpPostgres(false, url, blocked);
		const refusing = Object.assign(new FileStore(join(work, "pg-store-3")), {
			writer: async () => ({
				write: async () => {
					throw new Error("The bucket is gone");
				},
				end: async () => {},
				abort: async () => {},
			}),
		});
		const started = Date.now();
		expect(storeDump(refusing, "dump.dmbak", dump, generateKey())).rejects.toThrow("The bucket is gone");
		// Ended by a signal, long before its 30 seconds are over.
		expect(dump.finish()).rejects.toThrow("pg_dump failed");
		await dump.finish().catch(() => {});
		expect(Date.now() - started).toBeLessThan(5000);
	});
});

describe("database copies", () => {
	const source = join(work, "source.sqlite");

	test("a copy of a database in use is whole, and can leave the chart history out", async () => {
		const db = new Database(source);
		db.exec("PRAGMA journal_mode = WAL");
		db.exec("CREATE TABLE hosts (id integer PRIMARY KEY, name text)");
		db.exec("CREATE TABLE metrics_raw (id integer PRIMARY KEY, value text)");
		db.exec("INSERT INTO hosts (name) VALUES ('alpha'), ('beta')");
		const insert = db.query("INSERT INTO metrics_raw (value) VALUES (?)");
		db.transaction(() => {
			for (let i = 0; i < 5000; i++) insert.run("x".repeat(200));
		})();

		// The source stays open and written to, as the controller's database is.
		const full = join(work, "full.sqlite");
		const lean = join(work, "lean.sqlite");
		snapshotSqlite(source, full, true);
		snapshotSqlite(source, lean, false);
		db.exec("INSERT INTO hosts (name) VALUES ('gamma')");
		const count = (file: string, table: string) => {
			const copy = new Database(file, { readonly: true });
			const { n } = copy.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
			copy.close();
			return n;
		};
		expect([count(full, "hosts"), count(full, "metrics_raw")]).toEqual([2, 5000]);
		expect([count(lean, "hosts"), count(lean, "metrics_raw")]).toEqual([2, 0]);
		expect(Bun.file(lean).size).toBeLessThan(Bun.file(full).size / 10);
		expect(count(source, "metrics_raw")).toBe(5000);
		dropHistory(full);
		expect(count(full, "metrics_raw")).toBe(0);
		db.close();

		writeFileSync(join(work, "broken.sqlite"), "this is not a database, only a file that claims to be one");
		expect(() => checkDatabase(join(work, "broken.sqlite"))).toThrow();
		expect(() => snapshotSqlite(join(work, "missing.sqlite"), join(work, "never.sqlite"), true)).toThrow();
	});

	test("the controller copies its database in a process of its own", async () => {
		const out = join(work, "by-child.sqlite");
		const child = Bun.spawn(selfCommand(["snapshot", source, out, "no-history"]), { stdout: "pipe", stderr: "pipe" });
		expect(await child.exited).toBe(0);
		const copy = new Database(out, { readonly: true });
		expect(copy.query("SELECT COUNT(*) AS n FROM hosts").get()).toEqual({ n: 3 });
		expect(copy.query("SELECT COUNT(*) AS n FROM metrics_raw").get()).toEqual({ n: 0 });
		copy.close();

		const failing = Bun.spawn(selfCommand(["snapshot", join(work, "missing.sqlite"), join(work, "never.sqlite"), "history"]), {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await failing.exited).toBe(1);
		expect((await new Response(failing.stderr).text()).trim().length).toBeGreaterThan(0);
	});

	test("the restore command puts a backup back and explains itself", async () => {
		const run = async (args: string[], env: Record<string, string>) => {
			const child = Bun.spawn(selfCommand(args), { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
			const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
			return { code, out, err };
		};
		expect((await run(["restore"], {})).code).toBe(2);
		expect((await run(["restore", "--nonsense"], {})).err).toContain("Usage:");
		expect((await run(["help"], {})).code).toBe(0);
		expect((await run(["serve"], {})).code).toBe(2);
		if (isPostgres) return;

		const store = await destination();
		const backups = new ControllerBackups();
		const id = await backups.start({ destinationId: store.id, includeMetrics: false, trigger: "manual" }, { id: null, ip: null });
		await backups.wait();
		const set = join(store.path, (await getControllerBackup(id))!.setPath);
		const data = join(work, "new-machine");
		const env = { DATABASE_URL: `sqlite://${join(data, "controller.sqlite")}`, SECRETS_KEY_FILE: join(data, "secret.key"), SECRETS_KEY: "" };
		const wrong = await run(["restore", "--key", generateKey(), "--from", set], env);
		expect(wrong.code).toBe(1);
		expect(wrong.err).toContain("The recovery key does not open this backup");
		const done = await run(["restore", "--key", (await controllerBackupKey()).key, "--from", set], env);
		expect(done.err).toBe("");
		expect(done.code).toBe(0);
		expect(done.out).toContain("Start the controller.");
		expect(readFileSync(join(data, "secret.key"), "utf8").trim()).toBe(secretsKey());
		checkDatabase(join(data, "controller.sqlite"));
		const again = await run(["restore", "--key", (await controllerBackupKey()).key, "--from", set], env);
		expect(again.code).toBe(1);
		expect(again.err).toContain("already holds a database");
	});
});
