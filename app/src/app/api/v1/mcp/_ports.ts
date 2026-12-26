// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/mcp/_ports`
 * Purpose: This node's MCP ports: every read tool answers through the existing GET route it names, every write tool through the existing write handler.
 * Scope: Delegation only. No page cap, no body cut, no second schema: the owning route or handler validates, bounds, counts and logs.
 * Invariants:
 *   - BOUNDED_MCP_READS: a route-backed read calls that route's own GET handler (`MCP_READ_ROUTES`), so its page contract, read counter
 *     (`knowledge.get` counts the agent read) and terminal event are the route's. The caller is the same request's caller.
 *   - SAME_AUTHORITY_PLANE: a write port runs only after the package's `authorizeRoute` allowed it. It calls the handler, not the route, so the door runs once.
 *   - DIRECT_CALLER_ATTRIBUTION: a write port uses the attribution the package built from the caller; a tool argument never names the actor.
 *   - KNOWLEDGE_ON_BRANCH: `knowledge_contribution_create` opens a contribution inbox through the contribution service; never a main write.
 * Side-effects: IO (in-process route handler calls, Doltgres reads and writes through the existing facades)
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 * @internal
 */

import {
	KnowledgeIndexQuerySchema,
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
	isSkillEntry,
	MCP_READ_ROUTES,
	type NodeMcpReadPort,
	type NodeMcpToolResult,
	narrowToSkills,
	normalizeKnowledgeId,
	projectCognitionEnvelope,
	type RouteBackedReadToolName,
} from "@cogni-dao/node-mcp";
import { NextRequest, type NextResponse } from "next/server";
import { z } from "zod";
import {
	createWorkItem,
	NodeAdminRequiredError,
	patchWorkItem,
	WorkItemForbiddenError,
	WorkItemNotFoundError,
} from "@/app/_facades/work/items.server";
import { getContainer } from "@/bootstrap/container";
import type { NodeMcpPorts } from "@/mcp/server";
import {
	EVENT_NAMES,
	logEvent,
	type RequestContext,
} from "@/shared/observability";
import { GET as agentMe } from "../agent/me/route";
import { GET as cognition } from "../cognition/route";
import { GET as knowledgeGet } from "../knowledge/[id]/route";
import { handleCreate as createContribution } from "../knowledge/contributions/_handlers";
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
		skill_list: cognition as RouteGet,
		skill_read: knowledgeGet as RouteGet,
		work_item_list: workSummaries as RouteGet,
		work_item_read: workItemGet as RouteGet,
		goal_list: goals as RouteGet,
	};

/** Headers that belong to the outer MCP POST, not to an inner GET. Auth headers stay, so the route sees the same caller. */
const OUTER_ONLY_HEADERS = [
	"content-type",
	"content-length",
	"content-encoding",
	"transfer-encoding",
	"if-none-match",
	"if-modified-since",
	"mcp-protocol-version",
	"mcp-session-id",
];

/** The outer request's caller headers for an inner request: auth and cookies stay, the outer POST's body and MCP headers go. */
function innerHeaders(
	request: Request,
	json: "accept" | "content-type",
): Headers {
	const headers = new Headers(request.headers);
	for (const header of OUTER_ONLY_HEADERS) headers.delete(header);
	headers.set(json, "application/json");
	return headers;
}

async function readThroughRoute(
	name: RouteBackedReadToolName,
	args: Record<string, unknown>,
	request: Request,
): Promise<NodeMcpToolResult> {
	const isKnowledgeRead = name === "knowledge_read" || name === "skill_read";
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
	const headers = innerHeaders(request, "accept");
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

/**
 * `knowledge_search`: the store's text search over one domain, capped at `1..20` (default `20`), matching `core__knowledge_search` `HARD_BOUNDS`.
 * Ids and routing columns, no bodies. Reads one row past `limit` so `hasMore` is true only when more matches exist; `port.searchKnowledge` returns no total or cursor.
 */
export const KnowledgeSearchArgsSchema = z.object({
	domain: KnowledgeIndexQuerySchema.shape.domain.unwrap(),
	query: z.string().min(1).max(320),
	limit: z.number().int().min(1).max(20).optional().default(20),
});

const knowledgeSearch: NodeMcpReadPort = async (args) => {
	const parsed = KnowledgeSearchArgsSchema.safeParse({
		domain: args.domain,
		query: args.query,
		limit: args.limit,
	});
	if (!parsed.success) {
		return {
			status: 400,
			body: { error: "invalid query", issues: parsed.error.issues },
		};
	}
	const port = getContainer().knowledgeStorePort;
	if (!port)
		return {
			status: 503,
			body: { error: "knowledge store not configured", retryable: true },
		};
	const { domain, query, limit } = parsed.data;
	const rows = await port.searchKnowledge(domain, query, { limit: limit + 1 });
	const items = rows.slice(0, limit).map((r) => ({
		id: r.id,
		domain: r.domain,
		entryType: r.entryType ?? "finding",
		title: r.title,
		useWhen: r.useWhen ?? null,
	}));
	return { status: 200, body: { items, hasMore: rows.length > limit } };
};

function workItemErrors(e: unknown) {
	if (e instanceof WorkItemNotFoundError)
		return { status: 404, errorCode: "not_found", body: { error: e.message } };
	if (e instanceof WorkItemForbiddenError)
		return { status: 403, errorCode: "forbidden", body: { error: e.message } };
	if (e instanceof NodeAdminRequiredError)
		return {
			status: e.status,
			errorCode: e.errorCode,
			body: { error: e.message, errorCode: e.errorCode, action: e.action },
		};
	return undefined;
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
			knowledge_search: knowledgeSearch,
			knowledge_read: viaRoute("knowledge_read"),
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
				return result.status === 200 && !isSkillEntry(result.body)
					? {
							status: 404,
							body: {
								error: "not_a_skill",
								id: normalizedId,
								action: "List skills with skill_list.",
							},
						}
					: result;
			},
			work_item_list: viaRoute("work_item_list"),
			work_item_read: viaRoute("work_item_read"),
			goal_list: viaRoute("goal_list"),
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
			// The contribution service attributes the inbox to the session principal (`sessionUserToPrincipal`), the same caller the attribution names.
			knowledge_contribution_create: async (args, { request }) => {
				const headers = innerHeaders(request, "content-type");
				const inner = new Request(
					new URL("/api/v1/knowledge/contributions", request.url),
					{
						method: "POST",
						headers,
						body: JSON.stringify(args),
						signal: request.signal,
					},
				);
				const response = await createContribution(inner, sessionUser);
				return {
					status: response.status,
					body: await response.json().catch(() => null),
				};
			},
		},
	};
}
