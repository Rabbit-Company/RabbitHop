import { bytes } from "../../../shared/units.ts";
import type { Destination } from "../../db/backups.ts";
import type { ControllerBackup, ControllerPlan } from "../../db/controller-backups.ts";
import { describeSchedule, SCHEDULE_PRESETS } from "../../lib/schedule.ts";
import { ago, dateTime } from "../format.ts";
import { html, type SafeHtml } from "../html.ts";
import { statusBadge } from "./backups.ts";

/** The card on the Backups page that says whether the controller itself is backed up. */
export function controllerCard(input: { plan: ControllerPlan | null; destination: Destination | null; last: ControllerBackup | null }): SafeHtml {
	const { plan, last } = input;
	return html`<section class="group" data-live="controller-backup-card">
		<div class="section-head">
			<h2 class="group-title">Controller</h2>
			<a class="button${plan ? "" : " primary"}" href="/backups/controller">${plan ? "Open" : "Set up"}</a>
		</div>
		${
			plan === null
				? html`<p class="empty-inline">
						RabbitHop itself is not backed up. Its database holds every stack, setting and backup key, so losing it means setting all of that up again.
					</p>`
				: html`<div class="table-wrap">
						<table class="table">
							<thead>
								<tr>
									<th>Schedule</th>
									<th class="hide-sm">Destination</th>
									<th>Last backup</th>
									<th class="hide-sm">Next</th>
								</tr>
							</thead>
							<tbody>
								<tr>
									<td>${plan.enabled ? describeSchedule(plan.schedule) : html`<span class="muted">paused</span>`}</td>
									<td class="hide-sm">${input.destination?.name ?? html`<span class="muted">removed</span>`}</td>
									<td>
										${
											last
												? html`<a href="/backups/controller" title="${dateTime(last.startedAt)}">${ago(last.startedAt)}</a> ${statusBadge(last.status)}`
												: html`<span class="muted">never</span>`
										}
									</td>
									<td class="hide-sm nowrap">${plan.enabled && plan.nextRunAt ? dateTime(plan.nextRunAt) : ""}</td>
								</tr>
							</tbody>
						</table>
					</div>`
		}
	</section>`;
}

function how(b: ControllerBackup): string {
	return `${b.trigger === "schedule" ? "scheduled" : (b.username ?? "by hand")}, ${b.includeMetrics ? "with chart history" : "without chart history"}`;
}

