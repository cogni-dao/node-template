// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/graph-executor.factory`
 * Purpose: Factory for creating GraphExecutorPort implementations with observability and billing.
 * Scope: Bridges app layer (facades) to adapters layer via bootstrap. Does NOT contain business logic.
 * Invariants:
 *   - Facade NEVER imports adapters directly (use this factory)
 *   - Per UNIFIED_GRAPH_EXECUTOR: all graph execution flows through GraphExecutorPort
 *   - Per ROUTING_BY_NAMESPACE_ONLY: NamespaceGraphRouter routes by graphId prefix via Map
 *   - Per LANGFUSE_INTEGRATION: ObservabilityGraphExecutorDecorator wraps for Langfuse traces
 *   - Per CALLBACK_WRITES_PLATFORM_RECEIPTS: UsageCommitDecorator validates usage_report events. Platform receipts via LiteLLM callback; BYO receipts committed directly.
 *   - Per CREDITS_ENFORCED_AT_EXECUTION_PORT: PreflightCreditCheckDecorator rejects runs with insufficient credits
 *   - MCP_NOT_SINGLETON: MCP connections use McpConnectionCache with reconnect-on-error + TTL backstop
 *   - MCP_RECONNECT_ON_ERROR: ErrorDetectingMcpToolSource invalidates cache on transport-level connection errors
 * Side-effects: global (module-scoped McpConnectionCache)
 * Links: container.ts, NamespaceGraphRouter, https://node-template.cognidao.org/knowledge/graph-execution-invariants, https://cognidao.org/knowledge/node-observability-finish-pass, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/mcp-control-plane.md
 * @public
 */

import type { SourceSystem, ToolSourcePort } from "@cogni/ai-core";
import { declaresSecretArgs } from "@cogni/ai-tools";
import type {
	ExecutionContext,
	GraphFinal,
	GraphRunRequest,
	GraphRunResult,
} from "@cogni/graph-execution-core";
import {
	BillingEnrichmentGraphExecutorDecorator,
	type CommitUsageFactFn,
	NamespaceGraphRouter,
	ObservabilityGraphExecutorDecorator,
	PreflightCreditCheckDecorator,
	UsageCommitDecorator,
} from "@cogni/graph-execution-host";
import type { UserId } from "@cogni/ids";
import {
	LANGGRAPH_CATALOG,
	loadMcpTools,
	McpToolSource,
	parseMcpConfigFromEnv,
} from "@cogni/langgraph-graphs";
import { createMemoryPersistence } from "@cogni/langgraph-graphs/inproc";
import { COGNI_SYSTEM_PRINCIPAL_USER_ID } from "@cogni/node-shared";
import type { WriteRunKind } from "@cogni/work-items";
import { trace } from "@opentelemetry/api";
import {
	type CompletionStreamFn,
	createLangGraphDevClient,
	InProcCompletionUnitAdapter,
	LangGraphDevProvider,
	LangGraphInProcProvider,
} from "@/adapters/server";
import {
	findExecutionScope,
	runInScope,
} from "@/adapters/server/ai/execution-scope";
import { resolveNodeSourceContext } from "@/adapters/server/ai/langgraph/inproc.provider";
import { createAntigravityNoProxyLlmService } from "@/adapters/server/ai/providers";
import { NODE_LOCAL_CATALOG } from "@/bootstrap/ai/secret-probe";
import {
	createSandboxAgentExecutors,
	resolveSandboxCatalogEntry,
} from "@/bootstrap/capabilities/sandbox-workspace";
import type {
	BillingContext,
	ConnectionBrokerPort,
	GraphExecutorPort,
	LlmService,
	ModelProviderResolverPort,
	PreflightCreditCheckFn,
} from "@/ports";
import { getNodeMission } from "@/shared/config/repoSpec.server";
import { serverEnv } from "@/shared/env";
import { makeLogger } from "@/shared/observability";
import {
	type AiAdapterDeps,
	getContainer,
	resolveAiAdapterDeps,
} from "./container";

