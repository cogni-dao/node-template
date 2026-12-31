// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import {
	attachDidYouMean,
	createKnowledgeSearchPort,
	KnowledgeSearchArgsSchema,
	type KnowledgeSearchStoreLike,
	NODE_MCP_EVENTS,
	normalizeContributionAuthzError,
	stripOuterMcpHeaders,
} from "../src";

const dummyCtx = {
	caller: { userId: "user-1", via: "bearer" as const },
	request: new Request("https://node.example/api/v1/mcp", { method: "POST" }),
};

function makeLogger() {
	return {
		info: vi.fn(),
		warn: vi.fn(),
	};
}

describe("KnowledgeSearchArgsSchema", () => {
	it("accepts omitted domain, defaults limit to 8, validates entryTypes, and enforces bounds", () => {
		const cross = KnowledgeSearchArgsSchema.safeParse({ query: "syntropy" });
		expect(cross.success).toBe(true);
		if (cross.success) {
			expect(cross.data.domain).toBeUndefined();
			expect(cross.data.limit).toBe(8);
			expect(cross.data.entryTypes).toBeUndefined();
		}
		expect(
			KnowledgeSearchArgsSchema.safeParse({
				query: "x",
				entryTypes: ["rule", "guide"],
			}).success,
		).toBe(true);
		expect(
			KnowledgeSearchArgsSchema.safeParse({
				query: "x",
				entryTypes: [],
			}).success,
		).toBe(true);
		expect(
			KnowledgeSearchArgsSchema.safeParse({
				query: "x",
				entryTypes: Array.from({ length: 21 }, (_, i) => `t${i}`),
			}).success,
		).toBe(false);
		expect(
			KnowledgeSearchArgsSchema.safeParse({
				query: "x",
				entryTypes: [""],
			}).success,
		).toBe(false);
		expect(
			KnowledgeSearchArgsSchema.safeParse({ query: "x", limit: 0 }).success,
		).toBe(false);
		expect(
			KnowledgeSearchArgsSchema.safeParse({ query: "x", limit: 21 }).success,
		).toBe(false);
		expect(
			KnowledgeSearchArgsSchema.safeParse({ query: "", limit: 5 }).success,
		).toBe(false);
		expect(
			KnowledgeSearchArgsSchema.safeParse({
				domain: "a".repeat(65),
				query: "x",
			}).success,
		).toBe(false);
	});
});

