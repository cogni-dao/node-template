// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/tests/search-index`
 * Purpose: Unit tests for 5-field BM25F ranking, degree-normalized 1-hop `related` expansion,
 *   `supersedes` exclusion/redirect, snippet bounds, threshold-gated `didYouMean`, projected index filtering,
 *   and Doltgres revision-cached memoization (HEAD retry, in-flight dedup, error eviction).
 * Scope: Uses in-memory fixtures, `FakeKnowledgeStoreAdapter`, and mocked `postgres.Sql`; no real DB.
 * Invariants: REVISION_KEYED_SEARCH_CACHE, NO_HUB_GRAVITY_POLLUTION, SUPERSEDED_REDIRECT_NOT_RANKED, THRESHOLD_GATED_DID_YOU_MEAN.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-recall-path
 * @internal
 */

import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import { DoltgresKnowledgeStoreAdapter } from "../src/adapters/doltgres/index.js";
import { FakeKnowledgeStoreAdapter } from "../src/adapters/fake/index.js";
import {
	buildKnowledgeSearchIndex,
	extractSearchSnippet,
	filterKnowledgeIndexRows,
	KNOWLEDGE_SEARCH_EVENT,
	type KnowledgeSearchCitationEdge,
	type KnowledgeSearchDocument,
	searchKnowledgeIndex,
	suggestKnowledgeIdsFromIndex,
} from "../src/domain/search-index.js";

function doc(
	partial: Partial<KnowledgeSearchDocument> &
		Pick<KnowledgeSearchDocument, "id">,
): KnowledgeSearchDocument {
	return {
		domain: "build-agents",
		title: partial.id.replace(/-/g, " "),
		content: "Body content for testing.",
		useWhen: null,
		entryType: "reference",
		tags: null,
		...partial,
	};
}