// Working memory is process-shared; each invocation owns its checkpoint saver.
let memoryStore:
	| Promise<Awaited<ReturnType<typeof createMemoryPersistence>>["store"]>
	| undefined;
async function getCogniPersistence() {
	memoryStore ??= createMemoryPersistence().then(({ store }) => store);
	return createMemoryPersistence(await memoryStore);
}

/**
 * Factory for creating NamespaceGraphRouter with all configured providers.
 * Per UNIFIED_GRAPH_EXECUTOR: all graph execution flows through GraphExecutorPort.
 * Per ROUTING_BY_NAMESPACE_ONLY: NamespaceGraphRouter routes by graphId namespace via Map.
 * Per CATALOG_SINGLE_SOURCE_OF_TRUTH: Provider imports catalog from @cogni/langgraph-graphs.
 * Per MUTUAL_EXCLUSION: Register exactly one langgraph provider (InProc XOR Dev) based on env.
 *
 * Architecture boundary: Facade calls this factory (app → bootstrap),
 * factory creates router (bootstrap → adapters). Facade never imports adapters.
 *
 * Static inner executor:
 *   NamespaceGraphRouter
 *
 * @param completionStreamFn - Feature function for LLM streaming (from features/ai)
 * @param userId - User ID for adapter dependency resolution
 * @returns GraphExecutorPort implementation with routing only
 */
export function createGraphExecutor(
	completionStreamFn: CompletionStreamFn,
	userId: UserId,
): GraphExecutorPort {
	const deps = resolveAiAdapterDeps(userId);

	// Per MUTUAL_EXCLUSION: choose provider based on LANGGRAPH_DEV_URL env
	const runtimeEnv = serverEnv();
	const devUrl =
		runtimeEnv.DEPLOY_ENVIRONMENT === "local" &&
		runtimeEnv.COGNI_LOCAL_INPROC === "true"
			? undefined
			: runtimeEnv.LANGGRAPH_DEV_URL;
	const langGraphProvider = devUrl
		? createDevProvider(devUrl)
		: createInProcProvider(deps, completionStreamFn);

	// Build namespace → provider map
	// Both LangGraphInProcProvider and LangGraphDevProvider expose providerId
	const providerId = (langGraphProvider as LangGraphInProcProvider).providerId;
	const providers = new Map<string, GraphExecutorPort>([
		[providerId, langGraphProvider],
	]);

	const container = getContainer();
	const sandboxExecutors =
		container.sandboxExecdClient && container.connectionBroker
			? createSandboxAgentExecutors({
					env: runtimeEnv,
					client: container.sandboxExecdClient,
					broker: container.connectionBroker,
					authorizer: container.sandboxActorAuthorizer,
					nodeId: container.nodeId,
					mission: getNodeMission(),
					...(container.knowledgeStorePort
						? { knowledgeStorePort: container.knowledgeStorePort }
						: {}),
				})
			: null;

	// Create namespace router for catalog agent namespaces (e.g. `langgraph:*`)
	const router = new NamespaceGraphRouter(
		providers,
		makeLogger({ component: "NamespaceGraphRouter" }),
	);

	// Orthogonal runtime dispatch: any catalog agent runs on LangGraph, Antigravity CLI, or Codex CLI
	// based on modelRef.providerKey and scope.sandboxRuntime (Agent != Runtime).
	return {
		runGraph(req: GraphRunRequest, ctx?: ExecutionContext): GraphRunResult {
			const isAntigravity = req.modelRef.providerKey === "antigravity";
			const isSandboxCodex =
				req.modelRef.providerKey === "codex" &&
				findExecutionScope()?.sandboxRuntime === "codex" &&
				sandboxExecutors !== null;
			if (isAntigravity || isSandboxCodex) {
				if (!resolveSandboxCatalogEntry(req.graphId)) {
					return {
						stream: (async function* () {
							yield {
								type: "error" as const,
								error: "not_found" as const,
							};
							yield { type: "done" as const };
						})(),
						final: Promise.resolve({
							ok: false,
							runId: req.runId,
							requestId: ctx?.requestId ?? req.runId,
							error: "not_found" as const,
						}),
					};
				}
				if (!sandboxExecutors) {
					return {
						stream: (async function* () {
							yield {
								type: "error" as const,
								error: "provider_unavailable" as const,
							};
							yield { type: "done" as const };
						})(),
						final: Promise.resolve({
							ok: false,
							runId: req.runId,
							requestId: ctx?.requestId ?? req.runId,
							error: "provider_unavailable" as const,
						}),
					};
				}
				return isAntigravity
					? sandboxExecutors.antigravity.runGraph(req, ctx)
					: sandboxExecutors.codex.runGraph(req, ctx);
			}
			return router.runGraph(req, ctx);
		},
	};
}

