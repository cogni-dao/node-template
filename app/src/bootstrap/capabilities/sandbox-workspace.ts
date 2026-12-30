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
 *   - NO_DEAD_GRANT_TOGGLES: CLI roles listing `core__sandbox_shell` enforce `sandbox:exec` via `authorize()`
 *     against the acting internal principal before spawning the sandbox CLI.
 * Side-effects: logs `adapter.sandbox.tick`
 * Links: packages/sandbox, services/sandbox/, https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @internal
 */

import { type AuthzDecision, authorize } from "@cogni/agent-grants";
import type { AiEvent, AiExecutionErrorCode } from "@cogni/ai-core";
import {
	SANDBOX_SHELL_NAME,
	type SandboxShellCapability,
	sandboxShellContract,
} from "@cogni/ai-tools";
import type {
	ExecutionContext,
	GraphExecutorPort,
	GraphRunRequest,
	GraphRunResult,
} from "@cogni/graph-execution-core";
import type { KnowledgeStorePort } from "@cogni/knowledge-store";
import { composeCogniPrompt, hostClockPrompt } from "@cogni/langgraph-graphs";
import {
	createSandboxShellCapability as composeSandboxShellCapability,
	createSandboxAgentExecutor,
	createSandboxConcurrencyLimiter,
	createSandboxPushTokenEnv,
	ExecdSandboxClient,
	SANDBOX_REPO_REF_RE,
	type SandboxAiEvent,
} from "@cogni/sandbox";
import { resolvePrRepoPin } from "@cogni/work-items";

import { getExecutionScope } from "@/adapters/server";
import { resolveNodeSourceContext } from "@/adapters/server/ai/langgraph/inproc.provider";
import { issueSandboxMcpToken } from "@/app/_lib/auth/sandbox-mcp-token";
import type { AgentToolAuthority } from "@/bootstrap/agent-authority";
import { resolveCliAgentEntry } from "@/bootstrap/ai/cli-agent-catalog";
import { resolveSandboxWorkspaceOrigin } from "@/bootstrap/capabilities/sandbox-origin";
import type { SandboxActorAuthorizer } from "@/bootstrap/node-admin-gate";

export { resolveSandboxWorkspaceOrigin };

import type { ConnectionBrokerPort } from "@/ports";
import { getNodeName } from "@/shared/config";
import type { ServerEnv } from "@/shared/env";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";

export function graphErrorRunResult(
	runId: string,
	requestId: string,
	code: AiExecutionErrorCode,
): GraphRunResult {
	return {
		stream: (async function* () {
			yield { type: "error" as const, error: code };
			yield { type: "done" as const };
		})(),
		final: Promise.resolve({
			ok: false,
			runId,
			requestId,
			error: code,
		}),
	};
}

function toAiEvent(ev: SandboxAiEvent): AiEvent {
	switch (ev.type) {
		case "tool_call_result":
			return {
				type: "tool_call_result",
				toolCallId: ev.toolCallId,
				result: { output: ev.result },
				...(ev.isError !== undefined ? { isError: ev.isError } : {}),
			};
		case "error":
			return { type: "error", error: ev.error };
		case "done":
			return {
				type: "done",
				...(ev.usage
					? {
							usage: {
								promptTokens: ev.usage.promptTokens,
								completionTokens: ev.usage.completionTokens,
							},
						}
					: {}),
				...(ev.finishReason ? { finishReason: ev.finishReason } : {}),
			};
		case "usage_report":
			return { type: "usage_report", fact: ev.fact };
		default:
			return ev;
	}
}

function adaptSandboxExecutorToGraphPort(
	inner: ReturnType<typeof createSandboxAgentExecutor>,
): GraphExecutorPort {
	return {
		runGraph(req: GraphRunRequest, ctx?: ExecutionContext): GraphRunResult {
			const sandboxResult = inner.runGraph(
				{
					runId: req.runId,
					graphId: req.graphId,
					messages: req.messages.map((m) => ({
						role: m.role,
						content:
							typeof m.content === "string"
								? m.content
								: JSON.stringify(m.content),
					})),
					modelRef: {
						providerKey: req.modelRef.providerKey,
						modelId: req.modelRef.modelId,
						...(req.modelRef.connectionId
							? { connectionId: req.modelRef.connectionId }
							: {}),
					},
				},
				{
					...(ctx?.actorUserId ? { actorUserId: ctx.actorUserId } : {}),
					...(ctx?.requestId ? { requestId: ctx.requestId } : {}),
				},
			);
			return {
				stream: (async function* () {
					for await (const ev of sandboxResult.stream) {
						yield toAiEvent(ev);
					}
				})(),
				final: sandboxResult.final,
			};
		},
	};
}

