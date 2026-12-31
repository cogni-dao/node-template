// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/mcp/_ports`
 * Purpose: This node's MCP ports: every read tool answers through the existing GET route it names, every write tool through the existing write handler.
 * Scope: Delegation only. No page cap, no body cut, no second schema: the owning route or handler validates, bounds, counts and logs.
 * Invariants:
 *   - BOUNDED_MCP_READS: a route-backed read calls that route's own GET handler (`MCP_READ_ROUTES`), so its page contract, read counter
 *     (`knowledge.get` counts the agent read) and terminal event are the route's. The caller is the same request's caller.
 *   - SAME_AUTHORITY_PLANE: a scope-gated write port runs only after the package's `authorizeRoute` allowed it; `knowledge_contribution_close` and `knowledge_contribution_merge` delegate directly to the contribution service's RBAC checks (`owner_or_node_admin` / `ONE_ADMIN_CHECK`).
 *   - DIRECT_CALLER_ATTRIBUTION: a write port uses the attribution the package built from the caller; a tool argument never names the actor.
 *   - KNOWLEDGE_ON_BRANCH: `knowledge_contribution_{create,commit,close,merge}` act through the contribution service; direct main writes are never exposed.
 * Side-effects: IO (in-process route handler calls, Doltgres reads and writes through the existing facades)
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 * @internal
 */

import {
	workItemsCreateOperation,
	workItemsPatchOperation,
} from "@cogni/node-contracts";
import type { SessionUser } from "@cogni/node-shared";
import {
	artifactsNotConfigured,
	attributionFields,
	handleWorkItemCreate,
	handleWorkItemPatch,
	recordWorkItemArtifact,
} from "@cogni/work-items";
import {
	attachDidYouMean,
	createKnowledgeSearchPort,
	isSkillEntry,
	KnowledgeSearchArgsSchema,
	MCP_READ_ROUTES,
	type NodeMcpReadPort,
	type NodeMcpToolResult,
	narrowToSkills,
	normalizeContributionAuthzError,
	normalizeKnowledgeId,
	projectCognitionEnvelope,
	type RouteBackedReadToolName,
	stripOuterMcpHeaders,
} from "@cogni-dao/node-mcp";
import { NextRequest, type NextResponse } from "next/server";
import {
	createWorkItem,
	NodeAdminRequiredError,
	patchWorkItem,
	WorkItemForbiddenError,
	WorkItemNotFoundError,
} from "@/app/_facades/work/items.server";
import { sandboxMcpSessionStore } from "@/app/_lib/auth/sandbox-mcp-token";
import { getContainer } from "@/bootstrap/container";
import type { NodeMcpPorts } from "@/mcp/server";
import {
	EVENT_NAMES,
	logEvent,
	type RequestContext,
} from "@/shared/observability";
import { GET as agentMe } from "../agent/me/route";
import { GET as citationsLinks } from "../citations/[id]/route";
import { GET as cognition } from "../cognition/route";
import { GET as knowledgeGet } from "../knowledge/[id]/route";
import {
	handleAppendCommit as appendContributionCommit,
	handleBatchStatus as batchContributionStatus,
	handleClose as closeContribution,
	handleCreate as createContribution,
	handleDiff as diffContribution,
	handleGetById as getContributionById,
	handleListCommits as listContributionCommits,
	handleMerge as mergeContribution,
} from "../knowledge/contributions/_handlers";
import { GET as contributionsList } from "../knowledge/contributions/route";
import { GET as knowledgeIndex } from "../knowledge/index/route";
import { GET as goals } from "../metrics/goals/route";
import { GET as workItemGet } from "../work/items/[id]/route";
import { GET as workSummaries } from "../work/summaries/route";

type RouteGet = (
	request: NextRequest,
	context?: { params: Promise<{ id: string }> },
) => Promise<NextResponse>;