/**
 * Compose a per-run scoped executor.
 *
 * Bootstrap owns per-run wrapper composition so launchers do not construct ad hoc
 * scoped executors in facades or routes.
 *
 * Provider resolution happens here: the ModelProviderResolverPort resolves the
 * LlmService from req.modelRef BEFORE execution starts. No more llmServiceOverride
 * via AsyncLocalStorage — the resolved LlmService is set on the execution scope.
 */
export function createScopedGraphExecutor(params: {
	readonly executor: GraphExecutorPort;
	readonly billing: BillingContext;
	readonly preflightCheckFn: PreflightCreditCheckFn;
	readonly commitByoUsage: CommitUsageFactFn;
	readonly abortSignal?: AbortSignal;
	readonly broker?: ConnectionBrokerPort;
	readonly resolver: ModelProviderResolverPort;
	readonly actorId: string;
	/** The run record's kind (`graph_runs.run_kind`), read by the host that started the run; undefined when no record names one. */
	readonly runKind: WriteRunKind | undefined;
}): GraphExecutorPort {
	const container = getContainer();

	const enriched = new BillingEnrichmentGraphExecutorDecorator(
		params.executor,
		params.billing,
	);

	// Validate usage_report events; commit BYO receipts directly, defer platform to callback.
	const billed = new UsageCommitDecorator(
		enriched,
		container.log,
		params.commitByoUsage,
	);

	// Wrap with preflight credit check — uses provider resolver for billing policy
	const preflighted = new PreflightCreditCheckDecorator(
		billed,
		params.preflightCheckFn as import("@cogni/graph-execution-host").PreflightCreditCheckFn,
		params.billing.billingAccountId,
		params.resolver,
		container.log,
	);

	// Wrap with observability decorator for Langfuse traces (outermost)
	const observed = new ObservabilityGraphExecutorDecorator(
		preflighted,
		container.langfuse,
		{
			finalizationTimeoutMs: 15_000,
			getTraceId: () =>
				trace.getActiveSpan()?.spanContext().traceId ??
				"00000000000000000000000000000000",
			// Per LANGFUSE_NODE_ATTRIBUTION: stamp this node's identity on every trace.
			nodeId: container.nodeId,
		},
		container.log,
		params.billing.billingAccountId,
	);

	return {
		runGraph(req: GraphRunRequest, ctx?: ExecutionContext): GraphRunResult {
			// Resolve LlmService from provider BEFORE execution
			const provider = params.resolver.resolve(req.modelRef.providerKey);

			// Fail fast: connection-required providers must have connectionId + broker
			if (provider.requiresConnection) {
				if (!req.modelRef.connectionId) {
					throw new Error(
						`Provider "${req.modelRef.providerKey}" requires a connection but modelRef.connectionId is missing. ` +
							`Ensure the model picker sends connectionId and the status endpoint returns it.`,
					);
				}
				if (!params.broker) {
					throw new Error(
						`Provider "${req.modelRef.providerKey}" requires a connection but ConnectionBroker is not configured. ` +
							`Set CONNECTIONS_ENCRYPTION_KEY to enable BYO-AI.`,
					);
				}
			}

			if (req.modelRef.providerKey === "antigravity") {
				// AUTH_VIA_CAPABILITY_NOT_CONTEXT: never place raw ResolvedConnection on ExecutionScope.
				// SandboxAgentExecutor resolves credentials directly via ConnectionBrokerPort inside the run.
				return runGraphWithScope({
					executor: observed,
					req,
					...(ctx ? { ctx } : {}),
					billing: params.billing,
					llmService: createAntigravityNoProxyLlmService(),
					usageSource: provider.usageSource,
					runKind: params.runKind,
					sandboxRuntime: "antigravity",
					...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
				});
			}

			if (
				req.modelRef.providerKey === "codex" &&
				container.sandboxExecdClient &&
				container.connectionBroker &&
				req.modelRef.connectionId &&
				params.broker
			) {
				// Cohort-authorized Codex runs execute on the standardized sandbox CLI runtime
				// (with ConnectionBroker auto-refresh); other users fall through to CodexLlmAdapter.
				const broker = params.broker;
				const connectionId = req.modelRef.connectionId;
				let innerResult: GraphRunResult | undefined;
				let resolveOuterFinal: ((v: GraphFinal) => void) | undefined;
				const outerFinal = new Promise<GraphFinal>((r) => {
					resolveOuterFinal = r;
				});

				let outerSettled = false;
				const settleOuter = (value: GraphFinal) => {
					if (!outerSettled) {
						outerSettled = true;
						resolveOuterFinal?.(value);
					}
				};

				const stream = (async function* () {
					try {
						const sandboxAuthz = await container.sandboxActorAuthorizer
							.authorize(params.actorId)
							.catch(() => ({ ok: false as const }));
						if (sandboxAuthz.ok) {
							innerResult = runGraphWithScope({
								executor: observed,
								req,
								...(ctx ? { ctx } : {}),
								billing: params.billing,
								llmService: createAntigravityNoProxyLlmService(),
								usageSource: provider.usageSource,
								runKind: params.runKind,
								sandboxRuntime: "codex",
								...(params.abortSignal
									? { abortSignal: params.abortSignal }
									: {}),
							});
							yield* innerResult.stream;
							settleOuter(await innerResult.final);
							return;
						}

						let llmService: LlmService;
						try {
							const connection = await broker.resolve(connectionId, {
								actorId: params.actorId,
								tenantId: params.billing.billingAccountId,
							});
							llmService = provider.createLlmService(connection);
						} catch (err) {
							container.log.error(
								{
									connectionId,
									error: err instanceof Error ? err.message : String(err),
								},
								"Connection resolution failed",
							);
							yield {
								type: "error" as const,
								error:
									"internal" as import("@cogni/ai-core").AiExecutionErrorCode,
							};
							yield { type: "done" as const };
							settleOuter({
								ok: false,
								runId: req.runId,
								requestId: ctx?.requestId ?? req.runId,
								error:
									"internal" as import("@cogni/ai-core").AiExecutionErrorCode,
							});
							return;
						}

						innerResult = runGraphWithScope({
							executor: observed,
							req,
							...(ctx ? { ctx } : {}),
							billing: params.billing,
							llmService,
							usageSource: provider.usageSource,
							runKind: params.runKind,
							...(params.abortSignal
								? { abortSignal: params.abortSignal }
								: {}),
						});

						yield* innerResult.stream;
						settleOuter(await innerResult.final);
					} catch (err) {
						container.log.error(
							{
								runId: req.runId,
								error: err instanceof Error ? err.name : "unknown",
							},
							"Codex runtime dispatch failed",
						);
						yield {
							type: "error" as const,
							error:
								"internal" as import("@cogni/ai-core").AiExecutionErrorCode,
						};
						yield { type: "done" as const };
						settleOuter({
							ok: false,
							runId: req.runId,
							requestId: ctx?.requestId ?? req.runId,
							error:
								"internal" as import("@cogni/ai-core").AiExecutionErrorCode,
						});
					} finally {
						settleOuter({
							ok: false,
							runId: req.runId,
							requestId: ctx?.requestId ?? req.runId,
							error: "aborted" as import("@cogni/ai-core").AiExecutionErrorCode,
						});
					}
				})();

				return { stream, final: outerFinal };
			}

			if (
				provider.requiresConnection &&
				req.modelRef.connectionId &&
				params.broker
			) {
				// BYO path: resolve credentials async, then run graph with provider's LlmService.
				const broker = params.broker;
				const connectionId = req.modelRef.connectionId;
				let innerResult: GraphRunResult | undefined;
				let resolveOuterFinal: ((v: GraphFinal) => void) | undefined;
				const outerFinal = new Promise<GraphFinal>((r) => {
					resolveOuterFinal = r;
				});

				const stream = (async function* () {
					let llmService: LlmService;
					try {
						const connection = await broker.resolve(connectionId, {
							actorId: params.actorId,
							tenantId: params.billing.billingAccountId,
						});
						llmService = provider.createLlmService(connection);
					} catch (err) {
						container.log.error(
							{
								connectionId,
								error: err instanceof Error ? err.message : String(err),
							},
							"Connection resolution failed",
						);
						yield {
							type: "error" as const,
							error:
								"internal" as import("@cogni/ai-core").AiExecutionErrorCode,
						};
						yield { type: "done" as const };
						// biome-ignore lint/style/noNonNullAssertion: assigned synchronously in Promise constructor
						resolveOuterFinal!({
							ok: false,
							runId: req.runId,
							requestId: ctx?.requestId ?? req.runId,
							error:
								"internal" as import("@cogni/ai-core").AiExecutionErrorCode,
						});
						return;
					}

					innerResult = runGraphWithScope({
						executor: observed,
						req,
						...(ctx ? { ctx } : {}),
						billing: params.billing,
						llmService,
						usageSource: provider.usageSource,
						runKind: params.runKind,
						...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
					});

					yield* innerResult.stream;
					const f = await innerResult.final;
					// biome-ignore lint/style/noNonNullAssertion: assigned synchronously in Promise constructor
					resolveOuterFinal!(f);
				})();

				return { stream, final: outerFinal };
			}

			// Standard path: use provider's LlmService (no connection needed)
			const llmService = provider.createLlmService();
			return runGraphWithScope({
				executor: observed,
				req,
				...(ctx ? { ctx } : {}),
				billing: params.billing,
				llmService,
				usageSource: provider.usageSource,
				runKind: params.runKind,
				...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
			});
		},
	};
}

