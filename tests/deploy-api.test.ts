import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../src/agent/connection.ts";
import { RuntimeClient } from "../src/agent/docker.ts";
import { StackService } from "../src/agent/stacks.ts";
import { enroll } from "../src/agent/state.ts";
import { handOverStack } from "../src/controller/db/backups.ts";
import { createHost } from "../src/controller/db/hosts.ts";
import { sql } from "../src/controller/db/index.ts";
import { createStack, getDeploy, type Stack } from "../src/controller/db/stacks.ts";
import { createDeployToken, findDeployToken, listDeployTokens } from "../src/controller/db/tokens.ts";
import { Deployments } from "../src/controller/deployments.ts";
import { createApp, createHub, createStore } from "../src/controller/index.ts";
import { fakeCompose } from "./fake-compose.ts";
import { FakeRuntime } from "./fake-runtime.ts";
import { signIn, type SignedIn } from "./helpers.ts";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

describe("deploy tokens", () => {
	const fake = new FakeRuntime();
	let server: { port: number; stop(close?: boolean): Promise<void>; publish(t: string, d: string): unknown };
	const store = createStore();
	const hub = createHub((t, d) => server?.publish(t, d), store);
	const deployments = new Deployments(hub);
	const app = createApp(hub, deployments);
	const work = mkdtempSync(join(tmpdir(), "dm-deploy-api-"));
	const compose = "services:\n  web:\n    image: nginx:1.27.0\n";
	let base = "";
	let session: AgentSession;
	let running: Promise<void>;
	let hostId = 0;
	let admin: SignedIn;
	let stack: Stack;
	let other: Stack;

	const stackOn = (name: string) =>
		createStack({ hostId, name, directory: null, file: "compose.yaml", adopted: false, compose, env: "", message: null, userId: null, deployed: false });
	const form = (user: SignedIn, path: string, values: Record<string, string>) =>
		fetch(`${base}${path}`, {
			method: "POST",
			redirect: "manual",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://controller.test", Cookie: user.cookie },
			body: new URLSearchParams({ _csrf: user.csrf, ...values }),
		});
	const page = async (user: SignedIn, path: string) => (await fetch(`${base}${path}`, { headers: { Cookie: user.cookie } })).text();
	const api = (path: string, token: string | null, init: RequestInit = {}) =>
		fetch(`${base}${path}`, { ...init, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) } });
	type Answer = { stack: string; deploy: { id: number; status: string; action: string; url: string; statusUrl: string; finishedAt: string | null } };

	beforeAll(async () => {
		server = (await app.listen({ port: 0, hostname: "127.0.0.1" })) as unknown as typeof server;
		base = `http://127.0.0.1:${server.port}`;
		const { host, token } = await createHost("ci-host");
		hostId = host.id;
		const runtime = new RuntimeClient(fake.socket);
		await runtime.connect();
		const script = fakeCompose(work);
		const stacks = new StackService(
			fake.socket,
			join(work, "stacks"),
			(p) => runtime.projectLabels(p),
			async () => ({ command: ["sh", script], label: "docker compose" }),
		);
		session = new AgentSession(await enroll(base, token, "ci-host"), runtime, quiet, null, stacks);
		running = session.run();
		const end = Date.now() + 5000;
		while (hub.snapshot(hostId) === null) {
			if (Date.now() > end) throw new Error("The agent did not connect");
			await Bun.sleep(20);
		}
		admin = await signIn(app);
		stack = await stackOn("ci-app");
		other = await stackOn("ci-other");
	});

	afterAll(async () => {
		session.close();
		await running;
		await server.stop(true);
		fake.stop();
		rmSync(work, { recursive: true, force: true });
	});

	test("an admin makes a token, sees it once, and only its digest is stored", async () => {
		const settings = `/hosts/${hostId}/stacks/${stack.id}?tab=settings`;
		expect(await page(admin, settings)).toContain("No deploy token yet.");
		const made = await form(admin, `/hosts/${hostId}/stacks/${stack.id}/tokens`, { name: "  GitHub   Actions " });
		expect(made.status).toBe(303);
		const shown = await page(admin, settings);
		const token = /id="deploy-token">(rhd_[A-Za-z0-9_-]{43})</.exec(shown)?.[1];
		expect(token).toBeDefined();
		expect(shown).toContain(`Authorization: Bearer ${token}" http://controller.test/api/v1/deploy`);
		const again = await page(admin, settings);
		expect(again).not.toContain(token!);
		expect(again).toContain("GitHub Actions");
		expect(again).toContain("$DEPLOY_TOKEN");
		const [row] = await sql`SELECT token_hash FROM deploy_tokens WHERE stack_id = ${stack.id}`;
		expect(JSON.stringify(row)).not.toContain(token!);
		expect(await findDeployToken(token!)).toMatchObject({ stackId: stack.id, name: "GitHub Actions", username: admin.username, lastUsedAt: null });
		expect((await form(admin, `/hosts/${hostId}/stacks/${stack.id}/tokens`, { name: " " })).status).toBe(303);
		expect(await listDeployTokens(stack.id)).toHaveLength(1);
	});

	test("only admins make and revoke tokens, and others do not see them", async () => {
		const { id } = await createDeployToken(other.id, "Hidden pipeline", null);
		for (const role of ["operator", "viewer"] as const) {
			const user = await signIn(app, { role });
			expect((await form(user, `/hosts/${hostId}/stacks/${other.id}/tokens`, { name: "mine" })).status).toBe(403);
			expect((await form(user, `/hosts/${hostId}/stacks/${other.id}/tokens/${id}/delete`, {})).status).toBe(403);
			const settings = await page(user, `/hosts/${hostId}/stacks/${other.id}?tab=settings`);
			expect(settings).not.toContain("Hidden pipeline");
			expect(settings).not.toContain("Deploy from CI");
		}
		// A token of one stack is not revoked through another stack's address.
		expect((await form(admin, `/hosts/${hostId}/stacks/${stack.id}/tokens/${id}/delete`, {})).status).toBe(404);
		expect(await listDeployTokens(other.id)).toHaveLength(1);
	});

	test("a request without a valid token is refused the same way, whatever is wrong with it", async () => {
		const answers = await Promise.all([
			api("/api/v1/deploy", null, { method: "POST" }),
			api("/api/v1/deploy", "rhd_" + "a".repeat(43), { method: "POST" }),
			api("/api/v1/deploy", "not-a-token", { method: "POST" }),
			api("/api/v1/deploy", null, { method: "POST", headers: { Authorization: "Basic abc" } }),
			api("/api/v1/deploys/1", null),
		]);
		for (const res of answers) {
			expect(res.status).toBe(401);
			expect(((await res.json()) as { error: string }).error).toBe("unauthorized");
		}
		// A signed in browser session is no token: the API takes nothing from cookies.
		const cookie = await fetch(`${base}/api/v1/deploy`, { method: "POST", headers: { Cookie: admin.cookie, Origin: "http://controller.test" } });
		expect(cookie.status).toBe(401);
	});

	test("a token pulls and deploys its stack, and tells how the deploy went", async () => {
		const { token } = await createDeployToken(stack.id, "pipeline", null);
		// Pipelines call from anywhere, so a foreign Origin is no reason to refuse.
		const res = await api("/api/v1/deploy", token, { method: "POST", headers: { Origin: "https://ci.example" } });
		expect(res.status).toBe(202);
		const started = (await res.json()) as Answer;
		expect(started).toMatchObject({ stack: "ci-app", deploy: { action: "upgrade" } });
		expect(started.deploy.url).toBe(`http://controller.test/hosts/${hostId}/stacks/${stack.id}/deploys/${started.deploy.id}`);
		expect(started.deploy.statusUrl).toBe(`http://controller.test/api/v1/deploys/${started.deploy.id}`);
		expect(await deployments.wait(started.deploy.id)).toBe(true);
		const done = (await (await api(`/api/v1/deploys/${started.deploy.id}`, token)).json()) as Answer;
		expect(done.deploy.status).toBe("ok");
		expect(done.deploy.finishedAt).not.toBeNull();
		const output = (await getDeploy(started.deploy.id))!.output;
		expect(output).toContain("pull");
		expect(output).toContain("up --detach");
		expect((await findDeployToken(token))!.lastUsedAt).not.toBeNull();
		const [entry] = await sql`SELECT action, target, detail, user_id FROM audit_log WHERE action = 'stack.webhook' ORDER BY id DESC LIMIT 1`;
		expect(entry).toMatchObject({ target: "ci-app", detail: "Deploy token pipeline", user_id: null });

		for (const request of [
			() => api("/api/v1/deploy?pull=false", token, { method: "POST" }),
			() => api("/api/v1/deploy", token, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pull: false }) }),
		]) {
			const plain = (await (await request()).json()) as Answer;
			expect(plain.deploy.action).toBe("deploy");
			expect(await deployments.wait(plain.deploy.id)).toBe(true);
			expect((await getDeploy(plain.deploy.id))!.output).not.toContain("compose pull");
		}
		// Two pipelines at once: the second is told the stack is busy instead of queueing behind the first.
		const [first, second] = await Promise.all([api("/api/v1/deploy", token, { method: "POST" }), api("/api/v1/deploy", token, { method: "POST" })]);
		expect([first.status, second.status].sort()).toEqual([202, 409]);
		const winner = ((await (first.status === 202 ? first : second).json()) as Answer).deploy.id;
		await deployments.wait(winner);
		const broken = await api("/api/v1/deploy", token, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{pull" });
		expect(broken.status).toBe(400);
	});

	test("a token reaches its own stack only", async () => {
		const mine = (await createDeployToken(stack.id, "mine", null)).token;
		const theirs = (await createDeployToken(other.id, "theirs", null)).token;
		const started = (await (await api("/api/v1/deploy", theirs, { method: "POST" })).json()) as Answer;
		expect(started.stack).toBe("ci-other");
		await deployments.wait(started.deploy.id);
		expect((await api(`/api/v1/deploys/${started.deploy.id}`, theirs)).status).toBe(200);
		expect((await api(`/api/v1/deploys/${started.deploy.id}`, mine)).status).toBe(404);
		expect((await api("/api/v1/deploys/999999", mine)).status).toBe(404);
		expect((await api("/api/v1/deploys/abc", mine)).status).toBe(404);
		// A stack on a host that is not connected is refused at once, and no deploy is recorded.
		const { host: away } = await createHost("ci-away");
		const lost = await createStack({
			hostId: away.id,
			name: "ci-lost",
			directory: null,
			file: "compose.yaml",
			adopted: false,
			compose,
			env: "",
			message: null,
			userId: null,
			deployed: false,
		});
		const refused = await api("/api/v1/deploy", (await createDeployToken(lost.id, "lost", null)).token, { method: "POST" });
		expect(refused.status).toBe(503);
		expect(((await refused.json()) as { error: string }).error).toBe("offline");
		expect(await sql`SELECT id FROM stack_deploys WHERE stack_id = ${lost.id}`).toHaveLength(0);
		// The token opens no page and no other endpoint.
		expect((await api(`/hosts/${hostId}/stacks/${stack.id}`, mine, { redirect: "manual" })).status).toBe(303);
		expect((await api("/api/v1/stacks", mine)).status).toBe(404);
	});

	test("the limit on deploy requests counts every spelling of the address", async () => {
		// An app of its own, so its count starts at nothing.
		const fresh = createApp(createHub());
		const post = (path: string) => fresh.handle(new Request(`http://controller.test${path}`, { method: "POST" }));
		for (let i = 0; i < 120; i++) expect((await post(i % 2 ? "/api/v1/deploy" : "/%61pi/v1/deploy")).status).toBe(401);
		expect((await post("/api/v1/deploy")).status).toBe(429);
		expect((await post("/%61pi/v1/deploy")).status).toBe(429);
		expect((await post("/api//v1/deploy/")).status).toBe(429);
	});

	test("a revoked token stops working, and a stack that moves keeps its tokens", async () => {
		const made = await createDeployToken(stack.id, "old laptop", null);
		expect((await form(admin, `/hosts/${hostId}/stacks/${stack.id}/tokens/${made.id}/delete`, {})).status).toBe(303);
		expect((await api("/api/v1/deploy", made.token, { method: "POST" })).status).toBe(401);

		const kept = await createDeployToken(stack.id, "kept", null);
		const moved = await stackOn("ci-app-moved");
		await handOverStack(stack.id, moved.id);
		expect((await findDeployToken(kept.token))!.stackId).toBe(moved.id);
		expect(await listDeployTokens(stack.id)).toEqual([]);
	});
});
