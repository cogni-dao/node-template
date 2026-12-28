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
import pLimit from "p-limit";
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
import { GET as citationsLinks } from "../citations/[id]/route";
import { GET as cognition } from "../cognition/route";
import { GET as knowledgeGet } from "../knowledge/[id]/route";
import {
	handleAppendCommit as appendContributionCommit,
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
 * `knowledge_search`: optional `domain` (omitted searches across all domains), capped at `1..20` (default `20`).
 * Feature-detects `@cogni-dao/knowledge-store` `searchKnowledgeRanked` (BM25F + snippets + 1-hop `related`).
 * Falls back on older pinned stores via bounded `pLimit(2)` fan-out with truthful `hasMore`.
 * Emits `EVENT_NAMES.KNOWLEDGE_SEARCH` on executed `200` searches only (zero query text).
 */
export const KnowledgeSearchArgsSchema = z.object({
	domain: KnowledgeIndexQuerySchema.shape.domain,
	query: z.string().min(1).max(320),
	limit: z.number().int().min(1).max(20).optional().default(20),
});

const VALID_DID_YOU_MEAN_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+){0,7}$/;
const MAX_DID_YOU_MEAN = 3;
const FALLBACK_DOMAIN_CONCURRENCY = 2;

type RankedSearchCapablePort = {
	searchKnowledgeRanked?: (input: {
		query: string;
		domain?: string;
		limit?: number;
	}) => Promise<{
		items: unknown[];
		related?: unknown[];
		hasMore: boolean;
		totalMatches?: number;
	}>;
	suggestKnowledgeIds?: (
		missingId: string,
		opts?: { limit?: number },
	) => Promise<string[]>;
};

async function attachDidYouMean(
	result: NodeMcpToolResult,
	rawId: unknown,
): Promise<NodeMcpToolResult> {
	if (result.status !== 404 || typeof rawId !== "string") return result;
	if (/^knowledge:/i.test(rawId) && !rawId.startsWith("knowledge:")) {
		return result;
	}
	const normalized = normalizeKnowledgeId(rawId);
	if (!normalized || normalized === "." || normalized === "..") return result;
	try {
		const port = getContainer().knowledgeStorePort as unknown as
			| RankedSearchCapablePort
			| undefined;
		if (typeof port?.suggestKnowledgeIds !== "function") return result;
		const rawSuggestions = await port.suggestKnowledgeIds(normalized, {
			limit: MAX_DID_YOU_MEAN,
		});
		if (!Array.isArray(rawSuggestions)) return result;
		const valid: string[] = [];
		for (const slug of rawSuggestions) {
			if (
				typeof slug === "string" &&
				slug.length <= 64 &&
				VALID_DID_YOU_MEAN_SLUG.test(slug) &&
				!valid.includes(slug)
			) {
				valid.push(slug);
				if (valid.length >= MAX_DID_YOU_MEAN) break;
			}
		}
		if (valid.length === 0) return result;
		const body =
			result.body &&
			typeof result.body === "object" &&
			!Array.isArray(result.body)
				? { ...(result.body as Record<string, unknown>), didYouMean: valid }
				: { error: "not_found", didYouMean: valid };
		return { status: result.status, body };
	} catch {
		// Fail open: preserve original 404 if suggestion lookup fails.
		return result;
	}
}

