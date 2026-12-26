// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/sandbox-workspace`
 * Purpose: Compose the sandbox shell capability (`core__sandbox_shell`) from server environment.
 * Scope: Thin composition over `@cogni/sandbox`: env keys in, capability out, tick readings to the event registry.
 *   Holds no transport or queue code.
 * Invariants:
 *   - NO_SECRETS_IN_CONTEXT: SANDBOX_EXECD_TOKEN resolved from env, never passed through tool params.
 *   - DERIVED_HOST: origin = SANDBOX_BASE_URL override, else derived from APP_BASE_URL + node slug.
 *   - UNCONFIGURED_IS_NULL: missing token or underivable origin returns null (the tool answers `unavailable`), never a guess.
 *   - RUN_FROM_THE_SCOPE: the run id comes from the execution scope the tool guard binds, never from tool params.
 *   - PUSH_TOKEN_PER_CALL: each call gets a 1-hour, one-repo GH_TOKEN minted by the operator; no GitHub key
 *     reaches the sandbox lease (`createSandboxPushTokenEnv` in `@cogni/sandbox`).
 * Side-effects: logs `adapter.sandbox.tick`
 * Links: packages/sandbox, services/sandbox/
 * @internal
 */

import type { SandboxShellCapability } from "@cogni/ai-tools";
import {
	createSandboxShellCapability as composeSandboxShellCapability,
	createSandboxAgentExecutor,
	createSandboxConcurrencyLimiter,
	createSandboxPushTokenEnv,
	deriveIsolatedServiceOrigin,
	ExecdSandboxClient,
	SANDBOX_SERVICE_NAME,
} from "@cogni/sandbox";

import { getExecutionScope } from "@/adapters/server";
import type { SandboxActorAuthorizer } from "@/bootstrap/node-admin-gate";
import type { ConnectionBrokerPort, GraphExecutorPort } from "@/ports";
import { getNodeName } from "@/shared/config";
import type { ServerEnv } from "@/shared/env";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";

const logger = makeLogger({ component: "SandboxShell" });
const agentLogger = makeLogger({ component: "SandboxAgentExecutor" });
const sharedSandboxAgentLimiter = createSandboxConcurrencyLimiter(6);

/** Resolve the sandbox origin this node's app should call, or null when unknown. */
export function resolveSandboxWorkspaceOrigin(
	env: Pick<ServerEnv, "SANDBOX_BASE_URL" | "APP_BASE_URL">,
	nodeSlug: string,
): string | null {
	if (env.SANDBOX_BASE_URL) return env.SANDBOX_BASE_URL;
	if (!env.APP_BASE_URL) return null;
	return deriveIsolatedServiceOrigin({
		appBaseUrl: env.APP_BASE_URL,
		nodeSlug,
		service: SANDBOX_SERVICE_NAME,
	});
}

/** Create the sandbox shell capability, or null when the token or origin is not configured. */
export function createSandboxShellCapability(
	env: ServerEnv,
): SandboxShellCapability | null {
	const accessToken = env.SANDBOX_EXECD_TOKEN;
	if (!accessToken) return null;
	const nodeSlug = getNodeName();
	const baseUrl = resolveSandboxWorkspaceOrigin(env, nodeSlug);
	if (!baseUrl) return null;
	return composeSandboxShellCapability({
		baseUrl,
		accessToken,
		runId: () => getExecutionScope().runId,
		callEnv: createSandboxPushTokenEnv({
			operatorKey: env.NODE_AI_OPERATOR_KEY,
			operatorUrl: env.COGNI_OPERATOR_URL,
			nodeSlug,
			onWarn: ({ adapter, errorCode }) =>
				logger.warn(
					{
						event: EVENT_NAMES.ADAPTER_SANDBOX_PUSH_TOKEN,
						adapter,
						error_code: errorCode,
					},
					EVENT_NAMES.ADAPTER_SANDBOX_PUSH_TOKEN,
				),
		}),
		onTick: (report) => {
			if ("errorCode" in report) {
				logger.warn(
					{
						event: EVENT_NAMES.ADAPTER_SANDBOX_TICK,
						error_code: report.errorCode,
					},
					EVENT_NAMES.ADAPTER_SANDBOX_TICK,
				);
			} else {
				logger.info(
					{ event: EVENT_NAMES.ADAPTER_SANDBOX_TICK, ...report },
					EVENT_NAMES.ADAPTER_SANDBOX_TICK,
				);
			}
		},
	});
}

/** Create a shared ExecdSandboxClient, or null when the token or origin is not configured. */
export function createSandboxExecdClient(
	env: ServerEnv,
): ExecdSandboxClient | null {
	const accessToken = env.SANDBOX_EXECD_TOKEN;
	if (!accessToken) return null;
	const baseUrl = resolveSandboxWorkspaceOrigin(env, getNodeName());
	if (!baseUrl) return null;
	return new ExecdSandboxClient({ baseUrl, accessToken });
}

