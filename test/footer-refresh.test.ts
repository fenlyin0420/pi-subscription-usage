import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Keep the footer contract offline: no global Pi install, no real credentials.
const sdkUrl = "data:text/javascript," + encodeURIComponent(`
export const CONFIG_DIR_NAME = '.pi';
export const credentials = new Map();
export const readStoredCredential = id => credentials.get(id);
export const getAgentDir = () => '/nonexistent/pi-footer-test';
`);
registerHooks({
	resolve(specifier, context, next) {
		return specifier === "@earendil-works/pi-coding-agent"
			? { url: sdkUrl, shortCircuit: true }
			: next(specifier, context);
	},
});
const { credentials } = await import(sdkUrl);
const { default: extension } = await import("../src/usage.ts");

const jwt = (claims: object) =>
	`e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const appToken = () =>
	jwt({
		iss: "https://auth.openai.com",
		aud: "https://api.openai.com/v1",
		scope: "chatgpt.tokens.use.direct",
		client_id: "oaiapp_footer",
	});
const backendToken = () =>
	jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "account-footer" } });
const openai = { provider: "openai", id: "model", baseUrl: "https://api.openai.com/v1" };
const codex = {
	provider: "openai-codex",
	id: "codex",
	baseUrl: "https://chatgpt.com/backend-api",
};
const credit = {
	id: "credit-footer",
	reset_type: "codex_rate_limits",
	status: "available",
	is_supported_by_plan: true,
};
const usagePayload = (usedPercent: number) => ({
	rate_limit: {
		primary_window: { used_percent: usedPercent, limit_window_seconds: 604800 },
	},
});

type Pending = { resolve: (body: unknown) => void };

/** Theme stub: keeps the palette decision visible instead of emitting real escape codes. */
function themeStub() {
	const calls: [string, string][] = [];
	return {
		calls,
		fg: (color: string, text: string) => {
			calls.push([color, text]);
			return `<${color}>${text}</>`;
		},
	};
}

function fixture(options: { theme?: unknown } = {}) {
	credentials.clear();
	credentials.set("openai", { type: "oauth", access: appToken(), refresh: "refresh-app" });
	credentials.set("openai-codex", {
		type: "oauth",
		access: backendToken(),
		refresh: "refresh-backend",
		accountId: "account-footer",
	});
	const statuses: (string | undefined)[] = [];
	const ctx = {
		model: codex as { provider: string; id: string },
		hasUI: true,
		cwd: "/nonexistent/pi-footer-test",
		isProjectTrusted: () => false,
		modelRegistry: {
			getAll: () => [openai, codex],
			getAvailable: () => [openai, codex],
			isUsingOAuth: () => true,
			getProviderAuth: async (id: string) => ({
				auth: {
					apiKey: id === "openai" ? appToken() : backendToken(),
					headers: {},
					baseUrl: id === "openai" ? openai.baseUrl : codex.baseUrl,
				},
			}),
		},
		ui: {
			setStatus: (_key: string, value: string | undefined) => {
				statuses.push(value);
			},
			notify: () => {},
			select: async (): Promise<string | undefined> => undefined,
			...(options.theme ? { theme: options.theme } : {}),
		},
	};
	return { ctx, statuses };
}

/** Resolves as soon as the condition holds, so nothing depends on a fixed delay. */
async function waitFor(condition: () => boolean, label: string): Promise<void> {
	for (let turn = 0; turn < 2_000; turn += 1) {
		if (condition()) return;
		await new Promise((resolve) => setImmediate(resolve));
	}
	throw new Error(`timed out waiting for ${label}`);
}

/** Holds usage responses open so a test can inspect the footer mid-request. */
function stubFetch() {
	const pending: Pending[] = [];
	const requested: string[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url) => {
		const target = String(url);
		requested.push(target);
		if (target.endsWith("/wham/usage")) {
			return await new Promise<Response>((resolve) => {
				pending.push({
					resolve: (body) => resolve(new Response(JSON.stringify(body))),
				});
			});
		}
		if (target.endsWith("/rate-limit-reset-credits")) {
			return new Response(
				JSON.stringify({ available_count: 1, credits: [credit] }),
			);
		}
		throw new Error(`unexpected request: ${target}`);
	};
	return {
		pending,
		requested,
		restore() {
			globalThis.fetch = original;
		},
	};
}

test("the footer shows no request placeholder and swaps straight to fresh data", async (t) => {
	const f = fixture();
	const handlers = new Map<string, Function>();
	const { pending, requested, restore } = stubFetch();
	const baseNow = Date.now();
	try {
		extension({
			on: (name: string, handler: Function) => handlers.set(name, handler),
			registerCommand: () => {},
			events: { emit: () => {} },
		} as never);

		// First load: the request is in flight and the footer stays silent.
		handlers.get("session_start")!({}, f.ctx);
		await waitFor(() => pending.length === 1, "the startup usage request");
		assert.deepEqual(f.statuses, []);
		pending[0].resolve(usagePayload(18));
		await waitFor(() => f.statuses.length > 0, "the first statusline");
		assert.equal(f.statuses.at(-1), "1w 82%");
		assert.ok(!f.statuses.includes("usage …"));

		// Same model, cache expired: the old value stays up through the request.
		t.mock.method(Date, "now", () => baseNow + 6 * 60 * 1_000);
		await handlers.get("agent_settled")!({}, f.ctx);
		await waitFor(() => pending.length === 2, "the refresh usage request");
		assert.equal(f.statuses.at(-1), "1w 82%", "a refresh must not blank the footer");
		pending[1].resolve(usagePayload(42));
		await waitFor(() => f.statuses.at(-1) === "1w 58%", "the refreshed statusline");
		assert.ok(!f.statuses.includes("usage …"));
		assert.ok(
			!f.statuses.slice(f.statuses.indexOf("1w 82%"), -1).includes(undefined),
			"a same-model refresh must not clear the footer in between",
		);

		// A different provider must not keep the previous provider's numbers.
		const requestsBeforeSwitch = requested.length;
		f.ctx.model = { provider: "unknown-provider", id: "other" };
		await handlers.get("model_select")!({ model: f.ctx.model }, f.ctx);
		assert.equal(f.statuses.at(-1), undefined);
		assert.equal(requested.length, requestsBeforeSwitch);
	} finally {
		restore();
		handlers.get("session_shutdown")?.({}, f.ctx);
	}
});

test("a failed usage query clears the statusline instead of writing a placeholder", async (t) => {
	const f = fixture();
	const handlers = new Map<string, Function>();
	const original = globalThis.fetch;
	let failing = false;
	globalThis.fetch = async () =>
		failing
			? new Response("denied", { status: 403 })
			: new Response(JSON.stringify(usagePayload(18)));
	const baseNow = Date.now();
	try {
		extension({
			on: (name: string, handler: Function) => handlers.set(name, handler),
			registerCommand: () => {},
			events: { emit: () => {} },
		} as never);
		handlers.get("session_start")!({}, f.ctx);
		await waitFor(() => f.statuses.at(-1) === "1w 82%", "the first statusline");

		// Cache expired and the endpoint refuses: the line goes away, no error text.
		failing = true;
		t.mock.method(Date, "now", () => baseNow + 6 * 60 * 1_000);
		await handlers.get("agent_settled")!({}, f.ctx);
		await waitFor(() => f.statuses.at(-1) === undefined, "the cleared statusline");
		assert.deepEqual(
			f.statuses.filter((value) => value !== undefined && value !== "1w 82%"),
			[],
			"a failed query must not leave a status text behind",
		);
	} finally {
		globalThis.fetch = original;
		handlers.get("session_shutdown")?.({}, f.ctx);
	}
});

test("a provider without a usable credential shows no statusline", async () => {
	const f = fixture();
	const handlers = new Map<string, Function>();
	const original = globalThis.fetch;
	globalThis.fetch = async () => {
		throw new Error("no request may go out without a credential");
	};
	try {
		f.ctx.modelRegistry.getProviderAuth = async () => undefined;
		extension({
			on: (name: string, handler: Function) => handlers.set(name, handler),
			registerCommand: () => {},
			events: { emit: () => {} },
		} as never);
		handlers.get("session_start")!({}, f.ctx);
		await waitFor(() => f.statuses.length > 0, "the auth-unavailable clear");
		assert.deepEqual(f.statuses, [undefined]);
	} finally {
		globalThis.fetch = original;
		handlers.get("session_shutdown")?.({}, f.ctx);
	}
});

test("with a theme the footer is colored by remaining quota", async () => {
	const theme = themeStub();
	const f = fixture({ theme });
	const handlers = new Map<string, Function>();
	const { pending, restore } = stubFetch();
	try {
		extension({
			on: (name: string, handler: Function) => handlers.set(name, handler),
			registerCommand: () => {},
			events: { emit: () => {} },
		} as never);
		handlers.get("session_start")!({}, f.ctx);
		await waitFor(() => pending.length === 1, "the startup usage request");
		pending[0].resolve(usagePayload(85));
		await waitFor(() => f.statuses.length > 0, "the first statusline");
		// 15% left: label muted, percentage in the error tone.
		assert.equal(f.statuses.at(-1), "<muted>1w</> <error>15%</>");
		assert.deepEqual(theme.calls, [
			["muted", "1w"],
			["error", "15%"],
		]);
	} finally {
		restore();
		handlers.get("session_shutdown")?.({}, f.ctx);
	}
});
