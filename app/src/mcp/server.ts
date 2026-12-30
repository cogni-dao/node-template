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
import { agentMeHttp } from "@cogni/agent-grants/http";
import {
	routeAttribution,
	runAttribution,
	type WriteAttribution,
} from "@cogni/work-items";
import {
	createNodeMcpHandler,
	MCP_WRITE_TOOL_AUTHORITY,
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
import {
	EVENT_NAMES,
	failureFields,
	type RequestContext,
} from "@/shared/observability";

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
	const allowedMcpWriteTools = cliEntry?.allowedMcpWriteTools ?? [];
	const isWriteToolAllowedForRole = (toolName: string): boolean =>
		(allowedMcpWriteTools as readonly string[]).includes(toolName);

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
	const sandboxInstructions = sandboxSession
		? [
				"Session start: if <agent-contract> was not already injected by a session hook, call node_cognition_read once for mission, agent contract, goals, and domains; skip it when <agent-contract> is already in context.",
				"Knowledge: call knowledge_search(query) (domain optional) or knowledge_index(domain) before knowledge_read(id); paginate past 5 links with knowledge_citations(id, cursor); never guess atom ids.",
				"Work items: page with work_item_list + cursor, then read details with work_item_read(id, include, artifact).",
				allowedMcpWriteTools.length > 0
					? `Permitted write tools for this role (${sandboxSession.graphId}): ${allowedMcpWriteTools.join(", ")}.`
					: `Read-only session (${sandboxSession.graphId}): no write tools are permitted.`,
				"Writes & auth: call node_whoami to inspect actingPrincipalId, principalSlug, isAdmin status, and effective role-filtered grants.",
				"Errors: inspect status, code, retryable, issues, and action; never retry non-retryable 4xx without changing inputs.",
			].join("\n")
		: undefined;

	const sandboxWhoAmI: NodeMcpPorts["reads"]["node_whoami"] | undefined =
		sandboxSession
			? async (_args, { caller }) => {
					if (sandboxSession.principalClass === "unavailable") {
						return {
							status: 503,
							body: {
								error: "authz_unavailable",
								code: "authz_unavailable",
								retryable: true,
							},
						};
					}
					let targetPrincipalId: string;
					if (sandboxSession.principalClass === "human") {
						if (!sandboxSession.actingPrincipalId) {
							return {
								status: 403,
								body: {
									error: "policy_denied",
									code: "policy_denied",
									retryable: false,
									reason: "no_principal",
								},
							};
						}
						targetPrincipalId = sandboxSession.actingPrincipalId;
					} else if (sandboxSession.principalClass === "external") {
						targetPrincipalId = caller.userId;
					} else {
						return {
							status: 403,
							body: {
								error: "policy_denied",
								code: "policy_denied",
								retryable: false,
								reason: "unsupported_principal_class",
							},
						};
					}
					const container = getContainer();
					const res = await agentMeHttp(
						{
							onUnavailable: (routeId, error) =>
								log.error(
									{
										event: EVENT_NAMES.AGENT_ROLES_UNAVAILABLE,
										routeId,
										...failureFields(error),
									},
									EVENT_NAMES.AGENT_ROLES_UNAVAILABLE,
								),
						},
						{
							userId: targetPrincipalId,
							via: "bearer",
							authority: container.agentAuthority,
						},
					);
					if (res.status !== 200) {
						return { status: res.status, body: res.body };
					}
					const body = res.body as {
						grants?: readonly {
							readonly scope: string;
							readonly accountId: string | null;
							readonly since: string;
						}[];
						[key: string]: unknown;
					};
					const allowedScopes = new Set<string>();
					for (const toolName of allowedMcpWriteTools) {
						const capId = (
							MCP_WRITE_TOOL_AUTHORITY as Readonly<
								Record<string, string | undefined>
							>
						)[toolName];
						if (!capId) continue;
						const scope =
							ROUTE_ONLY_CAPABILITIES[capId]?.requires.scope ??
							container.toolBundle.find((bt) => bt.contract.name === capId)
								?.contract.requires?.scope;
						if (scope) allowedScopes.add(scope);
					}
					const effectiveGrants = (body.grants ?? []).filter(
						(grant) =>
							grant.accountId === null && allowedScopes.has(grant.scope),
					);
					return {
						status: 200,
						body: {
							...body,
							grants: effectiveGrants,
							actingPrincipalId: targetPrincipalId,
							principalSlug:
								sandboxSession.principalClass === "human"
									? (sandboxSession.principalSlug ?? null)
									: null,
							graphId: sandboxSession.graphId,
							requestedBy: caller.userId,
							allowedMcpWriteTools: [...allowedMcpWriteTools],
						},
					};
				}
			: undefined;

	const effectivePorts: NodeMcpPorts =
		sandboxSession && sandboxWhoAmI
			? {
					reads: {
						...ports.reads,
						node_whoami: sandboxWhoAmI,
					},
					writes: effectiveWrites,
				}
			: ports;

	return createNodeMcpHandler<WriteAttribution>({
		serverInfo: {
			name: `${getNodeName()}-mcp`,
			version: env.APP_BUILD_SHA ?? "dev",
		},
		...(sandboxInstructions ? { instructions: sandboxInstructions } : {}),
		...(sandboxSession ? { allowedWriteTools: allowedMcpWriteTools } : {}),
		...effectivePorts,
		authorizeRoute,
		routeAttribution: buildAttribution,
		log,
		allowedOrigins: env.APP_BASE_URL ? [env.APP_BASE_URL] : [],
	});
}