export function controllerBackupPage(input: {
	plan: ControllerPlan | null;
	destinations: Destination[];
	/** The hosts a backup can be sent through. */
	hosts: { id: number; name: string; online: boolean }[];
	/** Whether the controller may mount a share itself. */
	canMount: boolean;
	backups: ControllerBackup[];
	/** The key that reads the backups, when it was made a moment ago or asked for. */
	recoveryKey: string | null;
	/** Whether hosts back up to the chosen destination too. */
	shared: boolean;
	running: boolean;
	/** Where the controller keeps its data, which decides how a restore goes. */
	postgres: boolean;
	csrf: string;
}): SafeHtml {
	const { plan } = input;
	if (input.destinations.length === 0) {
		return html`<section class="empty">
			<h2>Add a backup destination first</h2>
			<p>The controller's backup goes to the same destinations as the backups of your stacks, encrypted before it leaves this machine.</p>
			<a class="button primary" href="/backups/destinations/new">Add destination</a>
		</section>`;
	}
	const schedule = plan?.schedule ?? "0 3 * * *";
	const preset = SCHEDULE_PRESETS.some(([c]) => c === schedule) ? schedule : "custom";
	const name = (id: number) => input.destinations.find((d) => d.id === id)?.name ?? "a removed destination";
	const through = (id: number | null) => (id === null ? "" : ` through ${input.hosts.find((h) => h.id === id)?.name ?? "a removed host"}`);
	return html`${
			input.recoveryKey
				? html`<section class="panel recovery stack" role="status">
						<h2>Recovery key of the controller backup</h2>
						<p>
							Keep this key somewhere safe and away from the backups, such as a password manager. A backup of the controller can only be read with it, and it is
							kept in the very database these backups are of.
						</p>
						<div class="command">
							<pre class="mono" id="recovery-key">${input.recoveryKey}</pre>
							<button class="button small" type="button" data-copy="recovery-key">Copy</button>
						</div>
						<p class="muted small">
							It is a key of its own, not the key of a destination, because destination keys are sent to the hosts that back up to them.
						</p>
					</section>`
				: ""
		}
		<form method="post" action="/backups/controller" class="stack">
			<input type="hidden" name="_csrf" value="${input.csrf}" />
			<div class="columns columns-start">
				<section class="panel stack">
					<h2>What is backed up</h2>
					<p class="muted">
						The controller's database: hosts, stacks with every saved version and their .env values, backup plans and destinations, alert rules, accounts and
						settings. And the secrets key, without which the passwords and tokens in that database cannot be read.
					</p>
					<label class="check"><input type="checkbox" name="include_metrics" value="1" ${plan?.includeMetrics ? "checked" : ""} /> Include chart history</label>
					<p class="muted small">
						Chart history is the metrics of hosts, containers, endpoints and UPS units. It is most of the database, and the charts fill again without it.
					</p>
					<p class="muted small">
						The files of your stacks and shares are not part of this. Their own backup plans cover them, and a restored controller finds those backups again.
					</p>
				</section>
				<section class="panel stack">
					<h2>Where and when</h2>
					<label
						>Destination
						<select name="destination">
							${input.destinations.map((d) => html`<option value="${d.id}" ${plan?.destinationId === d.id ? "selected" : ""}>${d.name}</option>`)}
						</select>
					</label>
					<label
						>Sent by
						<select name="via">
							<option value="" ${plan?.hostId == null ? "selected" : ""}>The controller</option>
							${input.hosts.map(
								(h) => html`<option value="${h.id}" ${plan?.hostId === h.id ? "selected" : ""}>${h.name}${h.online ? "" : " (offline)"}</option>`,
							)}
						</select>
						<small
							>${
								input.canMount
									? "The controller reaches S3 storage, mounts SMB shares and NFS exports, and writes a folder destination on its own machine."
									: "The controller reaches S3 storage, and writes a folder destination on its own machine. It does not run as root, so it cannot mount an SMB share or an NFS export."
							}
							A host does all of it: its agent mounts the share, or writes the folder on that host. The backup is encrypted before it leaves the controller, so
							the host cannot read it. It needs agent 1.7.0 or newer and has to be online when a backup runs.</small
						></label
					>
					${
						input.shared
							? html`<p class="small">
									<strong>Hosts back up to this destination too.</strong> They hold its storage credentials, so someone who takes over one of them could delete
									the controller's backups, though not read them. A destination with credentials of its own, used only here, rules that out.
								</p>`
							: ""
					}
					<label
						>Schedule
						<select name="preset">
							${SCHEDULE_PRESETS.map(([c, label]) => html`<option value="${c}" ${preset === c ? "selected" : ""}>${label}</option>`)}
							<option value="custom" ${preset === "custom" ? "selected" : ""}>Custom cron expression</option>
						</select></label
					>
					<label
						>Custom schedule
						<input name="cron" value="${preset === "custom" ? schedule : ""}" placeholder="15 1 * * MON-FRI" spellcheck="false" autocomplete="off" />
						<small>Used when the schedule is Custom. Five fields in the controller's time zone, or @daily and the like.</small></label
					>
					<div class="field-row three">
						<label>Keep daily <input name="keep_daily" type="number" min="0" max="365" value="${plan?.keepDaily ?? 7}" /></label>
						<label>Keep weekly <input name="keep_weekly" type="number" min="0" max="520" value="${plan?.keepWeekly ?? 4}" /></label>
						<label>Keep monthly <input name="keep_monthly" type="number" min="0" max="240" value="${plan?.keepMonthly ?? 6}" /></label>
					</div>
					<label class="check"><input type="checkbox" name="enabled" value="1" ${plan === null || plan.enabled ? "checked" : ""} /> Run on this schedule</label>
					${plan?.enabled && plan.nextRunAt ? html`<p class="muted small">Next backup ${dateTime(plan.nextRunAt)}.</p>` : ""}
				</section>
			</div>
			<div class="actions">
				<button class="button" type="submit" name="intent" value="save">Save plan</button>
				<button class="button primary" type="submit" name="intent" value="run">Back up now</button>
			</div>
		</form>
		<section class="group" data-live="controller-backups">
			<h2 class="group-title">Backups <span class="muted">${input.backups.length}</span></h2>
			${
				input.backups.length === 0
					? html`<p class="empty-inline">No backup yet.</p>`
					: html`<div class="table-wrap">
							<table class="table">
								<thead>
									<tr>
										<th>Started</th>
										<th>Result</th>
										<th class="right">Size</th>
										<th class="hide-sm">Where</th>
										<th class="hide-sm">How</th>
										<th></th>
									</tr>
								</thead>
								<tbody>
									${input.backups.map(
										(b) =>
											html`<tr>
												<td class="nowrap"><span class="strong" title="${dateTime(b.startedAt)}">${ago(b.startedAt)}</span></td>
												<td>${statusBadge(b.status)} ${b.status === "failed" && b.output ? html`<div class="small wrap">${b.output}</div>` : ""}</td>
												<td class="right nowrap">${b.status === "ok" ? bytes(b.bytes) : ""}</td>
												<td class="hide-sm small">
													${name(b.destinationId)}${through(b.hostId)} ${b.status === "ok" ? html`<div class="muted mono nowrap">${b.setPath}</div>` : ""}
												</td>
												<td class="hide-sm small">${how(b)}</td>
												<td class="right">
													${
														b.status === "running"
															? ""
															: html`<form method="post" action="/backups/controller/${b.id}/delete" class="inline">
																	<input type="hidden" name="_csrf" value="${input.csrf}" /><button class="button small danger" type="submit">Delete</button>
																</form>`
													}
												</td>
											</tr>`,
									)}
								</tbody>
							</table>
						</div>`
			}
		</section>
		<section class="panel stack">
			<h2>Restoring</h2>
			<p>
				A backup is read with the <strong>recovery key of the controller backup</strong>. That key is in the database this page backs up, so keep a copy outside
				RabbitHop, such as in a password manager. It was shown when the plan was first saved.
			</p>
			<form method="post" action="/backups/controller/key" class="inline">
				<input type="hidden" name="_csrf" value="${input.csrf}" />
				<button class="button" type="submit" title="Recorded in the audit log.">Show recovery key</button>
			</form>
			<ol class="steps">
				<li>Install the controller on the new machine and stop it.</li>
				<li>
					Download the folder of one backup from the destination, with any tool that reaches it. Its name is in the list above and starts with
					<code>rabbithop-controller/</code>.
				</li>
				<li>
					Run the restore with the recovery key:
					<div class="command">
						<pre class="mono wrap" id="restore-command">rabbithop-controller restore --key RECOVERY_KEY --from ./downloaded-folder</pre>
						<button class="button small" type="button" data-copy="restore-command">Copy</button>
					</div>
					${
						input.postgres
							? "It writes the secrets key back and unpacks a dump of the PostgreSQL database, with the pg_restore command that loads it."
							: "It writes the database and the secrets key back where the controller reads them."
					}
				</li>
				<li>Start the controller. Hosts connect again on their own when it answers at the address it had before.</li>
			</ol>
			<p class="muted small">
				Installed with the install script, run it as root and add <code>--force</code>, because the first start made an empty database. With Docker, run the
				same command in the controller's image with its data volume and the downloaded folder mounted. Hosts added after the backup was made are unknown to it
				and join again like new ones.
			</p>
		</section>`;
}