/** The GET route behind each route-backed read tool. Paths come from the package's one map (`MCP_READ_ROUTES`). */
const READ_ROUTE_HANDLERS: Readonly<Record<RouteBackedReadToolName, RouteGet>> =
	{
		node_whoami: agentMe as RouteGet,
		node_cognition_read: cognition as RouteGet,
		knowledge_index: knowledgeIndex as RouteGet,
		knowledge_read: knowledgeGet as RouteGet,
		knowledge_citations: citationsLinks as RouteGet,
		skill_list: cognition as RouteGet,
		skill_read: knowledgeGet as RouteGet,
		work_item_list: workSummaries as RouteGet,
		work_item_read: workItemGet as RouteGet,
		goal_list: goals as RouteGet,
		knowledge_contribution_list: contributionsList as RouteGet,
	};

async function readThroughRoute(
	name: RouteBackedReadToolName,
	args: Record<string, unknown>,
	request: Request,
): Promise<NodeMcpToolResult> {
	const isKnowledgeRead =
		name === "knowledge_read" ||
		name === "skill_read" ||
		name === "knowledge_citations";
	const id =
		typeof args.id === "string"
			? isKnowledgeRead
				? normalizeKnowledgeId(args.id)
				: args.id
			: undefined;
	const routePath =
		name === "knowledge_read"
			? `/api/v1/knowledge/${encodeURIComponent(id ?? "")}?include=links`
			: name === "skill_read"
				? `/api/v1/knowledge/${encodeURIComponent(id ?? "")}`
				: MCP_READ_ROUTES[name](args);
	const url = new URL(routePath, request.url);
	const headers = stripOuterMcpHeaders(request, "accept");
	const response = await READ_ROUTE_HANDLERS[name](
		new NextRequest(url, { method: "GET", headers, signal: request.signal }),
		id === undefined ? undefined : { params: Promise.resolve({ id }) },
	);
	const body: unknown =
		response.status === 204 ? null : await response.json().catch(() => null);
	return { status: response.status, body };
}

const viaRoute =
	(name: RouteBackedReadToolName): NodeMcpReadPort =>
	(args, { request }) =>
		readThroughRoute(name, args, request);

export { KnowledgeSearchArgsSchema };

const getKnowledgeStore = () => getContainer().knowledgeStorePort;

function workItemErrors(e: unknown) {
	if (e instanceof WorkItemNotFoundError)
		return { status: 404, errorCode: "not_found", body: { error: e.message } };
	if (e instanceof WorkItemForbiddenError)
		return { status: 403, errorCode: "forbidden", body: { error: e.message } };
	if (e instanceof NodeAdminRequiredError)
		return {
			status: e.status,
			errorCode: e.errorCode,
			body: { error: e.message, errorCode: e.errorCode, rbacAction: e.action },
		};
	return undefined;
}

function contributionPostRequest(
	request: Request,
	path: string,
	body: unknown,
): Request {
	return new Request(new URL(path, request.url), {
		method: "POST",
		headers: stripOuterMcpHeaders(request, "content-type"),
		body: JSON.stringify(body),
		signal: request.signal,
	});
}

function resolveContributionActor(
	sessionUser: SessionUser,
): { ok: true; user: SessionUser } | { ok: false; result: NodeMcpToolResult } {
	const sandboxSession = sandboxMcpSessionStore.getStore();
	if (sandboxSession && sandboxSession.principalClass === "human") {
		if (!sandboxSession.actingPrincipalId) {
			return {
				ok: false,
				result: {
					status: 403,
					body: {
						error: "policy_denied",
						code: "policy_denied",
						retryable: false,
						reason: "no_principal",
					},
				},
			};
		}
		return {
			ok: true,
			user: {
				id: sandboxSession.actingPrincipalId,
				walletAddress: null,
				displayName: sandboxSession.principalSlug ?? null,
				avatarColor: null,
				via: "bearer",
			},
		};
	}
	return { ok: true, user: sessionUser };
}