const SANDBOX_CLI_INSTRUCTIONS =
	"You are running inside this node's sandbox with its `cogni-node` MCP server connected at `/api/v1/mcp` with role-scoped tools (`close` and `merge` are omitted from `tools/list` and hard-blocked). " +
	"Load relevant skills or knowledge via `skill_read` / `knowledge_read` before acting, record work-item artifacts before advancing status when permitted, " +
	"and never echo secrets or tokens.";

function renderGoverningIndexSection(
	index:
		| readonly { readonly id: string; readonly useWhen: string }[]
		| undefined,
): string | undefined {
	if (!index || index.length === 0) return undefined;
	const lines = [
		"## Node Governing Index",
		"Use the `cogni-node` MCP tools (`skill_read` or `knowledge_read`) to load full bodies before acting:",
		"| id | useWhen |",
		"| --- | --- |",
		...index.map(
			(row) =>
				`| \`${row.id}\` | ${row.useWhen.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`,
		),
	];
	return lines.join("\n");
}

const logger = makeLogger({ component: "SandboxShell" });
const agentLogger = makeLogger({ component: "SandboxAgentExecutor" });
const sharedSandboxAgentLimiter = createSandboxConcurrencyLimiter(6);

/** Resolve the node's validated non-secret `owner/repo` fallback for sandbox checkouts (`WORK_ITEMS_PR_REPO` first, else repo-spec source ref). */
export function resolveNodeRepo(
	env: Pick<ServerEnv, "WORK_ITEMS_PR_REPO">,
	sourceRepoFallback?: string | null,
): string | null {
	const pinned = resolvePrRepoPin(env.WORK_ITEMS_PR_REPO).repos.find((repo) =>
		SANDBOX_REPO_REF_RE.test(repo),
	);
	if (pinned) return pinned;
	const candidate = sourceRepoFallback?.trim();
	return candidate && SANDBOX_REPO_REF_RE.test(candidate) ? candidate : null;
}