/**
 * Create standardized GraphExecutorPort instances for `antigravity:agent` and `codex:agent`.
 * Credentials are resolved inside the executor via ConnectionBrokerPort (never stored on ExecutionScope).
 */
export function createSandboxAgentExecutors(params: {
	readonly env: ServerEnv;
	readonly client: ExecdSandboxClient;
	readonly broker: ConnectionBrokerPort;
	readonly authorizer: SandboxActorAuthorizer;
}): {
	readonly antigravity: GraphExecutorPort;
	readonly codex: GraphExecutorPort;
} {
	const callEnv = createSandboxPushTokenEnv({
		operatorKey: params.env.NODE_AI_OPERATOR_KEY,
		operatorUrl: params.env.COGNI_OPERATOR_URL,
		nodeSlug: getNodeName(),
		onWarn: ({ adapter, errorCode }) =>
			agentLogger.warn(
				{
					event: EVENT_NAMES.ADAPTER_SANDBOX_PUSH_TOKEN,
					adapter,
					error_code: errorCode,
				},
				EVENT_NAMES.ADAPTER_SANDBOX_PUSH_TOKEN,
			),
	});

	const onEvent = (audit: {
		event: "started" | "completed" | "denied";
		engine: string;
		runId: string;
		graphId: string;
		actorUserId?: string;
		reason?: string;
		exitCode?: number;
		durationMs?: number;
		error?: string;
	}) => {
		const { event: auditKind, ...auditRest } = audit;
		const eventName =
			auditKind === "started"
				? EVENT_NAMES.SANDBOX_AGENT_RUN_STARTED
				: auditKind === "denied"
					? EVENT_NAMES.SANDBOX_AGENT_RUN_DENIED
					: EVENT_NAMES.SANDBOX_AGENT_RUN_COMPLETED;
		const level =
			auditKind === "denied" ? "warn" : auditRest.error ? "error" : "info";
		agentLogger[level](
			{ event: eventName, outcome: auditKind, ...auditRest },
			eventName,
		);
	};

	const wrapScopedExecutor = (
		engine: "antigravity" | "codex",
	): GraphExecutorPort => {
		const port: GraphExecutorPort = {
			runGraph(req, ctx) {
				// Capture AsyncLocalStorage synchronously inside runInScope(); Node.js resolves ALS
				// inside an unstarted async generator from the external `.next()` call site.
				const scope = getExecutionScope();
				const tenantId = scope.billing.billingAccountId;
				const abortSignal = scope.abortSignal;
				const inner = createSandboxAgentExecutor({
					engine,
					client: params.client,
					limiter: sharedSandboxAgentLimiter,
					authorizeActor: (actorUserId) =>
						params.authorizer.authorize(actorUserId),
					getAbortSignal: () => abortSignal,
					callEnv,
					onEvent,
					resolveCredentials: async ({ req: innerReq, actorUserId }) => {
						const connectionId = innerReq.modelRef.connectionId;
						if (!connectionId) {
							throw new Error(
								`${engine === "antigravity" ? "Antigravity" : "Codex"} connectionId is required`,
							);
						}
						const conn = await params.broker.resolve(connectionId, {
							actorId: actorUserId,
							tenantId,
						});
						if (engine === "antigravity") {
							if (
								conn.provider !== "google-antigravity" ||
								!conn.credentials.rawBundle
							) {
								throw new Error(
									"Resolved connection is not a valid google-antigravity credential",
								);
							}
							if (conn.credentials.rawBundle.format !== "agy-home-v1") {
								throw new Error(
									"Unsupported Antigravity credential bundle format",
								);
							}
							return {
								kind: "antigravity",
								bundle: {
									format: "agy-home-v1",
									files: conn.credentials.rawBundle.files,
								},
							};
						}
						if (
							conn.provider !== "openai-chatgpt" ||
							!conn.credentials.accessToken
						) {
							throw new Error(
								"Resolved connection is not a valid openai-chatgpt credential",
							);
						}
						return {
							kind: "codex",
							accessToken: conn.credentials.accessToken,
							...(conn.credentials.refreshToken
								? { refreshToken: conn.credentials.refreshToken }
								: {}),
							...(conn.credentials.idToken
								? { idToken: conn.credentials.idToken }
								: {}),
							...(conn.credentials.accountId
								? { accountId: conn.credentials.accountId }
								: {}),
						};
					},
				});
				return (inner as unknown as GraphExecutorPort).runGraph(req, ctx);
			},
		};
		return port;
	};

	return {
		antigravity: wrapScopedExecutor("antigravity"),
		codex: wrapScopedExecutor("codex"),
	};
}
