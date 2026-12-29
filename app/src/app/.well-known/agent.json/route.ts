import {
	APPROVAL_FRAGMENT_KEY,
	APPROVAL_PAGE,
	resourceOfKind,
} from "@cogni/agent-grants";
import { REVOCABLE_KEY_PREFIX } from "@cogni/agent-grants/credentials";
import {
	ContributorActivityOutputSchema,
	EpochActivityOutputSchema,
	EpochContributorSummaryPageSchema,
	EpochOverviewSchema,
	PaginationQuerySchema,
	SettlementLifecycleOutputSchema,
} from "@cogni/attribution-ledger/contracts";
import type { PermissionCatalog } from "@cogni/agent-grants/host";
import {
	AGENT_PERMISSION_GUIDE_URL,
	AGENT_PERMISSIONS_HOW,
	AGENT_REGISTER_DESCRIPTION,
	agentAccessRequestCreateOperation,
	agentAccessRequestListOperation,
	agentMeOperation,
} from "@cogni/agent-grants/http";
import {
	GoalsProgressSchema,
	MetricComputeInputSchema,
	MetricHistoryInputSchema,
	MetricHistorySchema,
	MetricListInputSchema,
	MetricListResponseSchema,
	MetricObservationSchema,
	MetricSnapshotSchema,
	MetricViewSchema,
} from "@cogni-dao/metrics/contracts";
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/.well-known/agent.json`
 * Purpose: Discovery document for machine agents — publishes the register,
 *   runs, runStream, and completions URLs plus the auth scheme so external
 *   clients can bootstrap without hard-coding paths or reading docs.
 * Scope: Single GET handler. Honors `x-forwarded-host`/`x-forwarded-proto`
 *   from Caddy / k8s ingress so the published URLs are externally reachable
 *   (falling back to the raw Host header then request.url for local dev).
 *   Public endpoint — no auth.
 * Invariants:
 *   - NO_INTERNAL_BIND_ADDR: URLs must never expose `0.0.0.0:3000` or other
 *     in-pod addresses. Always derive origin from forwarded headers first.
 * Side-effects: none
 * Links: https://cognidao.org/knowledge/prove-node-agent-api
 * @public
 */

import { getContainer } from "@/bootstrap/container";
import { withRootSpan } from "@/bootstrap/otel";
import {
	createRequestContext,
	EVENT_NAMES,
	failureFields,
	logEvent,
	makeLogger,
	type RequestContext,
} from "@/shared/observability";
import {
	confirmAgentCredentialOperation,
	creditsSummaryOperation,
	knowledgeHistoryOperation,
	listAgentCredentialsOperation,
	registerAgentOperation,
	revokeAgentCredentialOperation,
	rotateAgentCredentialOperation,
	upgradeAgentCredentialOperation,
	workItemsArtifactGetOperation,
	workItemsArtifactsCreateOperation,
	workItemsArtifactsListOperation,
	workItemsClaimOperation,
	workItemsCoordinationOperation,
	workItemsCreateOperation,
	workItemsGetOperation,
	workItemsHeartbeatOperation,
	workItemsHistoryOperation,
	workItemsListOperation,
	workItemsPatchOperation,
	workItemsReleaseOperation,
} from "@cogni/node-contracts";
import {
	CORE_MCP_READ_TOOL_NAMES,
	MCP_SERVICE_GATED_WRITE_TOOLS,
	MCP_WRITE_TOOL_AUTHORITY,
	WEBMCP_TOOL_NAMES,
} from "@cogni-dao/node-mcp";
import { NextResponse } from "next/server";
import { publicOrigin } from "@/app/_lib/public-origin";
import { z } from "zod";
import {
	getNodeBrandColor,
	getNodeBrandIcon,
	getNodeHook,
	getNodeId,
	getNodeMission,
	getNodeName,
	getNodeThumbnail,
} from "@/shared/config/repoSpec.server";
import { serverEnv } from "@/shared/env";

export const runtime = "nodejs";


/** After a failed container read, the route answers identity-only for this long before it tries again, so a down container is not rebuilt on every public GET. */
const RETRY_AFTER_FAILURE_MS = 30_000;
const epochPage = PaginationQuerySchema.partial();
const baseLog = makeLogger({ service: "cogni-template", route: "meta.agent_json" });
let lastFailureAt: number | undefined;

/**
 * The askable permissions from the authority the container builds. Identity discovery must not depend on the container: a failure answers `[]`, is logged, and
 * is retried after `RETRY_AFTER_FAILURE_MS`. Nothing is cached on failure.
 */
function askablePermissions(log: RequestContext["log"]): {
	permissions: PermissionCatalog["permissions"];
	degraded: boolean;
} {
	if (lastFailureAt !== undefined && Date.now() - lastFailureAt < RETRY_AFTER_FAILURE_MS) {
		return { permissions: [], degraded: true };
	}
	try {
		const permissions = getContainer().agentAuthority.permissions;
		lastFailureAt = undefined;
		return { permissions, degraded: false };
	} catch (error) {
		lastFailureAt = Date.now();
		log.error(
			{ ...failureFields(error), retryAfterMs: RETRY_AFTER_FAILURE_MS },
			"agent.json: permissions unavailable, answering identity only",
		);
		return { permissions: [], degraded: true };
	}
}

export async function GET(request: Request) {
	return withRootSpan(
		"GET meta.agent_json",
		{ route_id: "meta.agent_json" },
		async ({ traceId, span }) => {
			const ctx = createRequestContext(
				{ baseLog, clock: { now: () => new Date().toISOString() } },
				request,
				{ routeId: "meta.agent_json", traceId },
			);
			span.setAttribute("request_id", ctx.reqId);
			const env = serverEnv();
			const origin = publicOrigin(request);
			// DECLARED_ONCE_SHOWN_EVERYWHERE: rendered from the grant declarations on every read, never a copy table.
			// The authority's catalog is built once from the container's composed bundle and routes (core + node-local + node-extensions).
			const { permissions: askable, degraded } = askablePermissions(ctx.log);
			// Each askable permission says where its approval link opens, from its declared kind (an account permission: the person's profile; any
			// other: the node-admin page). The ask returns the link itself (`approvalUrl`); this is its shape, so an agent can plan before it asks.
			const permissions = askable.map((p) => ({
				...p,
				approvalLink: {
					page: `${origin}${APPROVAL_PAGE[resourceOfKind(p.kind)]}`,
					fragment: `#${APPROVAL_FRAGMENT_KEY}=<one-time token>`,
					decidedBy: resourceOfKind(p.kind) === "account" ? "the account owner" : "a node admin",
				},
			}));
			const actions = {
			readEpochOverview: {
				method: "GET",
				endpoint: `${origin}/api/v1/attribution/epochs?view=overview&limit={limit}&offset={offset}`,
				auth: { type: "bearer" },
				description: "Current epoch and a bounded page of history; omit optional pagination for defaults. Invalid pagination returns 400.",
				inputSchema: z.toJSONSchema(epochPage),
				outputSchema: z.toJSONSchema(EpochOverviewSchema),
			},
			readEpochContributors: {
				method: "GET",
				endpoint: `${origin}/api/v1/attribution/epochs/{id}/user-projections?view=summary&limit={limit}&offset={offset}`,
				auth: { type: "bearer" },
				description: "Node-scoped contributor summary, paged to 200; finalized epochs may require an unbounded historical read. Invalid input returns 400 and a missing epoch returns 404.",
				inputSchema: z.toJSONSchema(epochPage.extend({ id: z.string() })),
				outputSchema: z.toJSONSchema(EpochContributorSummaryPageSchema),
			},
			readContributorReceipts: {
				method: "GET",
				endpoint: `${origin}/api/v1/attribution/epochs/{id}/activity?claimantKey={claimantKey}&limit={limit}&offset={offset}`,
				auth: { type: "bearer" },
				description: "Node-scoped receipts for one contributor, paged to 200; finalized epochs may require an unbounded historical read. Invalid input returns 400; a missing epoch or a missing finalized claimant returns 404. An unknown claimant in an open or review epoch returns an empty page.",
				inputSchema: z.toJSONSchema(epochPage.extend({ id: z.string(), claimantKey: z.string().min(1).max(512) })),
				outputSchema: z.toJSONSchema(ContributorActivityOutputSchema),
			},
			readEpochActivity: {
				method: "GET",
				endpoint: `${origin}/api/v1/attribution/epochs/{id}/activity?limit={limit}&offset={offset}`,
				auth: { type: "bearer" },
				description: "Node-scoped epoch activity, paged to 200. This GET may persist identity selection updates; it is not a pure read or safe for read-only health checks. Invalid input returns 400 and a missing epoch returns 404.",
				inputSchema: z.toJSONSchema(epochPage.extend({ id: z.string() })),
				outputSchema: z.toJSONSchema(EpochActivityOutputSchema),
			},
			readSettlementLifecycle: {
				method: "GET",
				endpoint: `${origin}/api/v1/attribution/settlement-lifecycle`,
				auth: { type: "bearer" },
				description: "Node-scoped lifecycle read; the existing implementation is not paged and may make chain RPC reads.",
				inputSchema: z.toJSONSchema(z.strictObject({})),
				outputSchema: z.toJSONSchema(SettlementLifecycleOutputSchema),
			},
			register: {
				method: "POST",
				endpoint: `${origin}/api/v1/agent/register`,
				description: AGENT_REGISTER_DESCRIPTION,
				auth: { type: "none" },
				inputSchema: z.toJSONSchema(registerAgentOperation.input),
				outputSchema: z.toJSONSchema(registerAgentOperation.output),
			},
			whoAmI: {
				method: "GET",
				endpoint: `${origin}/api/v1/agent/me`,
				description: "Read your own registered name, kind, bound wallets, admin status, and live grants before asking for permissions.",
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(z.strictObject({})),
				outputSchema: z.toJSONSchema(agentMeOperation.output),
			},
			listCredentials: {
				method: "GET",
				endpoint: `${origin}/api/v1/agent/credentials`,
				description: "List your own credential metadata (never secrets or token hashes) and active stop status.",
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(z.strictObject({})),
				outputSchema: z.toJSONSchema(listAgentCredentialsOperation.output),
			},
			upgradeCredential: {
				method: "POST",
				endpoint: `${origin}/api/v1/agent/credentials/upgrade`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(z.strictObject({})),
				outputSchema: z.toJSONSchema(upgradeAgentCredentialOperation.output),
			},
			confirmCredential: {
				method: "POST",
				endpoint: `${origin}/api/v1/agent/credentials/confirm`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(z.strictObject({})),
				outputSchema: z.toJSONSchema(confirmAgentCredentialOperation.output),
			},
			rotateCredential: {
				method: "POST",
				endpoint: `${origin}/api/v1/agent/credentials/rotate`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(z.strictObject({})),
				outputSchema: z.toJSONSchema(rotateAgentCredentialOperation.output),
			},
			revokeCredential: {
				method: "POST",
				endpoint: `${origin}/api/v1/agent/credentials/revoke`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(revokeAgentCredentialOperation.input),
				outputSchema: z.toJSONSchema(revokeAgentCredentialOperation.output),
			},
			requestPermission: {
				method: "POST",
				endpoint: `${origin}/api/v1/agent/access-requests`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(agentAccessRequestCreateOperation.input),
				outputSchema: z.toJSONSchema(agentAccessRequestCreateOperation.output),
			},
			listMyPermissions: {
				method: "GET",
				endpoint: `${origin}/api/v1/agent/access-requests`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(z.strictObject({})),
				outputSchema: z.toJSONSchema(agentAccessRequestListOperation.output),
			},
			readAccountCredits: {
				method: "GET",
				// Needs a live `account:read` grant from the account's owner (ask for it with requestPermission). Without one, or after it ends or
				// is turned Off, the answer is 404, the same as for an account that does not exist.
				endpoint: `${origin}/api/v1/accounts/{accountId}/credits`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(
					creditsSummaryOperation.input.extend({ accountId: z.string() }),
				),
				outputSchema: z.toJSONSchema(creditsSummaryOperation.output),
			},
			readGoalsProgress: {
				method: "GET",
				endpoint: `${origin}/api/v1/metrics/goals`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(z.strictObject({})),
				outputSchema: z.toJSONSchema(GoalsProgressSchema),
			},
			readMetricHistory: {
				method: "GET",
				endpoint: `${origin}/api/v1/metrics/{id}/history?from={from}&to={to}&step={step}`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(
					MetricHistoryInputSchema.extend({ id: z.string() }),
				),
				outputSchema: z.toJSONSchema(MetricHistorySchema),
			},
			listMetrics: {
				method: "GET",
				endpoint: `${origin}/api/v1/metrics`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(MetricListInputSchema),
				outputSchema: z.toJSONSchema(MetricListResponseSchema),
			},
			readMetric: {
				method: "GET",
				endpoint: `${origin}/api/v1/metrics/{id}`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(z.object({ id: z.string() })),
				outputSchema: z.toJSONSchema(
					MetricViewSchema.extend({
						history: z.array(MetricObservationSchema),
					}),
				),
			},
			readMetricObservation: {
				method: "GET",
				endpoint: `${origin}/api/v1/metrics/{id}/observations/{observationId}`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(
					z.object({ id: z.string(), observationId: z.uuid() }),
				),
				outputSchema: z.toJSONSchema(MetricSnapshotSchema),
			},
			computeMetric: {
				method: "POST",
				endpoint: `${origin}/api/v1/metrics/{id}/compute`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(
					MetricComputeInputSchema.extend({ id: z.string() }),
				),
				outputSchema: z.toJSONSchema(MetricObservationSchema),
			},
			listWorkItems: {
				method: "GET",
				endpoint: `${origin}/api/v1/work/items`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsListOperation.input),
				outputSchema: z.toJSONSchema(workItemsListOperation.output),
			},
			createWorkItem: {
				method: "POST",
				endpoint: `${origin}/api/v1/work/items`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsCreateOperation.input),
				outputSchema: z.toJSONSchema(workItemsCreateOperation.output),
			},
			getWorkItem: {
				method: "GET",
				endpoint: `${origin}/api/v1/work/items/{id}?include={include}&artifact={artifact}`,
				description: workItemsGetOperation.description,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsGetOperation.input),
				outputSchema: z.toJSONSchema(workItemsGetOperation.output),
			},
			updateWorkItem: {
				method: "PATCH",
				endpoint: `${origin}/api/v1/work/items/{id}`,
				description: workItemsPatchOperation.description,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsPatchOperation.input),
				outputSchema: z.toJSONSchema(workItemsPatchOperation.output),
			},
			claimWorkItem: {
				method: "POST",
				endpoint: `${origin}/api/v1/work/items/{id}/claims`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsClaimOperation.input),
				outputSchema: z.toJSONSchema(workItemsClaimOperation.output),
			},
			heartbeatWorkItem: {
				method: "POST",
				endpoint: `${origin}/api/v1/work/items/{id}/heartbeat`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsHeartbeatOperation.input),
				outputSchema: z.toJSONSchema(workItemsHeartbeatOperation.output),
			},
			releaseWorkItem: {
				method: "DELETE",
				endpoint: `${origin}/api/v1/work/items/{id}/claims?runId={runId}&leaseToken={leaseToken}`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsReleaseOperation.input),
				outputSchema: z.toJSONSchema(workItemsReleaseOperation.output),
			},
			getWorkItemHistory: {
				method: "GET",
				endpoint: `${origin}/api/v1/work/items/{id}/history?view={view}&cursor={cursor}`,
				description: workItemsHistoryOperation.description,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsHistoryOperation.input),
				outputSchema: z.toJSONSchema(workItemsHistoryOperation.output),
			},
			recordWorkItemArtifact: {
				method: "POST",
				endpoint: `${origin}/api/v1/work/items/{id}/artifacts`,
				description: workItemsArtifactsCreateOperation.description,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsArtifactsCreateOperation.input),
				outputSchema: z.toJSONSchema(workItemsArtifactsCreateOperation.output),
			},
			listWorkItemArtifacts: {
				method: "GET",
				endpoint: `${origin}/api/v1/work/items/{id}/artifacts?view={view}&cursor={cursor}`,
				description: workItemsArtifactsListOperation.description,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsArtifactsListOperation.input),
				outputSchema: z.toJSONSchema(workItemsArtifactsListOperation.output),
			},
			getWorkItemArtifact: {
				method: "GET",
				endpoint: `${origin}/api/v1/work/items/{id}/artifacts/{artifactId}`,
				description: workItemsArtifactGetOperation.description,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsArtifactGetOperation.input),
				outputSchema: z.toJSONSchema(workItemsArtifactGetOperation.output),
			},
			getKnowledgeHistory: {
				method: "GET",
				endpoint: `${origin}/api/v1/knowledge/{id}/history`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(knowledgeHistoryOperation.input),
				outputSchema: z.toJSONSchema(knowledgeHistoryOperation.output),
			},
			getWorkItemCoordination: {
				method: "GET",
				endpoint: `${origin}/api/v1/work/items/{id}/coordination`,
				auth: { type: "bearer" },
				inputSchema: z.toJSONSchema(workItemsCoordinationOperation.input),
				outputSchema: z.toJSONSchema(workItemsCoordinationOperation.output),
			},
			};
			logEvent(ctx.log, EVENT_NAMES.META_AGENT_JSON_COMPLETE, {
				reqId: ctx.reqId,
				routeId: "meta.agent_json",
				status: 200,
				outcome: "success",
				permissionsCount: permissions.length,
				actionsCount: Object.keys(actions).length,
				hasPermissionGuide: true,
				permissionsDegraded: degraded,
			});
			return NextResponse.json(
				{
					name: "Cogni Node API",
					version: "v1",
					workMergeReadinessContract: "work.merge-readiness.v1",
					buildSha: env.APP_BUILD_SHA,
					// The audience of an org's signed connect (`urn:cogni:node:<nodeId>`): an org's node reads it here before it connects (task.0181).
					nodeId: getNodeId(),
					// IDENTITY_IS_REPO_SPEC_PROJECTION: the node's display identity, projected from its own repo-spec
					// `intent` (never hardcoded). The operator reads THIS to render gallery cards — no operator-side
					// per-node literals. A node customizes itself by editing repo-spec, not operator code.
					identity: {
						name: getNodeName(),
						hook: getNodeHook(),
						mission: getNodeMission(),
						brand: {
							icon: getNodeBrandIcon(),
							color: getNodeBrandColor(),
							thumbnail: getNodeThumbnail(),
						},
					},
					registrationUrl: `${origin}/api/v1/agent/register`,
					auth: {
						type: "bearer",
						keyPrefix: REVOCABLE_KEY_PREFIX,
						// Kept alongside `keyPrefix` for existing clients reading `revocableKeyPrefix` or migrating from legacy v1 keys.
						revocableKeyPrefix: REVOCABLE_KEY_PREFIX,
						legacyKeyPrefix: "cogni_ag_sk_v1_",
					},
					endpoints: {
						openapi: `${origin}/openapi.json`,
						completions: `${origin}/api/v1/chat/completions`,
						graphs: `${origin}/api/v1/ai/agents`,
						runs: `${origin}/api/v1/agent/runs`,
						runStream: `${origin}/api/v1/agent/runs/{runId}/stream`,
						// Cognition substrate: session-start bundle (invariants + live skills
						// index + domain pointers). A SessionStart hook fetches + injects it.
						cognition: `${origin}/api/v1/cognition`,
						agentMe: `${origin}/api/v1/agent/me`,
						workItems: `${origin}/api/v1/work/items`,
						workItemClaims: `${origin}/api/v1/work/items/{id}/claims`,
						workItemHeartbeat: `${origin}/api/v1/work/items/{id}/heartbeat`,
						workItemCoordination: `${origin}/api/v1/work/items/{id}/coordination`,
						workItemArtifacts: `${origin}/api/v1/work/items/{id}/artifacts`,
						workItemHistory: `${origin}/api/v1/work/items/{id}/history`,
						workItemMergeReadiness: `${origin}/api/v1/work/items/{id}/merge-readiness`,
						// Stateless Streamable HTTP MCP (@cogni-dao/node-mcp); the same bearer key or session.
						mcp: `${origin}/api/v1/mcp`,
					},
					// Scopes an outside agent can ask for (requestPermission). Derived from the declarations, not listed here.
					permissions,
					permissionGuideUrl: AGENT_PERMISSION_GUIDE_URL,
					permissionsHow: AGENT_PERMISSIONS_HOW,
					actions,
					mcp: {
						endpoint: `${origin}/api/v1/mcp`,
						transport: "streamable-http",
						stateless: true,
						auth: { type: "bearer" },
						readTools: CORE_MCP_READ_TOOL_NAMES,
						// Each scope-gated write tool runs authorizeRoute on the capability named here; ask for its scope with requestPermission.
						writeTools: MCP_WRITE_TOOL_AUTHORITY,
						// Service-gated write tools run owner-or-admin / ONE_ADMIN_CHECK RBAC checks inside ContributionService.
						serviceGatedWriteTools: MCP_SERVICE_GATED_WRITE_TOOLS,
						browser: {
							api: "document.modelContext ?? navigator.modelContext",
							tools: WEBMCP_TOOL_NAMES,
						},
					},
					cognition: {
						bootstrapUrl: `${origin}/api/v1/cognition`,
						sessionStartHook: `curl -fsS ${origin}/api/v1/cognition | jq -r .markdown`,
					},
					defaults: {
						model: "gpt-4o-mini",
						graph_name: "cogni",
					},
					usage: {
						note: "completions requires graph_name for newly registered agents",
						example: {
							model: "gpt-4o-mini",
							graph_name: "cogni",
							messages: [{ role: "user", content: "Hello" }],
						},
					},
				},
				{ headers: { "x-request-id": ctx.reqId } },
			);
		},
	);
}