describe("search-index pure engine", () => {
	it("exports KNOWLEDGE_SEARCH_EVENT cleanly", () => {
		expect(KNOWLEDGE_SEARCH_EVENT).toBe("knowledge.search");
	});

	it("ranks exact ID, title, and useWhen matches above body-only matches", () => {
		const docs = [
			doc({
				id: "body-only-match",
				title: "Unrelated overview",
				content: "This paragraph mentions context envelope once in prose.",
				entryType: "finding",
			}),
			doc({
				id: "usewhen-match",
				title: "Transport note",
				useWhen: "when shaping the agent context envelope payload",
				content: "Short body.",
				entryType: "reference",
			}),
			doc({
				id: "agent-tool-context-envelope",
				title: "Stable agent tool context envelope",
				useWhen: "designing tool envelopes for AI callers",
				content: "Keep responses bounded and additive.",
				entryType: "design",
			}),
		];
		const index = buildKnowledgeSearchIndex(docs, []);
		const exact = searchKnowledgeIndex(index, {
			query: "agent-tool-context-envelope",
		});
		expect(exact.items[0]?.id).toBe("agent-tool-context-envelope");

		const nl = searchKnowledgeIndex(index, {
			query: "context envelope",
		});
		expect(nl.items[0]?.id).toBe("agent-tool-context-envelope");
		expect(nl.items[1]?.id).toBe("usewhen-match");
		expect(nl.items[2]?.id).toBe("body-only-match");
	});

	it("excludes superseded targets by default and redirects exact-ID queries with supersededBy", () => {
		const docs = [
			doc({
				id: "old-policy",
				title: "Legacy retention policy",
				content: "Old rule for retention window.",
				useWhen: "checking retention policy",
			}),
			doc({
				id: "new-policy",
				title: "Current retention policy",
				content: "Updated rule for retention window.",
				useWhen: "checking retention policy",
			}),
		];
		const edges: KnowledgeSearchCitationEdge[] = [
			{
				citingId: "new-policy",
				citedId: "old-policy",
				citationType: "supersedes",
			},
		];
		const index = buildKnowledgeSearchIndex(docs, edges);

		const ranked = searchKnowledgeIndex(index, { query: "retention policy" });
		expect(ranked.items.map((h) => h.id)).toEqual(["new-policy"]);

		const exact = searchKnowledgeIndex(index, { query: "old-policy" });
		expect(exact.items[0]?.id).toBe("old-policy");
		expect(exact.items[0]?.supersededBy).toBe("new-policy");

		const optedIn = searchKnowledgeIndex(index, {
			query: "retention policy",
			includeSuperseded: true,
		});
		expect(optedIn.items.map((h) => h.id)).toContain("old-policy");
	});

	it("keeps primary items pure BM25F and degree-normalizes separate related neighbors", () => {
		const docs = [
			doc({
				id: "specific-owner",
				title: "MCP citation pagination design",
				useWhen: "paginating depth-1 citations over MCP",
				content: "Details of cursor paging for citation edges.",
			}),
			doc({
				id: "peer-specialist",
				title: "Graph edge ordering",
				useWhen: "choosing traversal order between peers",
				content: "Opaque markers only.",
			}),
			doc({
				id: "mega-hub",
				title: "Release overview hub",
				useWhen: "general releases",
				content: "Links everywhere.",
			}),
			...Array.from({ length: 16 }, (_, i) =>
				doc({
					id: `spoke-${i}`,
					title: `Spoke ${i}`,
					content: "Unrelated note.",
				}),
			),
		];
		const edges: KnowledgeSearchCitationEdge[] = [
			{
				citingId: "specific-owner",
				citedId: "peer-specialist",
				citationType: "supports",
			},
			{
				citingId: "specific-owner",
				citedId: "mega-hub",
				citationType: "supports",
			},
			...Array.from({ length: 16 }, (_, i) => ({
				citingId: `spoke-${i}`,
				citedId: "mega-hub",
				citationType: "supports",
			})),
		];
		const index = buildKnowledgeSearchIndex(docs, edges);
		const res = searchKnowledgeIndex(index, {
			query: "citation pagination cursor",
		});

		expect(res.items[0]?.id).toBe("specific-owner");
		expect(res.items.map((h) => h.id)).not.toContain("mega-hub");
		expect(res.related[0]?.id).toBe("peer-specialist");
		expect(res.related.length).toBeLessThanOrEqual(5);
		expect(res.related.some((r) => r.id === "mega-hub")).toBe(true);
		expect(
			res.related.findIndex((r) => r.id === "peer-specialist"),
		).toBeLessThan(res.related.findIndex((r) => r.id === "mega-hub"));
	});

	it("extracts bounded snippets <= 180 chars centered on matches", () => {
		const body = `${"alpha ".repeat(80)}needle target phrase here ${"omega ".repeat(80)}`;
		const snippet = extractSearchSnippet(body, ["needle", "phrase"]);
		expect(snippet.length).toBeLessThanOrEqual(180);
		expect(snippet.toLowerCase()).toContain("needle");
	});

	it("filters projected index rows strictly on useWhen when useWhenOnly is true", () => {
		const rows = [
			{
				id: "r1",
				domain: "build-agents",
				entryType: "reference",
				title: "Secret needle title",
				useWhen: "when editing workflows",
			},
			{
				id: "r2",
				domain: "build-agents",
				entryType: "reference",
				title: "Other doc",
				useWhen: "when checking needle routing",
			},
			{
				id: "r3",
				domain: "build-agents",
				entryType: "finding",
				title: "Needle null trigger",
				useWhen: null,
			},
		];
		expect(
			filterKnowledgeIndexRows(rows, { q: "needle", useWhenOnly: true }).map(
				(r) => r.id,
			),
		).toEqual(["r2"]);
		expect(
			filterKnowledgeIndexRows(rows, { q: "needle", useWhenOnly: false }).map(
				(r) => r.id,
			),
		).toEqual(["r1", "r2", "r3"]);
	});

	it("gates didYouMean suggestions away from content, foreign IDs, and oversized slugs", () => {
		const index = buildKnowledgeSearchIndex(
			[
				doc({
					id: "agent-contract-design-basis",
					title: "Agent contract design basis",
					useWhen: "verifying agent contract sections",
					content: "unrelated foreignxyzword",
				}),
				doc({
					id: "knowledge-confidence-policy",
					title: "Knowledge confidence policy",
					useWhen: "setting or raising confidence scores",
				}),
				doc({
					id: "knowledge-syntropy-protocol",
					title: "Knowledge syntropy protocol",
					useWhen: "curating hub knowledge",
				}),
			],
			[],
		);
		expect(suggestKnowledgeIdsFromIndex(index, "agent-contract")).toContain(
			"agent-contract-design-basis",
		);
		expect(
			suggestKnowledgeIdsFromIndex(
				index,
				"knowledge-confidence-stability-policy",
			),
		).toContain("knowledge-confidence-policy");
		expect(
			suggestKnowledgeIdsFromIndex(index, "knowledge-syntropy-protocl"),
		).toContain("knowledge-syntropy-protocol");
		// Body-only token, completely foreign slugs, and oversized slugs (>256 chars) must return [].
		expect(suggestKnowledgeIdsFromIndex(index, "foreignxyzword")).toEqual([]);
		expect(
			suggestKnowledgeIdsFromIndex(index, "zzznonexistentatomxyz999"),
		).toEqual([]);
		expect(suggestKnowledgeIdsFromIndex(index, "a".repeat(300))).toEqual([]);
	});

	it("honors limit > 20 in searchKnowledge for hasMore pagination probes", async () => {
		const fake = new FakeKnowledgeStoreAdapter();
		await fake.registerDomain({ id: "build-agents", name: "Build Agents" });
		await fake.withWrite(
			{ operationId: "bulk", message: "seed" },
			async (w) => {
				for (let i = 0; i < 24; i += 1) {
					await w.addKnowledge({
						id: `probe-entry-${i}`,
						domain: "build-agents",
						title: `Probe entry ${i}`,
						content: "Contains shared pagination sentinel word.",
						entryType: "finding",
						sourceType: "manual",
					});
				}
			},
		);
		const rows = await fake.searchKnowledge("build-agents", "sentinel", {
			limit: 21,
		});
		expect(rows).toHaveLength(21);
		expect(
			await fake.searchKnowledge("build-agents", "sentinel", { limit: 0 }),
		).toEqual([]);
	});
});