describe("createKnowledgeSearchPort", () => {
	it("uses searchKnowledgeRanked when present and logs zero query text", async () => {
		const log = makeLogger();
		const store: KnowledgeSearchStoreLike = {
			searchKnowledgeRanked: vi.fn(async () => ({
				items: [{ id: "knowledge-syntropy-protocol", score: 42 }],
				related: [{ id: "review-knowledge-contribution", via: "x" }],
				hasMore: true,
			})),
			searchKnowledge: vi.fn(async () => []),
			listDomains: vi.fn(async () => []),
		};
		const port = createKnowledgeSearchPort({
			getStore: () => store,
			log,
			reqId: "req-1",
		});

		const res = await port(
			{
				query: "secret user query text",
				entryTypes: ["rule", "secret-entry-type"],
				limit: 5,
			},
			dummyCtx,
		);
		expect(res.status).toBe(200);
		expect(res.body).toEqual({
			items: [{ id: "knowledge-syntropy-protocol", score: 42 }],
			related: [{ id: "review-knowledge-contribution", via: "x" }],
			hasMore: true,
		});
		expect(store.searchKnowledgeRanked).toHaveBeenCalledWith({
			query: "secret user query text",
			entryTypes: ["rule", "secret-entry-type"],
			limit: 5,
		});
		expect(store.searchKnowledge).not.toHaveBeenCalled();
		expect(log.info).toHaveBeenCalledTimes(1);
		const [fields, message] = log.info.mock.calls[0] as [
			Record<string, unknown>,
			string,
		];
		expect(message).toBe(NODE_MCP_EVENTS.KNOWLEDGE_SEARCH);
		expect(fields).toMatchObject({
			event: NODE_MCP_EVENTS.KNOWLEDGE_SEARCH,
			reqId: "req-1",
			routeId: "mcp.knowledge_search",
			domainScoped: false,
			resultCount: 1,
			zeroResults: false,
		});
		expect(JSON.stringify(fields)).not.toContain("secret user query text");
		expect(JSON.stringify(fields)).not.toContain("secret-entry-type");
	});

	it("omits empty entryTypes array on ranked search and filters truthfully in legacy fallback", async () => {
		const rankedStore: KnowledgeSearchStoreLike = {
			searchKnowledgeRanked: vi.fn(async () => ({
				items: [],
				related: [],
				hasMore: false,
			})),
			searchKnowledge: vi.fn(async () => []),
			listDomains: vi.fn(async () => []),
		};
		const rankedPort = createKnowledgeSearchPort({
			getStore: () => rankedStore,
		});
		await rankedPort({ query: "hello", entryTypes: [] }, dummyCtx);
		expect(rankedStore.searchKnowledgeRanked).toHaveBeenCalledWith({
			query: "hello",
			limit: 8,
		});

		const legacyRows = Array.from({ length: 100 }, (_, i) => ({
			id: `row-${i}`,
			domain: "meta",
			entryType: i === 0 ? "rule" : "finding",
			title: `Hit ${i}`,
		}));
		const legacyStore: KnowledgeSearchStoreLike = {
			listDomains: vi.fn(async () => ["meta"]),
			searchKnowledge: vi.fn(async () => legacyRows),
		};
		const legacyPort = createKnowledgeSearchPort({
			getStore: () => legacyStore,
		});
		const scoped = await legacyPort(
			{ domain: "meta", query: "hit", entryTypes: ["rule"], limit: 5 },
			dummyCtx,
		);
		expect(legacyStore.searchKnowledge).toHaveBeenCalledWith("meta", "hit", {
			limit: 100,
		});
		expect(scoped.status).toBe(200);
		expect(
			(
				scoped.body as { items: Array<{ id: string }>; hasMore: boolean }
			).items.map((r) => r.id),
		).toEqual(["row-0"]);
		expect((scoped.body as { hasMore: boolean }).hasMore).toBe(true);

		const cross = await legacyPort(
			{ query: "hit", entryTypes: ["rule"], limit: 5 },
			dummyCtx,
		);
		expect(
			(
				cross.body as { items: Array<{ id: string }>; hasMore: boolean }
			).items.map((r) => r.id),
		).toEqual(["row-0"]);
		expect((cross.body as { hasMore: boolean }).hasMore).toBe(true);
	});

	it("emits zeroResults: true on empty ranked search", async () => {
		const log = makeLogger();
		const store: KnowledgeSearchStoreLike = {
			searchKnowledgeRanked: vi.fn(async () => ({
				items: [],
				related: [],
				hasMore: false,
			})),
			searchKnowledge: vi.fn(async () => []),
			listDomains: vi.fn(async () => []),
		};
		const port = createKnowledgeSearchPort({ getStore: () => store, log });
		const res = await port({ domain: "meta", query: "nope" }, dummyCtx);
		expect(res.status).toBe(200);
		expect(log.info).toHaveBeenCalledWith(
			expect.objectContaining({
				domainScoped: true,
				resultCount: 0,
				zeroResults: true,
			}),
			NODE_MCP_EVENTS.KNOWLEDGE_SEARCH,
		);
	});

	it("returns 400 / 503 without emitting knowledge.search", async () => {
		const log = makeLogger();
		const port = createKnowledgeSearchPort({ getStore: () => undefined, log });
		expect((await port({ query: "" }, dummyCtx)).status).toBe(400);
		expect((await port({ query: "ok" }, dummyCtx)).status).toBe(503);
		expect(log.info).not.toHaveBeenCalled();
	});

	it("falls back cross-domain with bounded concurrency=2, deterministic sort, and truthful hasMore", async () => {
		const log = makeLogger();
		let active = 0;
		let maxActive = 0;
		const store: KnowledgeSearchStoreLike = {
			listDomains: vi.fn(async () => ["meta", "build-core", "use-node", "ops"]),
			searchKnowledge: vi.fn(async (domain) => {
				active += 1;
				maxActive = Math.max(maxActive, active);
				await new Promise((r) => setTimeout(r, 10));
				active -= 1;
				if (domain === "meta") {
					return [
						{
							id: "foo-guide",
							domain: "meta",
							entryType: "guide",
							title: "Prefix match",
						},
					];
				}
				if (domain === "build-core") {
					return [
						{
							id: "foo",
							domain: "build-core",
							entryType: "rule",
							title: "Exact id",
						},
						{
							id: "other-item",
							domain: "build-core",
							title: "Contains foo in title",
						},
					];
				}
				return [];
			}),
		};
		const port = createKnowledgeSearchPort({
			getStore: () => store,
			log,
			fallbackConcurrency: 2,
		});
		const res = await port({ query: "foo", limit: 2 }, dummyCtx);
		expect(res.status).toBe(200);
		expect(maxActive).toBeLessThanOrEqual(2);
		expect(res.body).toEqual({
			items: [
				{
					id: "foo",
					domain: "build-core",
					entryType: "rule",
					title: "Exact id",
					useWhen: null,
				},
				{
					id: "foo-guide",
					domain: "meta",
					entryType: "guide",
					title: "Prefix match",
					useWhen: null,
				},
			],
			hasMore: true,
		});
	});
});

