import type { Web } from "@rabbit-company/web";
import { checkCsrf, clientIp, field, formData, page, redirect } from "../../auth.ts";
import { canMount, CANNOT_MOUNT, CONTROLLER_BACKUP_TOPIC, type ControllerBackups } from "../../controller-backups.ts";
import { audit } from "../../db/audit.ts";
import { destinationInUse, getDestination, listDestinations } from "../../db/backups.ts";
import {
	controllerBackupKey,
	getControllerBackup,
	getControllerPlan,
	listControllerBackups,
	saveControllerPlan,
	type ControllerPlan,
} from "../../db/controller-backups.ts";
import { getHost, listHosts } from "../../db/hosts.ts";
import { isPostgres } from "../../db/index.ts";
import type { Hub } from "../../hub.ts";
import { ApiError, notFound } from "../../lib/errors.ts";
import { checkSchedule, nextRun } from "../../lib/schedule.ts";
import { shell, type Flash } from "../../ssr/layout.ts";
import { controllerBackupPage } from "../../ssr/pages/controller-backups.ts";
import type { AppState } from "../../types.ts";
import { flash, intParam, popFlash, requireAuth, treeHosts } from "./common.ts";

const HOME = "/backups/controller";

/** Carries the recovery key to the one page that shows it. */
interface KeyFlash extends Flash {
	recoveryKey?: string;
}

/** The backup of the controller itself: its plan, its backups and how to put one back. Only for admins. */
export function controllerBackupRoutes(app: Web<AppState>, hub: Hub, backups: ControllerBackups): void {
	app.get(HOME, async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const plan = await getControllerPlan();
		const note = popFlash<KeyFlash>(auth);
		// The controller's own plan counts as one. More means hosts back up to the same destination and hold its storage credentials.
		const shared = plan !== null && (await destinationInUse(plan.destinationId)).plans > 1;
		const content = controllerBackupPage({
			plan,
			recoveryKey: note?.recoveryKey ?? null,
			shared,
			destinations: await listDestinations(),
			hosts: (await listHosts()).map((host) => ({ id: host.id, name: host.name, online: hub.isOnline(host.id) })),
			canMount: canMount(),
			backups: await listControllerBackups(),
			running: backups.busy,
			postgres: isPostgres,
			csrf: auth.session.csrf,
		});
		return page(
			shell(
				{
					title: "Controller backup",
					crumbs: [{ label: "Datacenter", href: "/" }, { label: "Backups", href: "/backups" }, { label: "Controller" }],
					section: "backups",
					watch: [CONTROLLER_BACKUP_TOPIC],
					auth,
					tree: await treeHosts(hub),
					flash: note?.text ? note : null,
				},
				content,
			),
		);
	});

	app.post(HOME, async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const destination = await getDestination(Number(field(form, "destination")));
		if (!destination) throw notFound("This destination does not exist.");
		// Who writes the backup to the destination: the controller, or the agent of a host.
		const via = field(form, "via");
		const host = via === "" ? null : await getHost(Number(via));
		if (via !== "" && !host) throw notFound("This host does not exist.");
		if (!host && !canMount() && (destination.config.kind === "smb" || destination.config.kind === "nfs")) {
			flash(auth, { kind: "error", text: CANNOT_MOUNT.replace(" on the Controller backup page.", " under Sent by.") });
			return redirect(HOME);
		}
		const preset = field(form, "preset");
		const schedule = checkSchedule(preset === "custom" ? field(form, "cron") : preset);
		if (!schedule.ok) {
			flash(auth, { kind: "error", text: `The schedule cannot be used. ${schedule.error}` });
			return redirect(HOME);
		}
		const count = (name: string, max: number) => Math.max(0, Math.min(max, Math.floor(Number(field(form, name)) || 0)));
		const enabled = field(form, "enabled") === "1";
		const plan: ControllerPlan = {
			destinationId: destination.id,
			hostId: host?.id ?? null,
			schedule: schedule.value,
			keepDaily: count("keep_daily", 365),
			keepWeekly: count("keep_weekly", 520),
			keepMonthly: count("keep_monthly", 240),
			includeMetrics: field(form, "include_metrics") === "1",
			enabled,
			nextRunAt: enabled ? (nextRun(schedule.value)?.toISOString() ?? null) : null,
		};
		if (plan.keepDaily + plan.keepWeekly + plan.keepMonthly === 0) plan.keepDaily = 1;
		// The first plan makes the key of the controller backup, and the page shows it right away: nothing can be restored without it.
		const made = await controllerBackupKey();
		const recoveryKey = made.created ? made.key : undefined;
		await saveControllerPlan(plan);
		await audit({ userId: auth.user.id, action: "controller.backup.plan", target: destination.name, ip: clientIp(ctx) });
		if (field(form, "intent") === "run") {
			try {
				await backups.start(
					{ destinationId: destination.id, hostId: plan.hostId, includeMetrics: plan.includeMetrics, trigger: "manual", plan },
					{ id: auth.user.id, ip: clientIp(ctx) },
				);
				flash(auth, {
					kind: "ok",
					text: `Backing the controller up to ${destination.name}${host ? ` through ${host.name}` : ""}. The list below shows how it went.`,
					recoveryKey,
				} as KeyFlash);
			} catch (err) {
				if (!(err instanceof ApiError)) throw err;
				flash(auth, { kind: "error", text: err.message });
			}
			return redirect(HOME);
		}
		flash(auth, {
			kind: "ok",
			text: enabled ? "Saved the backup plan of the controller." : "Saved. Scheduled backups of the controller are paused.",
			recoveryKey,
		} as KeyFlash);
		return redirect(HOME);
	});

	app.post(`${HOME}/key`, async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const { key } = await controllerBackupKey();
		await audit({ userId: auth.user.id, action: "controller.backup.key", target: "Controller backup", ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: "", recoveryKey: key } as KeyFlash);
		return redirect(HOME);
	});

	app.post(`${HOME}/:bid/delete`, async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const backup = await getControllerBackup(intParam(ctx.params.bid));
		if (!backup || backup.deletedAt !== null) throw notFound("This backup does not exist.");
		try {
			await backups.remove(backup, { id: auth.user.id, ip: clientIp(ctx) });
			flash(auth, { kind: "ok", text: "Deleted the backup from its destination." });
		} catch (err) {
			flash(auth, { kind: "error", text: `The backup could not be deleted. ${(err as Error).message}` });
		}
		return redirect(HOME);
	});
}