describe("adapter parity and Doltgres revision cache", () => {
	it("FakeKnowledgeStoreAdapter provides parity across ranked search, index, and suggestions", async () => {
		const fake = new FakeKnowledgeStoreAdapter();
		await fake.registerDomain({ id: "build-agents", name: "Build Agents" });
		await fake.withWrite({ operationId: "op1", message: "seed" }, async (w) => {
			await w.addKnowledge({
				id: "mcp-design-guide",
				domain: "build-agents",
				title: "MCP design guide",
				content: "Stateless Streamable HTTP server guide.",
				useWhen: "building MCP tools",
				entryType: "guide",
				sourceType: "manual",
			});
		});
		const ranked = await fake.searchKnowledgeRanked({ query: "MCP tools" });
		expect(ranked.items[0]?.id).toBe("mcp-design-guide");
		const legacy = await fake.searchKnowledge("build-agents", "MCP tools");
		expect(legacy[0]?.id).toBe("mcp-design-guide");
		expect(await fake.suggestKnowledgeIds("mcp-desgn-guide")).toEqual([
			"mcp-design-guide",
		]);
		const idx = await fake.listKnowledgeIndex({
			q: "MCP",
			useWhenOnly: true,
		});
		expect(idx.map((r) => r.id)).toEqual(["mcp-design-guide"]);
	});

	it("caches per HEAD revision, deduplicates in-flight loads, retries on HEAD drift, and evicts errors", async () => {
		let head = "rev-1";
		let driftDuringLoad = false;
		let failOnce = false;
		let knowledgeLoads = 0;
		const executedSql: string[] = [];

		const unsafe = vi.fn(async (sqlText: string) => {
			executedSql.push(sqlText);
			if (sqlText.includes("dolt_hashof('HEAD')")) {
				return [{ hash: head }];
			}
			if (sqlText.includes("FROM knowledge WHERE id IN")) {
				return [
					{
						id: "alpha-doc",
						domain: "build-agents",
						title: "Alpha doc",
						content: "Alpha body text.",
						use_when: "testing alpha",
						entry_type: "reference",
						confidence_pct: 50,
						source_type: "manual",
						tags: ["alpha"],
					},
				];
			}
			if (sqlText.includes("FROM knowledge")) {
				knowledgeLoads += 1;
				if (failOnce) {
					failOnce = false;
					const err = new Error("boom");
					err.name = "PostgresError";
					throw err;
				}
				if (driftDuringLoad) {
					// Flip HEAD *during* the projected load so attempt 0 sees a mismatch and must retry.
					driftDuringLoad = false;
					head = "rev-after-drift";
				}
				await new Promise((resolve) => setTimeout(resolve, 10));
				const docId =
					head === "rev-after-drift" ? "post-drift-doc" : "alpha-doc";
				if (sqlText.includes("content,")) {
					return [
						{
							id: docId,
							domain: "build-agents",
							title:
								docId === "post-drift-doc" ? "Post drift alpha" : "Alpha doc",
							content: "Alpha body text.",
							use_when: "testing alpha",
							entry_type: "reference",
							tags: '["alpha"]',
						},
					];
				}
				return [
					{
						id: docId,
						domain: "build-agents",
						title:
							docId === "post-drift-doc" ? "Post drift alpha" : "Alpha doc",
						use_when: "testing alpha",
						entry_type: "reference",
					},
				];
			}
			if (sqlText.includes("FROM citations")) {
				return [];
			}
			return [];
		});

		const adapter = new DoltgresKnowledgeStoreAdapter({
			sql: { unsafe, options: { max: 5 } } as unknown as Sql,
		});

		// Concurrent calls at rev-1 share one in-flight projected load.
		const [a, b] = await Promise.all([
			adapter.searchKnowledgeRanked({ query: "alpha" }),
			adapter.searchKnowledgeRanked({ query: "alpha" }),
		]);
		expect(a.items[0]?.id).toBe("alpha-doc");
		expect(b.items[0]?.id).toBe("alpha-doc");
		expect(knowledgeLoads).toBe(1);

		// Warm hit on same revision skips knowledge table scan and returns ranked row.
		const legacyRows = await adapter.searchKnowledge("build-agents", "alpha");
		expect(legacyRows.map((r) => r.id)).toEqual(["alpha-doc"]);
		expect(knowledgeLoads).toBe(1);

		// Projected listKnowledgeIndex never runs SELECT * or fetches content.
		executedSql.length = 0;
		const idxRows = await adapter.listKnowledgeIndex({
			q: "alpha",
			useWhenOnly: true,
		});
		expect(idxRows.map((r) => r.id)).toEqual(["alpha-doc"]);
		const indexQueries = executedSql.filter(
			(s) => s.includes("FROM knowledge") && !s.includes("WHERE id IN"),
		);
		expect(indexQueries.length).toBeGreaterThanOrEqual(1);
		for (const q of indexQueries) {
			expect(q).not.toContain("SELECT *");
			expect(q).not.toContain("content");
		}

		// New revision + failed load evicts in-flight error so subsequent retry succeeds.
		head = "rev-err";
		failOnce = true;
		await expect(
			adapter.searchKnowledgeRanked({ query: "alpha" }),
		).rejects.toThrow();
		const afterErr = await adapter.searchKnowledgeRanked({ query: "alpha" });
		expect(afterErr.items[0]?.id).toBe("alpha-doc");

		// HEAD drift *during* load triggers exact retry (attempt 0 discarded, attempt 1 succeeds).
		head = "rev-drift";
		driftDuringLoad = true;
		const beforeDriftLoads = knowledgeLoads;
		const afterDrift = await adapter.searchKnowledgeRanked({ query: "alpha" });
		expect(knowledgeLoads).toBe(beforeDriftLoads + 2);
		expect(afterDrift.items[0]?.id).toBe("post-drift-doc");
	});
});