/** This request's ports. Built per request so the contribution write sees the resolved session user. */
export function nodeMcpPorts(
	sessionUser: SessionUser,
	ctx: RequestContext,
): NodeMcpPorts {
	return {
		reads: {
			node_whoami: viaRoute("node_whoami"),
			// STABLE_CONTEXT_ENVELOPE: drop duplicate ~128 KB index arrays (`skillsIndex`, `governingIndex`), pass everything else through.
			node_cognition_read: async (args, { request }) => {
				const result = await readThroughRoute(
					"node_cognition_read",
					args,
					request,
				);
				return result.status === 200
					? { status: 200, body: projectCognitionEnvelope(result.body) }
					: result;
			},
			knowledge_index: viaRoute("knowledge_index"),
			knowledge_search: createKnowledgeSearchPort({
				getStore: getKnowledgeStore,
				log: ctx.log,
				reqId: ctx.reqId,
			}),
			knowledge_read: async (args, { request }) => {
				const result = await readThroughRoute("knowledge_read", args, request);
				return result.status === 404
					? attachDidYouMean(result, args.id, getKnowledgeStore)
					: result;
			},
			knowledge_citations: viaRoute("knowledge_citations"),
			skill_list: async (args, { request }) => {
				const result = await readThroughRoute("skill_list", args, request);
				return result.status === 200
					? { status: 200, body: narrowToSkills(result.body) }
					: result;
			},
			skill_read: async (args, { request }) => {
				const normalizedId =
					typeof args.id === "string" ? normalizeKnowledgeId(args.id) : args.id;
				const result = await readThroughRoute("skill_read", args, request);
				if (result.status === 200 && !isSkillEntry(result.body)) {
					return {
						status: 404,
						body: {
							error: "not_a_skill",
							id: normalizedId,
							action: "List skills with skill_list.",
						},
					};
				}
				return result.status === 404
					? attachDidYouMean(result, args.id, getKnowledgeStore)
					: result;
			},
			work_item_list: viaRoute("work_item_list"),
			work_item_read: viaRoute("work_item_read"),
			goal_list: viaRoute("goal_list"),
			knowledge_contribution_list: viaRoute("knowledge_contribution_list"),
			knowledge_contribution_status: async (args, { request }) => {
				const response = await batchContributionStatus(
					contributionPostRequest(
						request,
						"/api/v1/knowledge/contributions/status",
						args,
					),
					sessionUser,
					ctx.log,
					ctx.reqId,
					"mcp.knowledge_contribution_status",
				);
				return {
					status: response.status,
					body: await response.json().catch(() => null),
				};
			},
			knowledge_contribution_read: async (args) => {
				const contributionId = String(args.id ?? "");
				const include = Array.isArray(args.include) ? args.include : [];
				const baseRes = await getContributionById(contributionId, sessionUser);
				const baseBody = await baseRes.json().catch(() => null);
				if (baseRes.status !== 200) {
					return { status: baseRes.status, body: baseBody };
				}
				const out: Record<string, unknown> =
					baseBody && typeof baseBody === "object" && !Array.isArray(baseBody)
						? { ...(baseBody as Record<string, unknown>) }
						: { contribution: baseBody };
				if (include.includes("diff")) {
					const diffRes = await diffContribution(
						contributionId,
						sessionUser,
						ctx.log,
					);
					const diffBody = await diffRes.json().catch(() => null);
					if (diffRes.status !== 200) {
						return { status: diffRes.status, body: diffBody };
					}
					out.diff = diffBody;
				}
				if (include.includes("commits")) {
					const commitsRes = await listContributionCommits(
						contributionId,
						sessionUser,
					);
					const commitsBody = await commitsRes.json().catch(() => null);
					if (commitsRes.status !== 200) {
						return { status: commitsRes.status, body: commitsBody };
					}
					out.commits = commitsBody;
				}
				return { status: 200, body: out };
			},
		},
		writes: {
			work_item_create: async (args, { attribution }) => {
				const result = await handleWorkItemCreate({
					readJson: async () => args,
					parse: (body) => workItemsCreateOperation.input.safeParse(body),
					write: (input) =>
						createWorkItem(input, { id: sessionUser.id }, attribution),
					attribution,
					toBody: (created) => workItemsCreateOperation.output.parse(created),
					mapNodeError: workItemErrors,
				});
				ctx.log.info(result.event, result.event.event);
				const eventErrorCode =
					"errorCode" in result.event &&
					typeof result.event.errorCode === "string"
						? result.event.errorCode
						: undefined;
				const body =
					result.status === 409 &&
					eventErrorCode === "work_item_exists" &&
					typeof result.body === "object" &&
					result.body !== null &&
					!Array.isArray(result.body) &&
					!("errorCode" in result.body)
						? { ...result.body, errorCode: "work_item_exists" }
						: result.body;
				return { status: result.status, body };
			},
			work_item_update: async ({ id, ...patch }, { attribution }) => {
				const result = await handleWorkItemPatch(String(id ?? ""), {
					readJson: async () => patch,
					parse: (body) => workItemsPatchOperation.input.safeParse(body),
					write: (input) =>
						patchWorkItem(input, { id: sessionUser.id }, attribution),
					attribution,
					toBody: (patched) => workItemsPatchOperation.output.parse(patched),
					mapNodeError: workItemErrors,
				});
				ctx.log.info(result.event, result.event.event);
				return { status: result.status, body: result.body };
			},
			work_item_artifact_record: async ({ id, ...body }, { attribution }) => {
				const itemId = String(id ?? "");
				const deps = getContainer().workItemArtifacts;
				const startedAt = Date.now();
				const result = deps
					? await recordWorkItemArtifact(deps, itemId, attribution, body)
					: artifactsNotConfigured(itemId, "write");
				const { event, errorName, ...fields } = result.log;
				logEvent(
					ctx.log,
					event === "work.items.artifact_recorded"
						? EVENT_NAMES.WORK_ITEMS_ARTIFACT_RECORDED
						: EVENT_NAMES.WORK_ITEMS_ARTIFACT_REFUSED,
					{
						reqId: ctx.reqId,
						routeId: ctx.routeId,
						...fields,
						...attributionFields(attribution),
						...(errorName !== undefined ? { errorName } : {}),
						durationMs: Date.now() - startedAt,
					},
				);
				return { status: result.status, body: result.body };
			},
			// The contribution service attributes edits to the acting sandbox principal for human callers
			// (failing closed when actingPrincipalId is missing) and keeps sessionUser for external/direct callers.
			knowledge_contribution_create: async (args, { request }) => {
				const actor = resolveContributionActor(sessionUser);
				if (!actor.ok) return actor.result;
				const response = await createContribution(
					contributionPostRequest(
						request,
						"/api/v1/knowledge/contributions",
						args,
					),
					actor.user,
				);
				return {
					status: response.status,
					body: await response.json().catch(() => null),
				};
			},
			knowledge_contribution_commit: async ({ id, ...body }, { request }) => {
				const contributionId = String(id ?? "");
				const actor = resolveContributionActor(sessionUser);
				if (!actor.ok) return actor.result;
				const response = await appendContributionCommit(
					contributionPostRequest(
						request,
						`/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/commits`,
						body,
					),
					contributionId,
					actor.user,
				);
				return {
					status: response.status,
					body: await response.json().catch(() => null),
				};
			},
			knowledge_contribution_close: async ({ id, ...body }, { request }) => {
				const contributionId = String(id ?? "");
				const response = await closeContribution(
					contributionPostRequest(
						request,
						`/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/close`,
						body,
					),
					contributionId,
					sessionUser,
				);
				return normalizeContributionAuthzError(
					response.status,
					await response.json().catch(() => null),
					"knowledge.contributions.close",
				);
			},
			knowledge_contribution_merge: async ({ id, ...body }, { request }) => {
				const contributionId = String(id ?? "");
				const response = await mergeContribution(
					contributionPostRequest(
						request,
						`/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/merge`,
						body,
					),
					contributionId,
					sessionUser,
				);
				return normalizeContributionAuthzError(
					response.status,
					await response.json().catch(() => null),
					"knowledge.contributions.merge",
				);
			},
		},
	};
}