/**
 * Run a graph within an execution scope.
 *
 * This is the ONLY app-local launch entrypoint. Every launcher (chat, schedule,
 * webhook, review) calls this — never executor.runGraph() directly.
 *
 * Sets AsyncLocalStorage scope so static inner providers can read billing context
 * and the resolved LlmService.
 */
export function runGraphWithScope(params: {
	readonly executor: GraphExecutorPort;
	readonly req: GraphRunRequest;
	readonly ctx?: ExecutionContext;
	readonly billing: BillingContext;
	readonly llmService: LlmService;
	readonly usageSource: SourceSystem;
	/** The run record's kind, host-set. The scope carries it with the request's run id; without it a write carries no `Run:` line. */
	readonly runKind?: WriteRunKind | undefined;
	readonly sandboxRuntime?: "antigravity" | "codex";
	readonly abortSignal?: AbortSignal;
}): GraphRunResult {
	const { executor, req, ctx, billing, llmService, usageSource } = params;
	return runInScope(
		{
			billing,
			modelRef: req.modelRef,
			llmService,
			usageSource,
			runId: req.runId,
			...(params.runKind ? { runKind: params.runKind } : {}),
			...(params.sandboxRuntime
				? { sandboxRuntime: params.sandboxRuntime }
				: {}),
			// THREE_IDENTITIES: the authenticated caller is the subject, bearer agents included. The system
			// principal never acts as a subject; a run with no caller has none.
			...(ctx?.actorUserId && ctx.actorUserId !== COGNI_SYSTEM_PRINCIPAL_USER_ID
				? { subjectUserId: ctx.actorUserId }
				: {}),
			...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
		},
		() => executor.runGraph(req, ctx),
	);
}

