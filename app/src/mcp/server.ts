// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@mcp/server`
 * Purpose: Bind `@cogni-dao/node-mcp` to this node: the agent-grants door, direct-caller attribution, the request logger and the public origin.
 * Scope: Node binding only. The read and write ports come from the `/api/v1/mcp` route (`_ports.ts`), which owns the delegation to existing routes and handlers.
 * Invariants:
 *   - SAME_AUTHORITY_PLANE: direct callers use `agentAuthority.authorizeRoute`; sandbox CLI callers use
 *     dual-lock `authorize()` for `toolBundle` writes and `authorizeRoute({ via: "session" })` for `routeOnly`
 *     `knowledge.contribute` (after guarding `actingPrincipalId !== null`) for humans, own `agent_roles` for
 *     external agents, and fail-closed denial for system/unclassified principals. Sandbox CLI callers are
 *     hard-blocked (`403 policy_denied`) from `knowledge_contribution_merge` and `knowledge_contribution_close`.
 *   - DIRECT_CALLER_ATTRIBUTION: `routeAttribution` for direct callers; `runAttribution` for sandbox CLI callers.
 *   - ORIGIN_CHECK: `APP_BASE_URL` is the one origin accepted besides the request URL's own.
 * Side-effects: none at import; the returned handler does IO through the container and the ports.
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import {
	type AuthzDecision,
	authorize,
	composeAgentRoutes,
} from "@cogni/agent-grants";
import {
	routeAttribution,
	runAttribution,
	type WriteAttribution,
} from "@cogni/work-items";
import {
	createNodeMcpHandler,
	type NodeMcpDeps,
	type NodeMcpRequestContext,
} from "@cogni-dao/node-mcp";
import { sandboxMcpSessionStore } from "@/app/_lib/auth/sandbox-mcp-token";
import {
	type CliMcpWriteToolName,
	resolveCliAgentEntry,
} from "@/bootstrap/ai/cli-agent-catalog";
import { getContainer } from "@/bootstrap/container";
import { nodeExtensions } from "@/node-extensions";
import { getNodeName } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import type { RequestContext } from "@/shared/observability";

const ROUTE_ONLY_CAPABILITIES = composeAgentRoutes(
	nodeExtensions.routes,
).routeOnlyCapabilities;

const SANDBOX_FORBIDDEN_CONTRIB_RESULT = {
	status: 403,
	body: {
		error: "policy_denied",
		code: "policy_denied",
		retryable: false,
		action:
			"Sandbox CLI sessions cannot merge or close knowledge contributions; a human admin resolves contributions on the hub.",
	},
};

const SANDBOX_ROLE_TOOL_DENIED_RESULT = {
	status: 403,
	body: {
		error: "policy_denied",
		code: "policy_denied",
		retryable: false,
		reason: "role_tool_denied",
		action:
			"This sandbox CLI agent role is not permitted to invoke this MCP write tool.",
	},
};

const SANDBOX_ROLE_SCOPED_WRITE_TOOLS: readonly CliMcpWriteToolName[] = [
	"work_item_create",
	"work_item_update",
	"work_item_artifact_record",
	"knowledge_contribution_create",
	"knowledge_contribution_commit",
];

export type NodeMcpPorts = Pick<
	NodeMcpDeps<WriteAttribution>,
	"reads" | "writes"
>;

