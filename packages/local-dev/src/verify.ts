// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/verify`
 * Purpose: Read-only HTTP verification for a running local node stack (`pnpm dev:verify`).
 * Scope: Checks homepage compilation, `/version`, `/readyz?deep=1`, worker `/readyz`, gateway `/v1/models`,
 *   LangGraph Studio discovery + node registry parity, and fixture-tolerant knowledge/work-item reads.
 * Invariants:
 *   - PORTABLE_NO_GRAPH_NAME: discovers Studio graphs dynamically and asserts parity against `/api/v1/ai/agents`.
 *   - LOOPBACK_ONLY: rejects non-loopback probe targets.
 *   - DOLTGRES_SKIP_WHEN_UNSET: when `DOLTGRES_URL` is unset and no explicit fixture ID is provided,
 *     HTTP 503 records `{ skipped: "DOLTGRES_URL unset" }` and HTTP 403 records
 *     `{ skipped: "DOLTGRES_URL unset (read scope not granted to fresh local identity)" }`;
 *     when `DOLTGRES_URL` is set or an explicit fixture ID is provided, HTTP 503 and 403 fail.
 * Side-effects: IO (read-only loopback HTTP calls; JSON summary).
 * Links: local-dev-package-design, https://cognidao.org/knowledge/local-agent-development
 * @public
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { readDeclaredStudioGraphs, resolvePrimaryCheckout } from "./config";
import { discoverStackStates } from "./stack-state";

export interface VerifyCheckResult {
	name: string;
	ok: boolean;
	ms: number;
	reason?: string;
	[key: string]: unknown;
}

export interface VerifyReport {
	ok: boolean;
	observedAt: string;
	scope: string;
	checks: VerifyCheckResult[];
}