// ---------------------------------------------------------------------------
// MCP connection cache — shared connection with reconnect-on-error + TTL backstop
// ---------------------------------------------------------------------------

const mcpLog = makeLogger({ component: "mcp-bootstrap" });

/**
 * Shared MCP connection cache with reconnect-on-error (correctness) and
 * TTL backstop (cleanup insurance for silent session expiry).
 *
 * This is the MVP seam — not the final control plane. Phase 1 replaces
 * `parseMcpConfigFromEnv()` with DB registry reads. The `getSource()` interface
 * stays the same. See https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/mcp-control-plane.md.
 *
 * Invariants:
 *   - MCP_NOT_SINGLETON: Connections have bounded lifetime, not forever cache
 *   - MCP_RECONNECT_ON_ERROR: Connection errors invalidate cache; next call reconnects
 *   - GRACEFUL_DEGRADATION: Failed connections → null → agents work without MCP tools
 */
class McpConnectionCache {
	private state: {
		source: ToolSourcePort;
		close: () => Promise<void>;
		createdAt: number;
	} | null = null;
	private connecting: Promise<ToolSourcePort | null> | null = null;

	constructor(private readonly ttlMs: number = 5 * 60 * 1000) {}

	/**
	 * Get MCP tool source, reconnecting if stale or on first access.
	 * Cache hit returns immediately. Cache miss or TTL expiry triggers reconnect.
	 * Concurrent callers coalesce on a single reconnect attempt.
	 */
	async getSource(): Promise<ToolSourcePort | null> {
		// Fast path: cached and within TTL
		if (this.state && Date.now() - this.state.createdAt < this.ttlMs) {
			return this.state.source;
		}
		// Coalesce concurrent reconnect attempts
		if (!this.connecting) {
			this.connecting = this.connect().finally(() => {
				this.connecting = null;
			});
		}
		return this.connecting;
	}