/** One MCP request's handler over this node's ports. Cheap to build: per request, so ports can close over the request's session. */
export function createNodeMcpServer(
	ports: NodeMcpPorts,
	log: RequestContext["log"],
): (request: Request, context: NodeMcpRequestContext) => Promise<Response> {
	const env = serverEnv();
	const sandboxSession = sandboxMcpSessionStore.getStore();
	const cliEntry = sandboxSession
		? resolveCliAgentEntry(sandboxSession.graphId)
		: undefined;
	const isWriteToolAllowedForRole = (toolName: string): boolean =>
		Boolean(
			cliEntry &&
				(cliEntry.allowedMcpWriteTools as readonly string[]).includes(toolName),
		);

	const authorizeRoute: NodeMcpDeps<WriteAttribution>["authorizeRoute"] =
		sandboxSession
			? async (input): Promise<AuthzDecision> => {
					const mcpToolName = input.routeId.startsWith("mcp.")
						? input.routeId.slice(4)
						: null;
					if (!mcpToolName || !isWriteToolAllowedForRole(mcpToolName)) {
						return {
							decision: "deny",
							code: "policy_denied",
							reason: "role_tool_denied",
						};
					}
					const container = getContainer();
					const { agentAuthority } = container;
					if (sandboxSession.principalClass === "unavailable") {
						return {
							decision: "deny",
							code: "authz_unavailable",
							reason: "principal_lookup_failed",
						};
					}
					if (sandboxSession.principalClass === "external") {
						// External agents hold only their own agent_roles grants — zero escalation.
						return agentAuthority.authorizeRoute({ ...input, via: "bearer" });
					}
					if (sandboxSession.principalClass === "human") {
						if (!sandboxSession.actingPrincipalId) {
							return {
								decision: "deny",
								code: "policy_denied",
								reason: "no_principal",
							};
						}
						const routeOnly = ROUTE_ONLY_CAPABILITIES[input.toolId];
						if (routeOnly) {
							return agentAuthority.authorizeRoute({
								...input,
								via: "session",
							});
						}
						const requires = container.toolBundle.find(
							(bt) => bt.contract.name === input.toolId,
						)?.contract.requires;
						if (!requires) {
							return {
								decision: "deny",
								code: "policy_denied",
								reason: "no_requires",
							};
						}
						const principalId = sandboxSession.actingPrincipalId;
						let decision: AuthzDecision;
						try {
							decision = await agentAuthority.guardDeps.withStore((store) =>
								authorize(store, agentAuthority.guardDeps.adminCheck, {
									principalId,
									subjectUserId: input.userId,
									requires,
								}),
							);
						} catch (err) {
							log.warn(
								{
									event: "mcp.sandbox_authz_store_error",
									error: err instanceof Error ? err.name : "unknown",
								},
								"mcp.sandbox_authz_store_error",
							);
							decision = {
								decision: "deny",
								code: "authz_unavailable",
								reason: "store_unavailable",
							};
						}
						agentAuthority.guardDeps.onDecision?.({
							principal: principalId,
							subject: input.userId,
							payer: null,
							tool: input.toolId,
							decision: decision.decision,
							code: decision.decision === "allow" ? "allowed" : decision.code,
							reason:
								decision.decision === "allow"
									? decision.basis
									: decision.reason,
							runId: sandboxSession.runId,
							route: input.routeId,
							account: null,
						});
						return decision;
					}
					return {
						decision: "deny",
						code: "policy_denied",
						reason: "unsupported_principal_class",
					};
				}
			: (input) => getContainer().agentAuthority.authorizeRoute(input);

	const buildAttribution = sandboxSession
		? (callerUserId: string): WriteAttribution =>
				runAttribution(
					{
						principalId: sandboxSession.actingPrincipalId ?? undefined,
						subjectUserId: callerUserId,
						runId: sandboxSession.runId,
						...(sandboxSession.runKind
							? { runKind: sandboxSession.runKind }
							: {}),
					},
					log,
				)
		: routeAttribution;

	const effectiveWrites: NodeMcpPorts["writes"] = sandboxSession
		? {
				...ports.writes,
				knowledge_contribution_merge: async () =>
					SANDBOX_FORBIDDEN_CONTRIB_RESULT,
				knowledge_contribution_close: async () =>
					SANDBOX_FORBIDDEN_CONTRIB_RESULT,
			}
		: ports.writes;
	if (sandboxSession) {
		const mutableWrites = effectiveWrites as Record<string, unknown>;
		for (const toolName of SANDBOX_ROLE_SCOPED_WRITE_TOOLS) {
			if (!isWriteToolAllowedForRole(toolName)) {
				mutableWrites[toolName] = async () => SANDBOX_ROLE_TOOL_DENIED_RESULT;
			}
		}
	}
	const effectivePorts: NodeMcpPorts = sandboxSession
		? {
				...ports,
				writes: effectiveWrites,
			}
		: ports;

	return createNodeMcpHandler<WriteAttribution>({
		serverInfo: {
			name: `${getNodeName()}-mcp`,
			version: env.APP_BUILD_SHA ?? "dev",
		},
		...effectivePorts,
		authorizeRoute,
		routeAttribution: buildAttribution,
		log,
		allowedOrigins: env.APP_BASE_URL ? [env.APP_BASE_URL] : [],
	});
}
