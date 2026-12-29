import type { Web } from "@rabbit-company/web";
import { clientIp, NO_STORE } from "../../auth.ts";
import { config } from "../../config.ts";
import { audit } from "../../db/audit.ts";
import { getDeploy, getStack } from "../../db/stacks.ts";
import { findDeployToken, touchDeployToken, type DeployToken } from "../../db/tokens.ts";
import type { Deployments } from "../../deployments.ts";
import type { Hub } from "../../hub.ts";
import { ApiError, badRequest, notFound, unauthorized } from "../../lib/errors.ts";
import type { AppContext, AppState } from "../../types.ts";

/** Where pipelines call. The token in the Authorization header names the stack, so the address is the same for all. */
export const DEPLOY_API = "/api/v1/deploy";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": NO_STORE } });

/** The deploy token of a request. A missing, unknown and revoked token all get the same answer. */
async function tokenOf(ctx: AppContext): Promise<DeployToken> {
	const header = ctx.req.headers.get("Authorization") ?? "";
	const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
	const token = match ? await findDeployToken(match[1]!) : null;
	if (!token) throw unauthorized("Send a deploy token of a stack as: Authorization: Bearer <token>.");
	return token;
}

/** `pull=false`, in the address or a JSON body, deploys with the images the host has instead of pulling newer ones. */
async function wantsPull(ctx: AppContext): Promise<boolean> {
	const asked = new URL(ctx.req.url).searchParams.get("pull");
	if (asked !== null) return !/^(false|0|no)$/i.test(asked);
	if (!(ctx.req.headers.get("Content-Type") ?? "").includes("application/json")) return true;
	const text = await ctx.req.text();
	if (text.trim() === "") return true;
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw badRequest("The body is not JSON.");
	}
	return (body as { pull?: unknown } | null)?.pull !== false;
}

function describe(deploy: { id: number; status: string; action: string; startedAt: string; finishedAt: string | null }, hostId: number, stackId: number) {
	return {
		id: deploy.id,
		status: deploy.status,
		action: deploy.action,
		startedAt: deploy.startedAt,
		finishedAt: deploy.finishedAt,
		url: `${config.server.domain}/hosts/${hostId}/stacks/${stackId}/deploys/${deploy.id}`,
		statusUrl: `${config.server.domain}/api/v1/deploys/${deploy.id}`,
	};
}

/**
 * The API for pipelines: redeploy the stack a token belongs to, and ask how that went. A token reaches nothing else,
 * so one that leaks from a CI system can restart its stack and no more.
 */
export function deployApiRoutes(app: Web<AppState>, hub: Hub, deployments: Deployments): void {
	app.post(DEPLOY_API, async (ctx) => {
		const token = await tokenOf(ctx);
		const stack = await getStack(token.stackId);
		if (!stack) throw notFound("The stack of this token does not exist.");
		const pull = await wantsPull(ctx);
		// A pipeline should hear at once that nothing will happen, not find a failed deploy later.
		if (!hub.isOnline(stack.hostId)) throw new ApiError(503, "offline", "The host of this stack is not connected, so nothing was deployed.");
		const ip = clientIp(ctx);
		await touchDeployToken(token.id, ip);
		const id = await deployments.start(stack, pull ? "upgrade" : "deploy", { id: null, ip });
		await audit({ userId: null, hostId: stack.hostId, action: "stack.webhook", target: stack.name, detail: `Deploy token ${token.name}`, ip });
		const deploy = await getDeploy(id);
		if (!deploy) throw new ApiError(500, "internal", "The deploy could not be read back.");
		return json({ stack: stack.name, deploy: describe(deploy, stack.hostId, stack.id) }, 202);
	});

	app.get("/api/v1/deploys/:did", async (ctx) => {
		const token = await tokenOf(ctx);
		const id = /^[1-9]\d{0,15}$/.test(ctx.params.did ?? "") ? Number(ctx.params.did) : NaN;
		const deploy = Number.isSafeInteger(id) ? await getDeploy(id) : null;
		// A deploy of another stack answers like one that does not exist, so a token cannot look around.
		if (!deploy || deploy.stackId !== token.stackId) throw notFound("This deploy does not exist.");
		const stack = await getStack(token.stackId);
		if (!stack) throw notFound("This deploy does not exist.");
		return json({ stack: stack.name, deploy: describe(deploy, stack.hostId, stack.id) });
	});
}