	/**
	 * Invalidate cached connection. Called on connection errors during tool exec.
	 * Next `getSource()` call will reconnect.
	 */
	invalidate(): void {
		if (this.state) {
			const { close } = this.state;
			this.state = null;
			// Fire-and-forget close of dead connection
			close().catch((err) =>
				mcpLog.warn({ err }, "Error closing stale MCP connection"),
			);
		}
	}

	/** Graceful shutdown. Call on SIGTERM/SIGINT. */
	async close(): Promise<void> {
		if (this.state) {
			mcpLog.info("Closing MCP server connections");
			try {
				await this.state.close();
			} catch (err) {
				mcpLog.error({ err }, "Error closing MCP connections");
			}
			this.state = null;
		}
	}

	private async connect(): Promise<ToolSourcePort | null> {
		// Close previous connection if any
		this.invalidate();

		const config = parseMcpConfigFromEnv();
		const serverNames = Object.keys(config);
		if (serverNames.length === 0) {
			mcpLog.warn(
				"No MCP servers configured — agents with mcpServerIds will have no tools",
			);
			return null;
		}

		mcpLog.info({ servers: serverNames }, "Connecting to MCP servers");
		try {
			const result = await loadMcpTools(config);
			const innerSource = new McpToolSource(result.tools);

			// Wrap with error detection — connection errors trigger cache invalidation
			const source = new ErrorDetectingMcpToolSource(innerSource, () =>
				this.invalidate(),
			);

			this.state = {
				source,
				close: () => result.close(),
				createdAt: Date.now(),
			};
			mcpLog.info(
				{
					toolCount: result.tools.length,
					toolNames: result.tools.map((t) => t.name),
				},
				"MCP tools connected",
			);
			return source;
		} catch (err) {
			mcpLog.error({ err }, "Failed to connect MCP tools; continuing without");
			return null;
		}
	}
}