/** Create the sandbox shell capability, or null when the token or origin is not configured. */
export function createSandboxShellCapability(
	env: ServerEnv,
	nodeRepo?: string | null,
): SandboxShellCapability | null {
	const accessToken = env.SANDBOX_EXECD_TOKEN;
	if (!accessToken) return null;
	const nodeSlug = getNodeName();
	const baseUrl = resolveSandboxWorkspaceOrigin(env, nodeSlug);
	if (!baseUrl) return null;
	const fallbackRepo =
		nodeRepo && SANDBOX_REPO_REF_RE.test(nodeRepo) ? nodeRepo : undefined;
	return composeSandboxShellCapability({
		baseUrl,
		accessToken,
		runId: () => getExecutionScope().runId,
		callEnv: createSandboxPushTokenEnv({
			operatorKey: env.NODE_AI_OPERATOR_KEY,
			operatorUrl: env.COGNI_OPERATOR_URL,
			nodeSlug,
			...(fallbackRepo ? { fallbackRepo } : {}),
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
 * Create standardized GraphExecutorPort executors for `cli:*` agents running unmodified `agy` or `codex` CLIs.
 * Only entries registered in `CLI_AGENT_CATALOG` resolve prompts or MCP tokens — guarded `langgraph:*`
 * duties never receive sandbox CLI execution or MCP tokens.
 * Credentials are resolved inside the executor via ConnectionBrokerPort (never stored on ExecutionScope).
 */
export function createSandboxAgentExecutors(params: {
	readonly env: ServerEnv;
	readonly client: ExecdSandboxClient;
	readonly broker: ConnectionBrokerPort;
	readonly authorizer: SandboxActorAuthorizer;
	readonly agentAuthority: Pick<
		AgentToolAuthority,
		"principalClass" | "resolvePrincipal" | "guardDeps"
	>;
	readonly nodeId?: string;
	readonly nodeRepo?: string | null;
	readonly mission?: string | null;
	readonly knowledgeStorePort?: KnowledgeStorePort;
}): {
	readonly antigravity: GraphExecutorPort;
	readonly codex: GraphExecutorPort;
} {
	const readOnlyRepo =
		params.nodeRepo && SANDBOX_REPO_REF_RE.test(params.nodeRepo)
			? params.nodeRepo
			: null;
	const callEnv = createSandboxPushTokenEnv({
		operatorKey: params.env.NODE_AI_OPERATOR_KEY,
		operatorUrl: params.env.COGNI_OPERATOR_URL,
		nodeSlug: getNodeName(),
		...(readOnlyRepo ? { fallbackRepo: readOnlyRepo } : {}),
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
		sessionId?: string;
		cognitionLoaded?: boolean;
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

	const readOnlyCallEnv = readOnlyRepo
		? async () => ({ GH_REPO: readOnlyRepo })
		: undefined;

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
				const runKind = scope.runKind;
				const appBaseUrl = params.env.APP_BASE_URL;
				const cliEntry = resolveCliAgentEntry(req.graphId);
				const roleCallEnv = cliEntry?.allowPushToken
					? callEnv
					: readOnlyCallEnv;
				const inner = createSandboxAgentExecutor({
					engine,
					client: params.client,
					limiter: sharedSandboxAgentLimiter,
					authorizeActor: async (actorUserId) => {
						const actorDecision =
							await params.authorizer.authorize(actorUserId);
						if (!actorDecision.ok) return actorDecision;
						if (!cliEntry) {
							return { ok: false, reason: "unknown_cli_role" };
						}
						if (!cliEntry.toolIds.includes(SANDBOX_SHELL_NAME)) {
							return { ok: true };
						}
						let principalClass: string;
						try {
							principalClass =
								await params.agentAuthority.principalClass(actorUserId);
						} catch (err) {
							agentLogger.warn(
								{
									event: "sandbox.agent.bootstrap_warn",
									phase: "sandbox_authz",
									runId: req.runId,
									error: err instanceof Error ? err.name : "unknown",
								},
								"sandbox.agent.bootstrap_warn",
							);
							return { ok: false, reason: "authz_unavailable" };
						}
						if (principalClass === "external") {
							return { ok: true };
						}
						if (principalClass !== "human") {
							return { ok: false, reason: "unsupported_principal_class" };
						}
						if (!cliEntry.principal) {
							return { ok: false, reason: "no_principal" };
						}
						const sandboxRequires = sandboxShellContract.requires;
						if (!sandboxRequires) {
							return { ok: false, reason: "no_requires" };
						}
						let principalId: string | null;
						try {
							principalId = await params.agentAuthority.resolvePrincipal(
								cliEntry.principal,
							);
						} catch (err) {
							agentLogger.warn(
								{
									event: "sandbox.agent.bootstrap_warn",
									phase: "sandbox_authz",
									runId: req.runId,
									error: err instanceof Error ? err.name : "unknown",
								},
								"sandbox.agent.bootstrap_warn",
							);
							return { ok: false, reason: "authz_unavailable" };
						}
						if (!principalId) {
							return { ok: false, reason: "no_principal" };
						}
						let decision: AuthzDecision;
						try {
							decision = await params.agentAuthority.guardDeps.withStore(
								(store) =>
									authorize(store, params.agentAuthority.guardDeps.adminCheck, {
										principalId,
										subjectUserId: actorUserId,
										requires: sandboxRequires,
									}),
							);
						} catch (err) {
							agentLogger.warn(
								{
									event: "sandbox.agent.bootstrap_warn",
									phase: "sandbox_authz",
									runId: req.runId,
									error: err instanceof Error ? err.name : "unknown",
								},
								"sandbox.agent.bootstrap_warn",
							);
							decision = {
								decision: "deny",
								code: "authz_unavailable",
								reason: "store_unavailable",
							};
						}
						params.agentAuthority.guardDeps.onDecision?.({
							principal: principalId,
							subject: actorUserId,
							payer: tenantId,
							tool: SANDBOX_SHELL_NAME,
							decision: decision.decision,
							code: decision.decision === "allow" ? "allowed" : decision.code,
							reason:
								decision.decision === "allow"
									? decision.basis
									: decision.reason,
							runId: req.runId,
							route: null,
							account: null,
						});
						if (decision.decision !== "allow") {
							return {
								ok: false,
								reason:
									decision.code === "authz_unavailable"
										? "authz_unavailable"
										: decision.reason,
							};
						}
						return { ok: true };
					},
					getAbortSignal: () => abortSignal,
					...(roleCallEnv ? { callEnv: roleCallEnv } : {}),
					onEvent,
					onWarn: ({ phase, runId, error }) =>
						agentLogger.warn(
							{
								event: "sandbox.agent.bootstrap_warn",
								phase,
								runId,
								error,
							},
							"sandbox.agent.bootstrap_warn",
						),
					resolveSystemPrompt: async ({ req: innerReq }) => {
						const entry = resolveCliAgentEntry(innerReq.graphId);
						const sourceContext = params.nodeId
							? await resolveNodeSourceContext(
									false,
									params.nodeId,
									appBaseUrl,
									params.mission ?? null,
									params.env.APP_BUILD_SHA,
									params.knowledgeStorePort,
								).catch((err: unknown) => {
									agentLogger.warn(
										{
											event: "sandbox.agent.source_context_warn",
											error: err instanceof Error ? err.name : "unknown",
										},
										"sandbox.agent.source_context_warn",
									);
									return undefined;
								})
							: undefined;
						const governingSection = renderGoverningIndexSection(
							sourceContext?.governingIndex,
						);
						const agentBasePrompt =
							entry?.systemPrompt ?? SANDBOX_CLI_INSTRUCTIONS;
						return [
							composeCogniPrompt(agentBasePrompt, sourceContext?.mission),
							hostClockPrompt(new Date().toISOString()),
							governingSection,
						]
							.filter(Boolean)
							.join("\n\n");
					},
					resolveMcpConfig: async ({
						req: innerReq,
						actorUserId,
						timeoutSeconds,
					}) => {
						if (!appBaseUrl) return undefined;
						const entry = resolveCliAgentEntry(innerReq.graphId);
						// Fail closed: graphs without a declared CLI catalog principal never receive an MCP token.
						if (!entry?.principal) return undefined;
						return {
							url: new URL("/api/v1/mcp", appBaseUrl).toString(),
							token: issueSandboxMcpToken({
								userId: actorUserId,
								graphId: innerReq.graphId,
								principalSlug: entry.principal,
								runId: innerReq.runId,
								...(runKind ? { runKind } : {}),
								ttlSeconds: timeoutSeconds + 60,
							}),
						};
					},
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
				return adaptSandboxExecutorToGraphPort(inner).runGraph(req, ctx);
			},
		};
		return port;
	};

	return {
		antigravity: wrapScopedExecutor("antigravity"),
		codex: wrapScopedExecutor("codex"),
	};
}

/**
 * Namespace provider for `cli:*` agents registered with `NamespaceGraphRouter`.
 * Routes by `modelRef.providerKey` (`antigravity` or `codex`) and fails closed on unknown
 * `cli:*` IDs or non-CLI model providers.
 */
export function createCliHarnessExecutor(params: {
	readonly env: ServerEnv;
	readonly client: ExecdSandboxClient;
	readonly broker: ConnectionBrokerPort;
	readonly authorizer: SandboxActorAuthorizer;
	readonly agentAuthority: Pick<
		AgentToolAuthority,
		"principalClass" | "resolvePrincipal" | "guardDeps"
	>;
	readonly nodeId?: string;
	readonly nodeRepo?: string | null;
	readonly mission?: string | null;
	readonly knowledgeStorePort?: KnowledgeStorePort;
}): GraphExecutorPort {
	const executors = createSandboxAgentExecutors(params);
	return {
		runGraph(req: GraphRunRequest, ctx?: ExecutionContext): GraphRunResult {
			const requestId = ctx?.requestId ?? req.runId;
			if (!resolveCliAgentEntry(req.graphId)) {
				return graphErrorRunResult(req.runId, requestId, "not_found");
			}
			if (req.modelRef.providerKey === "antigravity") {
				return executors.antigravity.runGraph(req, ctx);
			}
			if (req.modelRef.providerKey === "codex") {
				return executors.codex.runGraph(req, ctx);
			}
			return graphErrorRunResult(req.runId, requestId, "invalid_request");
		},
	};
}