function compareFallbackMatch(
	a: { id: string; domain: string; title: string },
	b: { id: string; domain: string; title: string },
	queryLower: string,
): number {
	const rank = (row: { id: string; title: string }): number => {
		const idLower = row.id.toLowerCase();
		if (idLower === queryLower) return 0;
		if (idLower.startsWith(queryLower)) return 1;
		if (row.title.toLowerCase().includes(queryLower)) return 2;
		return 3;
	};
	const ra = rank(a);
	const rb = rank(b);
	if (ra !== rb) return ra - rb;
	if (a.domain !== b.domain) return a.domain < b.domain ? -1 : 1;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function makeKnowledgeSearch(ctx: RequestContext): NodeMcpReadPort {
	return async (args) => {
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
		if (!port) {
			return {
				status: 503,
				body: { error: "knowledge store not configured", retryable: true },
			};
		}
		const { domain, query, limit } = parsed.data;
		const startedAt = Date.now();
		const rankedPort = port as unknown as RankedSearchCapablePort;

		if (typeof rankedPort.searchKnowledgeRanked === "function") {
			const res = await rankedPort.searchKnowledgeRanked({
				query,
				...(domain !== undefined ? { domain } : {}),
				limit,
			});
			const items = Array.isArray(res.items) ? res.items : [];
			logEvent(ctx.log, EVENT_NAMES.KNOWLEDGE_SEARCH, {
				reqId: ctx.reqId,
				routeId: "mcp.knowledge_search",
				domainScoped: domain !== undefined,
				resultCount: items.length,
				zeroResults: items.length === 0,
				durationMs: Date.now() - startedAt,
			});
			return {
				status: 200,
				body: {
					items,
					...(Array.isArray(res.related) ? { related: res.related } : {}),
					hasMore: Boolean(res.hasMore),
				},
			};
		}

		let items: Array<{
			id: string;
			domain: string;
			entryType: string;
			title: string;
			useWhen: string | null;
		}>;
		let hasMore = false;

		if (domain !== undefined) {
			const rows = await port.searchKnowledge(domain, query, {
				limit: limit + 1,
			});
			items = rows.slice(0, limit).map((r) => ({
				id: r.id,
				domain: r.domain,
				entryType: r.entryType ?? "finding",
				title: r.title,
				useWhen: r.useWhen ?? null,
			}));
			hasMore = rows.length > limit;
		} else {
			const domains = await port.listDomains();
			const run = pLimit(FALLBACK_DOMAIN_CONCURRENCY);
			const perDomain = await Promise.all(
				domains.map((d) =>
					run(() => port.searchKnowledge(d, query, { limit: limit + 1 })),
				),
			);
			let anyDomainHasMore = false;
			const deduped = new Map<
				string,
				{
					id: string;
					domain: string;
					entryType: string;
					title: string;
					useWhen: string | null;
				}
			>();
			for (const rows of perDomain) {
				if (rows.length > limit) anyDomainHasMore = true;
				for (const r of rows) {
					if (!deduped.has(r.id)) {
						deduped.set(r.id, {
							id: r.id,
							domain: r.domain,
							entryType: r.entryType ?? "finding",
							title: r.title,
							useWhen: r.useWhen ?? null,
						});
					}
				}
			}
			const queryLower = query.trim().toLowerCase();
			const sorted = [...deduped.values()].sort((a, b) =>
				compareFallbackMatch(a, b, queryLower),
			);
			items = sorted.slice(0, limit);
			hasMore = sorted.length > limit || anyDomainHasMore;
		}

		logEvent(ctx.log, EVENT_NAMES.KNOWLEDGE_SEARCH, {
			reqId: ctx.reqId,
			routeId: "mcp.knowledge_search",
			domainScoped: domain !== undefined,
			resultCount: items.length,
			zeroResults: items.length === 0,
			durationMs: Date.now() - startedAt,
		});
		return { status: 200, body: { items, hasMore } };
	};
}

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
		headers: innerHeaders(request, "content-type"),
		body: JSON.stringify(body),
		signal: request.signal,
	});
}

/** Move `NodeAdminRequiredError.action` (an RBAC route slug) to `rbacAction` so `node-mcp`'s `defaultAction` supplies remediation text. */
function normalizeContributionAuthzError(
	status: number,
	body: unknown,
	rbacAction: "knowledge.contributions.close" | "knowledge.contributions.merge",
): NodeMcpToolResult {
	if (
		(status === 403 || status === 503) &&
		body &&
		typeof body === "object" &&
		!Array.isArray(body)
	) {
		const record = body as Record<string, unknown>;
		if (
			(record.errorCode === "authz_denied" ||
				record.errorCode === "authz_unavailable") &&
			record.action === rbacAction
		) {
			const { action: _action, ...rest } = record;
			return { status, body: { ...rest, rbacAction } };
		}
	}
	return { status, body };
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
			knowledge_search: makeKnowledgeSearch(ctx),
			knowledge_read: async (args, { request }) => {
				const result = await readThroughRoute("knowledge_read", args, request);
				return result.status === 404
					? attachDidYouMean(result, args.id)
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
					? attachDidYouMean(result, args.id)
					: result;
			},
			work_item_list: viaRoute("work_item_list"),
			work_item_read: viaRoute("work_item_read"),
			goal_list: viaRoute("goal_list"),
			knowledge_contribution_list: viaRoute("knowledge_contribution_list"),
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
			// The contribution service attributes edits to the session principal (`sessionUserToPrincipal`) and enforces RBAC on close/merge.
			knowledge_contribution_create: async (args, { request }) => {
				const response = await createContribution(
					contributionPostRequest(
						request,
						"/api/v1/knowledge/contributions",
						args,
					),
					sessionUser,
				);
				return {
					status: response.status,
					body: await response.json().catch(() => null),
				};
			},
			knowledge_contribution_commit: async ({ id, ...body }, { request }) => {
				const contributionId = String(id ?? "");
				const response = await appendContributionCommit(
					contributionPostRequest(
						request,
						`/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/commits`,
						body,
					),
					contributionId,
					sessionUser,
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
