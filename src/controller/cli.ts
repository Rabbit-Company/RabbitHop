import { parseArgs } from "node:util";
import { snapshotSqlite } from "./lib/snapshot.ts";
import { RestoreError, restoreControllerBackup, restoreTargets } from "./restore.ts";

const USAGE = `Usage:
  rabbithop-controller                    run the controller
  rabbithop-controller restore --key <recovery key> --from <folder> [options]
                                          put a backup of the controller back: its database and secrets key.
                                          <folder> is one backup, downloaded from its destination. The key is
                                          the one the Controller backup page shows. Stop the controller first.

  Options of restore:
    --database <file>   where the SQLite database goes
    --key-file <file>   where the secrets key goes
    --dump <file>       where a PostgreSQL dump is unpacked to, ./rabbithop-controller.pgdump by default
    --force             replace a database and key that are already there

  Without --database and --key-file the restore goes by DATABASE_URL and SECRETS_KEY_FILE, as the controller
  does. When neither is set it reads them from the service the install script set up, so run it as root there.`;

/** Runs a command given on the command line and returns the exit code. Without a command the controller itself starts. */
export async function runCommand(args: string[]): Promise<number> {
	const command = args[0];
	// Started by the controller itself, to copy its database without holding up everything else.
	if (command === "snapshot") {
		const [source, out, history] = args.slice(1);
		if (!source || !out) return 2;
		try {
			snapshotSqlite(source, out, history === "history");
			return 0;
		} catch (err) {
			console.error((err as Error).message);
			return 1;
		}
	}
	if (command === "restore") {
		let values: { key?: string; from?: string; force?: boolean; dump?: string; database?: string; "key-file"?: string };
		try {
			({ values } = parseArgs({
				args: args.slice(1),
				options: {
					key: { type: "string" },
					from: { type: "string" },
					force: { type: "boolean" },
					dump: { type: "string" },
					database: { type: "string" },
					"key-file": { type: "string" },
				},
			}));
		} catch (err) {
			console.error(`${(err as Error).message}\n\n${USAGE}`);
			return 2;
		}
		if (!values.key || !values.from) {
			console.error(USAGE);
			return 2;
		}
		try {
			const targets = restoreTargets({ database: values.database, keyFile: values["key-file"] }, process.env);
			if (targets.service) console.log(`Going by the settings of the installed service, ${targets.service}.`);
			const done = await restoreControllerBackup({
				from: values.from,
				key: values.key,
				sqliteFile: targets.sqliteFile,
				keyFile: targets.keyFile,
				envKey: targets.envKey,
				dumpFile: values.dump ?? "./rabbithop-controller.pgdump",
				force: values.force === true,
			});
			for (const line of done) console.log(line);
			return 0;
		} catch (err) {
			if (!(err instanceof RestoreError)) throw err;
			console.error(err.message);
			return 1;
		}
	}
	console.error(USAGE);
	return command === "help" || command === "--help" || command === "-h" ? 0 : 2;
}
