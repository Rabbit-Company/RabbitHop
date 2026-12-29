import { authenticate, isSupported, register } from "@rabbit-company/webauthn/browser";

async function send(path: string, body: Record<string, unknown>): Promise<Record<string, any>> {
	const response = await fetch(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "same-origin",
		body: JSON.stringify(body),
	});
	let data: Record<string, any> = {};
	try {
		data = (await response.json()) as Record<string, any>;
	} catch {
		// An answer that is not JSON, such as the page of a proxy, is reported below.
	}
	if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : "The controller did not answer. Try again.");
	return data;
}

/** What the browser's own failures mean. The device says little, and nothing when the person closed its window. */
function explain(err: unknown): string {
	const name = err instanceof Error ? err.name : "";
	if (name === "NotAllowedError" || name === "AbortError") return "Nothing was chosen, or it took too long. Try again when you are ready.";
	if (name === "InvalidStateError") return "This device already has a passkey for your account.";
	if (name === "SecurityError") return "Passkeys do not work at this address. Open RabbitHop at the address it was set up with.";
	return err instanceof Error && err.message ? err.message : "The passkey did not work. Try again.";
}

/**
 * Buttons that sign in with a passkey, use one as the second step, or add one. They stay hidden where the browser
 * has no passkeys, such as on a page that is not https.
 */
export function passkeys(): void {
	const supported = isSupported();
	for (const note of document.querySelectorAll<HTMLElement>("[data-passkey-unsupported]")) note.hidden = supported;
	if (!supported) return;
	for (const scope of document.querySelectorAll<HTMLElement>("[data-passkey]")) {
		scope.hidden = false;
		const mode = scope.dataset.passkey;
		const button = scope.matches("button") ? (scope as HTMLButtonElement) : scope.querySelector<HTMLButtonElement>("button[type=submit], button");
		const problem = (scope.closest("[data-passkey-scope]") ?? document).querySelector<HTMLElement>("[data-passkey-error]");
		const csrf = scope.dataset.csrf ?? "";
		const next = scope.dataset.next ?? "/";
		const run = async () => {
			if (problem) problem.hidden = true;
			if (button) button.disabled = true;
			try {
				let done: Record<string, any>;
				if (mode === "login") {
					const { id, options } = await send("/login/passkey/options", {});
					done = await send("/login/passkey", { id, response: await authenticate(options), next });
				} else if (mode === "second") {
					const { id, options } = await send("/login/2fa/passkey/options", { _csrf: csrf });
					done = await send("/login/2fa/passkey", { _csrf: csrf, id, response: await authenticate(options), next });
				} else {
					const name = scope.querySelector<HTMLInputElement>("[name=passkey_name]")?.value ?? "";
					const password = scope.querySelector<HTMLInputElement>("[name=current]")?.value ?? "";
					const { id, options } = await send("/settings/passkeys/options", { _csrf: csrf, password });
					done = await send("/settings/passkeys", { _csrf: csrf, id, response: await register(options), name });
				}
				location.assign(typeof done.redirect === "string" ? done.redirect : "/");
			} catch (err) {
				if (problem) {
					problem.textContent = explain(err);
					problem.hidden = false;
				}
				if (button) button.disabled = false;
			}
		};
		if (scope instanceof HTMLFormElement) {
			scope.addEventListener("submit", (event) => {
				event.preventDefault();
				void run();
			});
		} else scope.addEventListener("click", () => void run());
	}
}
