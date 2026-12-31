// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/node-mcp/knowledge-ports`
 * Purpose: Reusable host-port helpers shared by every Cogni node's `/api/v1/mcp/_ports.ts`:
 *   cross-domain BM25F `knowledge_search` (with bounded legacy fallback + ZRR telemetry),
 *   threshold-gated 404 `didYouMean` attachment, contribution RBAC error normalization,
 *   and outer-request header stripping for in-process GET/POST delegation.
 * Scope: Pure leaf helpers over caller-supplied store ports and logger. Never imports Next.js, DB, or `p-limit`.
 * Invariants:
 *   - BOUNDED_MCP_READS: `knowledge_search` caps `limit` at `1..20` (default `8`) and preserves truthful `hasMore`.
 *   - NO_SECRETS_IN_LOGS: emits `NODE_MCP_EVENTS.KNOWLEDGE_SEARCH` with counts, booleans, and durationMs only (zero query text or entryTypes values).
 *   - FAIL_OPEN_HINTS: `attachDidYouMean` never turns a 404 into a 500 and filters suggestions to bounded slugs (`<= 3`, `<= 64` chars).
 * Side-effects: IO only through injected `getStore` and `log` callbacks.
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import { z } from "zod";
import { NODE_MCP_EVENTS } from "./events";
import { KNOWLEDGE_SEARCH_DEFAULT_LIMIT, normalizeKnowledgeId } from "./tools";
import type {
	NodeMcpLogger,
	NodeMcpReadPort,
	NodeMcpToolResult,
} from "./types";

/** Shared Zod input schema for the `knowledge_search` host port (`domain` and `entryTypes` optional). */
export const KnowledgeSearchArgsSchema = z.object({
	domain: z.string().min(1).max(64).optional(),
	entryTypes: z.array(z.string().min(1).max(64)).max(20).optional(),
	query: z.string().min(1).max(320),
	limit: z
		.number()
		.int()
		.min(1)
		.max(20)
		.optional()
		.default(KNOWLEDGE_SEARCH_DEFAULT_LIMIT),
});

export interface KnowledgeSearchRowLike {
	readonly id: string;
	readonly domain: string;
	readonly entryType?: string | null | undefined;
	readonly title: string;
	readonly useWhen?: string | null | undefined;
}

export interface KnowledgeSearchRankedResultLike {
	readonly items: unknown[];
	readonly related?: unknown[] | undefined;
	readonly hasMore: boolean;
	readonly totalMatches?: number | undefined;
}

/** Structural subset of `@cogni-dao/knowledge-store` port needed by MCP knowledge-port helpers. */
export interface KnowledgeSearchStoreLike {
	searchKnowledgeRanked?:
		| ((input: {
				query: string;
				domain?: string;
				entryTypes?: string[];
				limit?: number;
		  }) => Promise<KnowledgeSearchRankedResultLike>)
		| undefined;
	suggestKnowledgeIds?:
		| ((missingId: string, opts?: { limit?: number }) => Promise<string[]>)
		| undefined;
	searchKnowledge: (
		domain: string,
		query: string,
		opts?: { limit?: number },
	) => Promise<KnowledgeSearchRowLike[]>;
	listDomains: () => Promise<string[]>;
}

export interface KnowledgeSearchPortDeps {
	/** Returns the node's live knowledge store port (or null/undefined when unconfigured -> 503). */
	getStore: () => KnowledgeSearchStoreLike | null | undefined;
	/** Optional logger receiving `NODE_MCP_EVENTS.KNOWLEDGE_SEARCH` on executed `200` searches only. */
	log?: NodeMcpLogger | undefined;
	/** Optional request id attached to `knowledge.search` events. */
	reqId?: string | undefined;
	/** Route label on `knowledge.search` events. Defaults to `"mcp.knowledge_search"`. */
	routeId?: string | undefined;
	/** Max concurrent per-domain calls during legacy fallback when `searchKnowledgeRanked` is absent. Defaults to `2`. */
	fallbackConcurrency?: number | undefined;
}

/** Headers that belong to the outer MCP POST, not to an inner delegated GET/POST. Auth headers stay. */
export const OUTER_ONLY_MCP_HEADERS: readonly string[] = [
	"content-type",
	"content-length",
	"content-encoding",
	"transfer-encoding",
	"if-none-match",
	"if-modified-since",
	"mcp-protocol-version",
	"mcp-session-id",
];

/** Copy caller headers for an in-process delegated request, stripping outer MCP/body headers and setting `accept` or `content-type` to JSON. */
export function stripOuterMcpHeaders(
	request: Request,
	json: "accept" | "content-type",
): Headers {
	const headers = new Headers(request.headers);
	for (const header of OUTER_ONLY_MCP_HEADERS) headers.delete(header);
	headers.set(json, "application/json");
	return headers;
}

const VALID_DID_YOU_MEAN_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+){0,7}$/;
const MAX_DID_YOU_MEAN = 3;
const DEFAULT_FALLBACK_CONCURRENCY = 2;

function sanitizeDidYouMean(rawSuggestions: unknown): string[] {
	if (!Array.isArray(rawSuggestions)) return [];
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
	return valid;
}