describe("attachDidYouMean", () => {
	it("attaches up to 3 valid deduplicated slugs on 404 and skips non-404 / uppercase prefix", async () => {
		const suggestKnowledgeIds = vi.fn(async () => [
			"good-slug",
			"good-slug",
			"BAD SLUG!",
			"a".repeat(65),
			"second-slug",
			"third-slug",
			"fourth-slug",
		]);
		const attached = await attachDidYouMean(
			{ status: 404, body: { error: "not found" } },
			"knowledge:good-slu",
			() => ({ suggestKnowledgeIds }),
		);
		expect(attached).toEqual({
			status: 404,
			body: {
				error: "not found",
				didYouMean: ["good-slug", "second-slug", "third-slug"],
			},
		});
		expect(suggestKnowledgeIds).toHaveBeenCalledWith("good-slu", { limit: 3 });

		suggestKnowledgeIds.mockClear();
		const ok = { status: 200, body: { id: "x" } };
		expect(
			await attachDidYouMean(ok, "x", () => ({ suggestKnowledgeIds })),
		).toBe(ok);
		const upper = { status: 404, body: { error: "not found" } };
		expect(
			await attachDidYouMean(upper, "KNOWLEDGE:foo", () => ({
				suggestKnowledgeIds,
			})),
		).toBe(upper);
		expect(suggestKnowledgeIds).not.toHaveBeenCalled();
	});

	it("fails open when suggestKnowledgeIds throws", async () => {
		const orig = { status: 404, body: { error: "not found" } };
		const res = await attachDidYouMean(orig, "missing", () => ({
			suggestKnowledgeIds: async () => {
				throw new Error("boom");
			},
		}));
		expect(res).toBe(orig);
	});
});

describe("normalizeContributionAuthzError", () => {
	it("moves matching RBAC slug from action to rbacAction on 403/503 only", () => {
		expect(
			normalizeContributionAuthzError(
				403,
				{
					errorCode: "authz_denied",
					action: "knowledge.contributions.merge",
					error: "forbidden",
				},
				"knowledge.contributions.merge",
			),
		).toEqual({
			status: 403,
			body: {
				errorCode: "authz_denied",
				rbacAction: "knowledge.contributions.merge",
				error: "forbidden",
			},
		});
		const passthrough = {
			errorCode: "authz_denied",
			action: "other.action",
		};
		expect(
			normalizeContributionAuthzError(
				403,
				passthrough,
				"knowledge.contributions.close",
			),
		).toEqual({ status: 403, body: passthrough });
	});
});

describe("stripOuterMcpHeaders", () => {
	it("strips outer MCP/body headers, preserves auth headers, and sets JSON header", () => {
		const req = new Request("https://node.example/api/v1/mcp", {
			method: "POST",
			headers: {
				authorization: "Bearer secret",
				cookie: "sid=abc",
				"content-type": "text/plain",
				"content-length": "42",
				"mcp-protocol-version": "2025-11-25",
				"mcp-session-id": "s1",
				"if-none-match": '"etag"',
			},
		});
		const headers = stripOuterMcpHeaders(req, "accept");
		expect(headers.get("authorization")).toBe("Bearer secret");
		expect(headers.get("cookie")).toBe("sid=abc");
		expect(headers.get("accept")).toBe("application/json");
		expect(headers.get("content-type")).toBeNull();
		expect(headers.get("content-length")).toBeNull();
		expect(headers.get("mcp-protocol-version")).toBeNull();
		expect(headers.get("mcp-session-id")).toBeNull();
		expect(headers.get("if-none-match")).toBeNull();
	});
});