export interface VerifyOptions {
	root?: string;
	app?: string;
	worker?: string;
	langgraph?: string;
	gateway?: string;
	identity?: string;
	knowledge?: string;
	workItem?: string;
	doltgresConfigured?: boolean;
	skipStudio?: boolean;
	apiKey?: string;
	litellmMasterKey?: string;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function assertLoopbackOrigin(
	value: string | undefined,
	label: string,
): string {
	if (!value) {
		throw new Error(
			`${label} is required (set it in .env.local or pass --${label})`,
		);
	}
	const url = new URL(value);
	if (
		url.protocol !== "http:" ||
		!LOOPBACK_HOSTS.has(url.hostname) ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	) {
		throw new Error(`${label} must be an HTTP loopback origin`);
	}
	return url.origin;
}

class HttpStatusError extends Error {
	readonly status: number;
	constructor(status: number) {
		super(`HTTP ${status}`);
		this.status = status;
	}
}

class ActionableVerifyError extends Error {}

function fingerprint(text: unknown): { bytes: number; sha256: string } {
	if (typeof text !== "string" || !text.trim()) {
		throw new Error("Missing body");
	}
	return {
		bytes: Buffer.byteLength(text),
		sha256: createHash("sha256").update(text).digest("hex"),
	};
}

async function resolveOptionalDoltgresFixtureId(
	explicitId: string | undefined,
	doltgresConfigured: boolean,
	fetchList: () => Promise<{ items?: Array<{ id: string }> }>,
): Promise<{ id?: string; skipped?: string }> {
	if (explicitId) return { id: explicitId };
	try {
		const list = await fetchList();
		return { id: list.items?.[0]?.id };
	} catch (error) {
		if (
			error instanceof HttpStatusError &&
			!doltgresConfigured &&
			(error.status === 503 || error.status === 403)
		) {
			return {
				skipped:
					error.status === 403
						? "DOLTGRES_URL unset (read scope not granted to fresh local identity)"
						: "DOLTGRES_URL unset",
			};
		}
		throw error;
	}
}

/** Run read-only local stack checks and return the structured JSON report. */
export async function verifyLocalStack(
	options: VerifyOptions = {},
): Promise<VerifyReport> {
	const root = resolve(options.root ?? process.cwd());
	const primaryEnvPath = resolve(resolvePrimaryCheckout(root), ".env.local");
	const envFilePath = existsSync(resolve(root, ".env.local"))
		? resolve(root, ".env.local")
		: primaryEnvPath;
	const fileEnv = existsSync(envFilePath)
		? parseEnv(readFileSync(envFilePath, "utf8"))
		: {};
	const mergedEnv = { ...process.env, ...fileEnv };
	const declaredStudioGraphs = readDeclaredStudioGraphs(root);
	let studioSkipReason: string | undefined;
	if (declaredStudioGraphs !== undefined && declaredStudioGraphs.length === 0) {
		studioSkipReason = "langgraph.json declares no Studio graphs";
	} else if (options.skipStudio === true) {
		studioSkipReason = "Studio disabled (--no-studio)";
	} else if (!options.langgraph) {
		const runningStudioOff = discoverStackStates(root).states.some(
			(s) =>
				(s.mode === "stack" || s.mode === "app") && s.studioEnabled === false,
		);
		if (runningStudioOff) {
			studioSkipReason =
				"Studio not started (in-process mode; pass --studio to enable)";
		}
	}

	const app = assertLoopbackOrigin(
		options.app ?? mergedEnv.APP_BASE_URL,
		"app",
	);
	const worker = assertLoopbackOrigin(
		options.worker ?? mergedEnv.SCHEDULER_WORKER_HEALTH_URL,
		"worker",
	);
	const langgraph = studioSkipReason
		? undefined
		: assertLoopbackOrigin(
				options.langgraph ?? mergedEnv.LANGGRAPH_DEV_URL,
				"langgraph",
			);
	const gateway = assertLoopbackOrigin(
		options.gateway ?? mergedEnv.LITELLM_BASE_URL,
		"gateway",
	);

	const defaultIdentity = resolve(root, ".context/local-dev-identity.json");
	const identityPath =
		options.identity !== undefined
			? resolve(root, options.identity)
			: existsSync(defaultIdentity)
				? defaultIdentity
				: undefined;
	const apiKey =
		options.apiKey ??
		(identityPath
			? (JSON.parse(readFileSync(identityPath, "utf8")) as { apiKey?: string })
					.apiKey
			: mergedEnv.COGNI_LOCAL_API_KEY);
	const litellmKey = options.litellmMasterKey ?? mergedEnv.LITELLM_MASTER_KEY;
	const doltgresConfigured =
		options.doltgresConfigured ?? Boolean(mergedEnv.DOLTGRES_URL);

	const appHeaders: Record<string, string> = apiKey
		? { Authorization: `Bearer ${apiKey}` }
		: {};
	const gatewayHeaders: Record<string, string> = litellmKey
		? { Authorization: `Bearer ${litellmKey}` }
		: {};
	const checks: VerifyCheckResult[] = [];

	async function request<T = unknown>(
		base: string,
		path: string,
		headers: Record<string, string> = {},
		body?: unknown,
	): Promise<T> {
		const response = await fetch(`${base}${path}`, {
			headers: {
				...headers,
				...(body ? { "Content-Type": "application/json" } : {}),
			},
			method: body ? "POST" : "GET",
			body: body ? JSON.stringify(body) : undefined,
			redirect: "error",
			signal: AbortSignal.timeout(
				base === app && path === "/" ? 180_000 : 60_000,
			),
		});
		if (!response.ok) throw new HttpStatusError(response.status);
		const text = await response.text();
		return (
			response.headers.get("content-type")?.includes("application/json")
				? JSON.parse(text)
				: text
		) as T;
	}

	async function check(
		name: string,
		run: () => Promise<Record<string, unknown>>,
	): Promise<void> {
		const started = Date.now();
		try {
			const proof = await run();
			checks.push({ name, ok: true, ms: Date.now() - started, ...proof });
		} catch (error) {
			const err = error as Error;
			const reason =
				err instanceof HttpStatusError || err instanceof ActionableVerifyError
					? err.message
					: err.name === "TimeoutError"
						? "timeout"
						: "unavailable or invalid response";
			checks.push({ name, ok: false, ms: Date.now() - started, reason });
		}
	}

	// Warm homepage SSR compilation first so Next.js dev compiles do not starve /readyz?deep=1's 3s probe budget.
	await check("browser homepage", async () => {
		const html = await request<string>(app, "/");
		if (typeof html !== "string" || !html.includes("<html")) {
			throw new Error("Missing browser document");
		}
		return { http: 200 };
	});

	await Promise.all([
		check("app version", async () => {
			const result = await request<{ version?: string; buildSha?: string }>(
				app,
				"/version",
			);
			if (!result.version) throw new Error("Missing version");
			return { version: result.version, buildSha: result.buildSha ?? null };
		}),
		check("worker readiness", async () => {
			const result = await request<string>(worker, "/readyz");
			if (result !== "ok") throw new Error("Unhealthy worker");
			return {};
		}),
		check("gateway models", async () => {
			const result = await request<{ data?: unknown[] }>(
				gateway,
				"/v1/models",
				gatewayHeaders,
			);
			if (!result.data?.length) throw new Error("Empty model catalog");
			return { modelCount: result.data.length };
		}),
		check("Studio graph discovery", async () => {
			if (studioSkipReason || !langgraph) {
				return { skipped: studioSkipReason ?? "Studio disabled" };
			}
			const info = await request<{
				version?: string;
				flags?: { langsmith?: boolean };
			}>(langgraph, "/info");
			const assistants = await request<Array<{ graph_id?: string }>>(
				langgraph,
				"/assistants/search",
				{},
				{ limit: 100 },
			);
			const graphs = [
				...new Set(assistants.map((a) => a.graph_id).filter(Boolean)),
			];
			if (graphs.length === 0) {
				throw new Error("No graph registered");
			}
			return {
				version: info.version,
				langsmith: info.flags?.langsmith === true,
				graphs,
			};
		}),
		check("authenticated node graph discovery", async () => {
			if (!apiKey) {
				throw new ActionableVerifyError(
					"Local identity required (create .context/local-dev-identity.json or pass --identity <path>)",
				);
			}
			if (studioSkipReason || !langgraph) {
				const registry = await request<{
					agents?: Array<{ agentId: string }>;
				}>(app, "/api/v1/ai/agents", appHeaders);
				const exposed = new Set((registry.agents ?? []).map((a) => a.agentId));
				const langgraphAgents = [...exposed].filter((id) =>
					id.startsWith("langgraph:"),
				);
				if (langgraphAgents.length === 0) {
					throw new Error("No LangGraph agent exposed");
				}
				return {
					exposedLanggraphAgents: langgraphAgents.length,
					studioSkipped: studioSkipReason ?? "Studio disabled",
				};
			}
			const [registry, assistants] = await Promise.all([
				request<{ agents?: Array<{ agentId: string }> }>(
					app,
					"/api/v1/ai/agents",
					appHeaders,
				),
				request<Array<{ graph_id?: string }>>(
					langgraph,
					"/assistants/search",
					{},
					{ limit: 100 },
				),
			]);
			const exposed = new Set((registry.agents ?? []).map((a) => a.agentId));
			const langgraphAgents = [...exposed].filter((id) =>
				id.startsWith("langgraph:"),
			);
			if (langgraphAgents.length === 0)
				throw new Error("No LangGraph agent exposed");
			const studioGraphs = [
				...new Set(
					assistants
						.map((a) => a.graph_id)
						.filter((g): g is string => Boolean(g)),
				),
			];
			const missing = studioGraphs.filter(
				(g) => !exposed.has(`langgraph:${g}`),
			);
			if (missing.length) {
				throw new Error(
					`Studio graphs not exposed by node: ${missing.join(", ")}`,
				);
			}
			return {
				exposedLanggraphAgents: langgraphAgents.length,
				studioGraphs: studioGraphs.length,
			};
		}),
		check("authenticated knowledge body", async () => {
			if (!apiKey) {
				throw new ActionableVerifyError(
					"Local identity required (create .context/local-dev-identity.json or pass --identity <path>)",
				);
			}
			const fixture = await resolveOptionalDoltgresFixtureId(
				options.knowledge,
				doltgresConfigured,
				() =>
					request<{ items?: Array<{ id: string }> }>(
						app,
						"/api/v1/knowledge?limit=1",
						appHeaders,
					),
			);
			if (fixture.skipped) return { skipped: fixture.skipped };
			if (!fixture.id) return { skipped: "no local knowledge fixture" };
			const result = await request<{ id: string; content: string }>(
				app,
				`/api/v1/knowledge/${encodeURIComponent(fixture.id)}`,
				appHeaders,
			);
			if (result.id !== fixture.id) throw new Error("Wrong source");
			return { id: fixture.id, body: fingerprint(result.content) };
		}),
		check("authenticated work-item body", async () => {
			if (!apiKey) {
				throw new ActionableVerifyError(
					"Local identity required (create .context/local-dev-identity.json or pass --identity <path>)",
				);
			}
			const fixture = await resolveOptionalDoltgresFixtureId(
				options.workItem,
				doltgresConfigured,
				() =>
					request<{ items?: Array<{ id: string }> }>(
						app,
						"/api/v1/work/items?limit=1",
						appHeaders,
					),
			);
			if (fixture.skipped) return { skipped: fixture.skipped };
			if (!fixture.id) return { skipped: "no local work-item fixture" };
			const result = await request<{
				id: string;
				revision: number;
				summary: string;
				outcome: string;
			}>(
				app,
				`/api/v1/work/items/${encodeURIComponent(fixture.id)}`,
				appHeaders,
			);
			if (result.id !== fixture.id) throw new Error("Wrong source");
			return {
				id: fixture.id,
				revision: result.revision,
				summary: fingerprint(result.summary),
				outcome: fingerprint(result.outcome),
			};
		}),
	]);

	// Run /readyz?deep=1 after concurrent route compilations finish so Turbopack does not starve its 3s probe budget.
	await check("deep readiness", async () => {
		const result = await request<{ status?: string }>(app, "/readyz?deep=1");
		if (result.status !== "healthy") throw new Error("Unhealthy");
		return { status: result.status };
	});

	return {
		ok: checks.every((item) => item.ok),
		observedAt: new Date().toISOString(),
		scope:
			"local startup only; no inference, billing-effect or agent-quality claim",
		checks,
	};
}

/** CLI entrypoint for `cogni-local-dev verify`. */
export async function runVerifyCli(
	argv: string[],
	root = process.cwd(),
): Promise<number> {
	const { values } = parseArgs({
		args: argv,
		options: {
			app: { type: "string" },
			worker: { type: "string" },
			langgraph: { type: "string" },
			gateway: { type: "string" },
			identity: { type: "string" },
			knowledge: { type: "string" },
			"work-item": { type: "string" },
			"no-studio": { type: "boolean" },
		},
	});

	const report = await verifyLocalStack({
		root,
		app: values.app,
		worker: values.worker,
		langgraph: values.langgraph,
		gateway: values.gateway,
		identity: values.identity,
		knowledge: values.knowledge,
		workItem: values["work-item"],
		skipStudio: values["no-studio"],
	});
	console.log(JSON.stringify(report, null, 2));
	return report.ok ? 0 : 1;
}