/** Attach sanitized `didYouMean` suggestions (up to 3 valid slugs) onto a 404 knowledge/skill read result. Fails open. */
export async function attachDidYouMean(
	result: NodeMcpToolResult,
	rawId: unknown,
	getStore: () => object | null | undefined,
): Promise<NodeMcpToolResult> {
	if (result.status !== 404 || typeof rawId !== "string") return result;
	if (/^knowledge:/i.test(rawId) && !rawId.startsWith("knowledge:")) {
		return result;
	}
	const normalized = normalizeKnowledgeId(rawId);
	if (!normalized || normalized === "." || normalized === "..") return result;
	try {
		const store = getStore() as
			| Pick<KnowledgeSearchStoreLike, "suggestKnowledgeIds">
			| null
			| undefined;
		if (typeof store?.suggestKnowledgeIds !== "function") return result;
		const valid = sanitizeDidYouMean(
			await store.suggestKnowledgeIds(normalized, { limit: MAX_DID_YOU_MEAN }),
		);
		if (valid.length === 0) return result;
		const body =
			result.body &&
			typeof result.body === "object" &&
			!Array.isArray(result.body)
				? { ...(result.body as Record<string, unknown>), didYouMean: valid }
				: { error: "not_found", didYouMean: valid };
		return { status: result.status, body };
	} catch {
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

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const workerCount = Math.min(Math.max(1, concurrency), items.length);
	const workers = Array.from({ length: workerCount }, async () => {
		while (nextIndex < items.length) {
			const idx = nextIndex++;
			results[idx] = await fn(items[idx] as T);
		}
	});
	await Promise.all(workers);
	return results;
}

/**
 * Build the `knowledge_search` read port shared across Cogni nodes.
 * Uses `searchKnowledgeRanked` (BM25F + snippets + 1-hop `related`) when available,
 * and falls back to bounded-concurrency per-domain `searchKnowledge` otherwise.
 * Emits `NODE_MCP_EVENTS.KNOWLEDGE_SEARCH` on executed `200` searches only (zero query text).
 */
export function createKnowledgeSearchPort(
	deps: KnowledgeSearchPortDeps,
): NodeMcpReadPort {
	const routeId = deps.routeId ?? "mcp.knowledge_search";
	const concurrency = Math.max(
		1,
		deps.fallbackConcurrency ?? DEFAULT_FALLBACK_CONCURRENCY,
	);

	return async (args) => {
		const parsed = KnowledgeSearchArgsSchema.safeParse({
			domain: args.domain,
			entryTypes: args.entryTypes,
			query: args.query,
			limit: args.limit,
		});
		if (!parsed.success) {
			return {
				status: 400,
				body: { error: "invalid query", issues: parsed.error.issues },
			};
		}
		const store = deps.getStore();
		if (!store) {
			return {
				status: 503,
				body: { error: "knowledge store not configured", retryable: true },
			};
		}
		const { domain, query, limit } = parsed.data;
		const entryTypes =
			parsed.data.entryTypes && parsed.data.entryTypes.length > 0
				? parsed.data.entryTypes
				: undefined;
		const startedAt = Date.now();
		const emit = (resultCount: number) => {
			deps.log?.info(
				{
					event: NODE_MCP_EVENTS.KNOWLEDGE_SEARCH,
					...(deps.reqId !== undefined ? { reqId: deps.reqId } : {}),
					routeId,
					domainScoped: domain !== undefined,
					resultCount,
					zeroResults: resultCount === 0,
					durationMs: Date.now() - startedAt,
				},
				NODE_MCP_EVENTS.KNOWLEDGE_SEARCH,
			);
		};

		if (typeof store.searchKnowledgeRanked === "function") {
			const res = await store.searchKnowledgeRanked({
				query,
				...(domain !== undefined ? { domain } : {}),
				...(entryTypes !== undefined ? { entryTypes } : {}),
				limit,
			});
			const items = Array.isArray(res.items) ? res.items : [];
			emit(items.length);
			return {
				status: 200,
				body: {
					items,
					...(Array.isArray(res.related) ? { related: res.related } : {}),
					hasMore: Boolean(res.hasMore),
				},
			};
		}

		const entryTypeSet = entryTypes ? new Set(entryTypes) : null;
		const fetchLimit = entryTypeSet ? Math.max(limit + 1, 100) : limit + 1;
		const matchesEntryType = (row: KnowledgeSearchRowLike): boolean =>
			!entryTypeSet || entryTypeSet.has(row.entryType ?? "finding");

		let items: Array<{
			id: string;
			domain: string;
			entryType: string;
			title: string;
			useWhen: string | null;
		}>;
		let hasMore = false;

		if (domain !== undefined) {
			const rows = await store.searchKnowledge(domain, query, {
				limit: fetchLimit,
			});
			const filtered = rows.filter(matchesEntryType);
			items = filtered.slice(0, limit).map((r) => ({
				id: r.id,
				domain: r.domain,
				entryType: r.entryType ?? "finding",
				title: r.title,
				useWhen: r.useWhen ?? null,
			}));
			hasMore =
				filtered.length > limit ||
				(entryTypeSet !== null && rows.length >= fetchLimit);
		} else {
			const domains = await store.listDomains();
			const perDomain = await mapWithConcurrency(domains, concurrency, (d) =>
				store.searchKnowledge(d, query, { limit: fetchLimit }),
			);
			let anyDomainTruncated = false;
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
				if (entryTypeSet ? rows.length >= fetchLimit : rows.length > limit) {
					anyDomainTruncated = true;
				}
				for (const r of rows) {
					if (!matchesEntryType(r)) continue;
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
			hasMore = sorted.length > limit || anyDomainTruncated;
		}

		emit(items.length);
		return { status: 200, body: { items, hasMore } };
	};
}

/**
 * Move an RBAC route slug from `action` to `rbacAction` on `403`/`503` contribution authz responses
 * so `@cogni-dao/node-mcp`'s `defaultAction` supplies remediation text instead of echoing the raw slug.
 */
export function normalizeContributionAuthzError(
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