/**
 * ToolSourcePort wrapper that detects connection errors during tool exec
 * and triggers cache invalidation for reconnect-on-error.
 *
 * The error is still thrown (toolRunner handles it) — but the cache is
 * invalidated so the next request gets a fresh connection.
 */
class ErrorDetectingMcpToolSource implements ToolSourcePort {
	constructor(
		private readonly delegate: McpToolSource,
		private readonly onConnectionError: () => void,
	) {}

	getBoundTool(
		toolId: string,
	): import("@cogni/ai-core").BoundToolRuntime | undefined {
		const bound = this.delegate.getBoundTool(toolId);
		if (!bound) return undefined;

		const onErr = this.onConnectionError;
		return {
			...bound,
			async exec(
				args: unknown,
				ctx: import("@cogni/ai-core").ToolInvocationContext,
				caps: import("@cogni/ai-core").ToolCapabilities,
			): Promise<unknown> {
				try {
					return await bound.exec(args, ctx, caps);
				} catch (err) {
					if (isConnectionError(err)) {
						mcpLog.warn(
							{ toolId, err },
							"MCP connection error — invalidating cache for reconnect",
						);
						onErr();
					}
					throw err;
				}
			},
		};
	}

	listToolSpecs(): readonly import("@cogni/ai-core").ToolSpec[] {
		return this.delegate.listToolSpecs();
	}

	hasToolId(toolId: string): boolean {
		return this.delegate.hasToolId(toolId);
	}
}

/** Detect transport-level connection errors (not application errors from MCP tools). */
function isConnectionError(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const m = err.message.toLowerCase();
	return (
		m.includes("econnrefused") ||
		m.includes("econnreset") ||
		m.includes("socket hang up") ||
		m.includes("fetch failed") ||
		m.includes("network error") ||
		m.includes("session not found")
	);
}

/** Module-scoped MCP cache instance */
let _mcpCache: McpConnectionCache | null = null;

function getMcpCache(): McpConnectionCache {
	if (!_mcpCache) {
		_mcpCache = new McpConnectionCache();
	}
	return _mcpCache;
}

/**
 * Close all MCP server connections. Call on process shutdown.
 * With HTTP transport, this disconnects the client (no subprocess cleanup needed).
 */
export async function closeMcpConnections(): Promise<void> {
	if (_mcpCache) {
		await _mcpCache.close();
		_mcpCache = null;
	}
}

/**
 * Create InProc provider for in-process graph execution.
 * Per CAPABILITY_INJECTION: toolSource contains real implementations with I/O.
 * MCP tools resolved via shared cache with reconnect-on-error.
 */
function createInProcProvider(
	deps: AiAdapterDeps,
	completionStreamFn: CompletionStreamFn,
): GraphExecutorPort {
	const container = getContainer();
	const inprocAdapter = new InProcCompletionUnitAdapter(
		deps,
		completionStreamFn,
	);

	const cache = getMcpCache();
	return new LangGraphInProcProvider(
		inprocAdapter,
		container.toolSource,
		() => cache.getSource(),
		container.toolBundle,
		async (required) =>
			resolveNodeSourceContext(
				required,
				container.nodeId,
				serverEnv().APP_BASE_URL,
				getNodeMission(),
				serverEnv().APP_BUILD_SHA,
				container.knowledgeStorePort,
			),
		getCogniPersistence,
		container.agentAuthority,
		NODE_LOCAL_CATALOG,
	);
}

/**
 * Create Dev provider for langgraph dev server execution.
 * Per MVP_DEV_ONLY: connects to langgraph dev (port 2024).
 */
function createDevProvider(apiUrl: string): LangGraphDevProvider {
	const client = createLangGraphDevClient({ apiUrl });
	const availableGraphs = Object.keys(LANGGRAPH_CATALOG);
	const secretToolIds = getContainer()
		.toolBundle.filter((bt) => declaresSecretArgs(bt.contract))
		.map((bt) => bt.contract.name);
	return new LangGraphDevProvider(client, { availableGraphs, secretToolIds });
}
