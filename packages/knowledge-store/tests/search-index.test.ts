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

	it("skips HTML body tokenization, clears retained HTML content without mutating input, and keeps metadata searchable", () => {
		const htmlDoc = doc({
			id: "latency-chart",
			title: "Latency distribution curve",
			useWhen: "inspecting p95 latency histogram visual",
			tags: ["chart", "histogram"],
			entryType: "html",
			content:
				"<script>const htmlSecretTokenXYZ = 'chartjs-payload';</script>".repeat(
					50,
				),
		});
		const mdDoc = doc({
			id: "markdown-guide",
			title: "Plain guide",
			entryType: "guide",
			content: "alpha beta gamma delta",
		});
		const originalHtmlContent = htmlDoc.content;
		const index = buildKnowledgeSearchIndex([htmlDoc, mdDoc], []);

		// Input document is never mutated.
		expect(htmlDoc.content).toBe(originalHtmlContent);
		// Retained indexed HTML doc clears raw markup so it consumes no heap and never leaks into snippets.
		expect(index.docsById.get("latency-chart")?.doc.content).toBe("");
		// avgFieldLens.content ignores HTML docs (4 tokens from mdDoc only, not diluted by HTML doc).
		expect(index.avgFieldLens.content).toBe(4);
		// HTML body tokens do NOT match.
		expect(
			searchKnowledgeIndex(index, { query: "htmlSecretTokenXYZ" }).items,
		).toEqual([]);
		// Metadata (title, useWhen, tags, id) stays searchable with empty snippet.
		const hit = searchKnowledgeIndex(index, { query: "histogram curve" });
		expect(hit.items[0]?.id).toBe("latency-chart");
		expect(hit.items[0]?.snippet).toBe("");

		// All-HTML corpus does not produce NaN avgFieldLens.content.
		const allHtmlIndex = buildKnowledgeSearchIndex([htmlDoc], []);
		expect(Number.isFinite(allHtmlIndex.avgFieldLens.content)).toBe(true);
		expect(allHtmlIndex.avgFieldLens.content).toBe(1);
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

	it("keys on dolt_hashof('HEAD') + dolt_diff_summary, survives non-knowledge HEAD churn, isolates citations invalidation, supports SWR, falls back on 42883, excludes HTML in SQL, and caps warm revision probes", async () => {
		const createDeferred = <T = void>() => {
			let resolve!: (value: T | PromiseLike<T>) => void;
			let reject!: (reason?: unknown) => void;
			const promise = new Promise<T>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		};

		let head = "head-1";
		const headDiffs = new Map<string, string[]>();
		let driftMode: "none" | "non-knowledge" | "knowledge" = "none";
		let failNextSearchLoad = false;
		let hangRevision = false;
		let knowledgeLoads = 0;
		let indexLoads = 0;
		let activeRevChecks = 0;
		let maxActiveRevChecks = 0;
		let nextSearchGate: {
			entered: ReturnType<typeof createDeferred>;
			release: ReturnType<typeof createDeferred>;
		} | null = null;
		let nextFailThrown: ReturnType<typeof createDeferred> | null = null;
		const releaseHungRevisions: Array<() => void> = [];
		const hungRevPromises: Array<Promise<void>> = [];
		const executedSql: string[] = [];

		const diffRows = (sqlText: string) => {
			const match = /dolt_diff_summary\('([^']+)', '([^']+)'\)/.exec(sqlText);
			const key = match ? `${match[1]}->${match[2]}` : "";
			const tables = headDiffs.get(key) ?? [];
			return tables.map((t) => ({ from_table_name: t, to_table_name: t }));
		};

		const unsafe = vi.fn(async (sqlText: string) => {
			executedSql.push(sqlText);
			if (sqlText.includes("dolt_hashof('HEAD')")) {
				if (hangRevision) {
					activeRevChecks += 1;
					maxActiveRevChecks = Math.max(maxActiveRevChecks, activeRevChecks);
					const finished = createDeferred();
					hungRevPromises.push(finished.promise);
					try {
						await new Promise<void>((resolve) => {
							releaseHungRevisions.push(resolve);
						});
					} finally {
						activeRevChecks -= 1;
						finished.resolve();
					}
				}
				return [{ hash: head }];
			}
			if (sqlText.includes("dolt_diff_summary(")) {
				return diffRows(sqlText);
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
				const isSearchLoad = sqlText.includes("CASE WHEN entry_type = 'html'");
				if (isSearchLoad) knowledgeLoads += 1;
				else indexLoads += 1;
				if (isSearchLoad && failNextSearchLoad) {
					failNextSearchLoad = false;
					const err = new Error("boom");
					err.name = "PostgresError";
					nextFailThrown?.resolve();
					nextFailThrown = null;
					throw err;
				}
				if (driftMode !== "none") {
					const prev = head;
					const mode = driftMode;
					driftMode = "none";
					head =
						mode === "non-knowledge"
							? "head-non-knowledge-drift"
							: "head-knowledge-drift";
					headDiffs.set(
						`${prev}->${head}`,
						mode === "non-knowledge"
							? ["public.work_items"]
							: ["public.knowledge"],
					);
				}
				if (isSearchLoad && nextSearchGate) {
					const gate = nextSearchGate;
					nextSearchGate = null;
					gate.entered.resolve();
					await gate.release.promise;
				}
				const docId =
					head === "head-knowledge-drift"
						? "post-drift-doc"
						: head === "head-swr-new"
							? "swr-new-doc"
							: "alpha-doc";
				if (isSearchLoad) {
					return [
						{
							id: docId,
							domain: "build-agents",
							title:
								docId === "post-drift-doc"
									? "Post drift alpha"
									: docId === "swr-new-doc"
										? "SWR fresh alpha"
										: "Alpha doc",
							content: "Alpha body text.",
							use_when: "testing alpha",
							entry_type: "reference",
							tags: '["alpha"]',
						},
						{
							id: "html-visual",
							domain: "build-agents",
							title: "Alpha html chart",
							content: "",
							use_when: "viewing alpha chart",
							entry_type: "html",
							tags: '["visual"]',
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
			searchRevisionDeadlineMs: 1_500,
			searchRefreshGraceMs: 250,
			searchMaxStaleMs: 60_000,
		});

		// Concurrent cold calls share one in-flight projected load and exclude HTML in SQL.
		const coldGate = {
			entered: createDeferred(),
			release: createDeferred(),
		};
		nextSearchGate = coldGate;
		const coldA = adapter.searchKnowledgeRanked({ query: "alpha" });
		const coldB = adapter.searchKnowledgeRanked({ query: "alpha" });
		try {
			await coldGate.entered.promise;
		} finally {
			coldGate.release.resolve();
		}
		const [a, b] = await Promise.all([coldA, coldB]);
		expect(a.items[0]?.id).toBe("alpha-doc");
		expect(b.items[0]?.id).toBe("alpha-doc");
		expect(knowledgeLoads).toBe(1);
		expect(
			executedSql.some((q) =>
				q.includes(
					"CASE WHEN entry_type = 'html' THEN '' ELSE content END AS content",
				),
			),
		).toBe(true);

		// Projected listKnowledgeIndex never runs SELECT * or fetches content.
		executedSql.length = 0;
		const idxRows = await adapter.listKnowledgeIndex({
			q: "alpha",
			useWhenOnly: true,
		});
		expect(idxRows.map((r) => r.id)).toEqual(["alpha-doc"]);
		expect(indexLoads).toBe(1);
		const indexQueries = executedSql.filter(
			(s) => s.includes("FROM knowledge") && !s.includes("WHERE id IN"),
		);
		expect(indexQueries.length).toBeGreaterThanOrEqual(1);
		for (const q of indexQueries) {
			expect(q).not.toContain("SELECT *");
			expect(q).not.toContain("content");
		}

		// Non-knowledge HEAD churn (public.work_items) fast-forwards without reloading either cache.
		headDiffs.set("head-1->head-work-item-commit", ["public.work_items"]);
		head = "head-work-item-commit";
		const legacyRows = await adapter.searchKnowledge("build-agents", "alpha");
		expect(legacyRows.map((r) => r.id)).toEqual(["alpha-doc"]);
		expect(knowledgeLoads).toBe(1);
		await adapter.listKnowledgeIndex({ q: "alpha", useWhenOnly: true });
		expect(indexLoads).toBe(1);

		// Citations-only commit invalidates searchIndexCache, NOT indexRowsCache.
		headDiffs.set("head-work-item-commit->head-citations-2", [
			"public.citations",
		]);
		head = "head-citations-2";
		await adapter.searchKnowledgeRanked({ query: "alpha" });
		expect(knowledgeLoads).toBe(2);
		await adapter.listKnowledgeIndex({ q: "alpha", useWhenOnly: true });
		expect(indexLoads).toBe(1);

		// Slow refresh serves warm stale index within grace, then serves fresh once released.
		headDiffs.set("head-citations-2->head-swr-new", ["public.knowledge"]);
		head = "head-swr-new";
		const swrGate = {
			entered: createDeferred(),
			release: createDeferred(),
		};
		nextSearchGate = swrGate;
		try {
			const staleHit = await adapter.searchKnowledgeRanked({ query: "alpha" });
			await swrGate.entered.promise;
			expect(staleHit.items[0]?.id).toBe("alpha-doc");
		} finally {
			swrGate.release.resolve();
		}
		await vi.waitFor(
			async () => {
				const freshHit = await adapter.searchKnowledgeRanked({
					query: "alpha",
				});
				expect(freshHit.items[0]?.id).toBe("swr-new-doc");
			},
			{ timeout: 2_000, interval: 5 },
		);

		// Failing background refresh serves warm index without throwing and recovers cleanly.
		headDiffs.set("head-swr-new->head-swr-fail", ["public.knowledge"]);
		head = "head-swr-fail";
		failNextSearchLoad = true;
		const failLoadThrown = createDeferred();
		nextFailThrown = failLoadThrown;
		const warmDuringErr = await adapter.searchKnowledgeRanked({
			query: "alpha",
		});
		await failLoadThrown.promise;
		expect(warmDuringErr.items[0]?.id).toBe("swr-new-doc");
		expect(failNextSearchLoad).toBe(false);

		const loadsBeforeRecover = knowledgeLoads;
		await vi.waitFor(
			async () => {
				await adapter.searchKnowledgeRanked({ query: "alpha" });
				expect(knowledgeLoads).toBeGreaterThan(loadsBeforeRecover);
			},
			{ timeout: 2_000, interval: 5 },
		);

		// Repeated warm timeouts across caches hold exactly 1 concurrent revision permit.
		hangRevision = true;
		try {
			await Promise.all([
				adapter.searchKnowledgeRanked({ query: "alpha" }),
				adapter.listKnowledgeIndex({ q: "alpha", useWhenOnly: true }),
				adapter.suggestKnowledgeIds("alpha-doc"),
			]);
			expect(maxActiveRevChecks).toBe(1);
		} finally {
			hangRevision = false;
			while (releaseHungRevisions.length > 0) {
				releaseHungRevisions.shift()?.();
			}
			await Promise.all(hungRevPromises);
		}

		// Cold adapter: failed load evicts error (re-wrapped as KnowledgeBusyError) and retry succeeds.
		let coldAttempts = 0;
		const coldHead = "cold-1";
		const coldAdapter = new DoltgresKnowledgeStoreAdapter({
			sql: {
				unsafe: vi.fn(async (sqlText: string) => {
					if (sqlText.includes("dolt_hashof('HEAD')")) {
						return [{ hash: coldHead }];
					}
					if (sqlText.includes("dolt_diff_summary(")) {
						return [];
					}
					if (sqlText.includes("FROM knowledge")) {
						coldAttempts += 1;
						if (coldAttempts === 1) {
							const err = new Error("boom");
							err.name = "PostgresError";
							throw err;
						}
						return [
							{
								id: "alpha-doc",
								domain: "build-agents",
								title: "Alpha doc",
								content: "Alpha body text.",
								use_when: "testing alpha",
								entry_type: "reference",
							},
						];
					}
					return [];
				}),
				options: { max: 5 },
			} as unknown as Sql,
		});
		await expect(
			coldAdapter.searchKnowledgeRanked({ query: "alpha" }),
		).rejects.toMatchObject({ name: "KnowledgeBusyError" });
		const recovered = await coldAdapter.searchKnowledgeRanked({
			query: "alpha",
		});
		expect(recovered.items[0]?.id).toBe("alpha-doc");

		// Mid-load non-knowledge drift succeeds in 1 attempt; knowledge drift retries once and discards attempt 0.
		let driftAttempts = 0;
		let driftHead = "drift-nk-1";
		const driftDiffs = new Map<string, string[]>();
		let driftKind: "non-knowledge" | "knowledge" | "none" = "non-knowledge";
		const driftAdapter = new DoltgresKnowledgeStoreAdapter({
			sql: {
				unsafe: vi.fn(async (sqlText: string) => {
					if (sqlText.includes("dolt_hashof('HEAD')")) {
						return [{ hash: driftHead }];
					}
					if (sqlText.includes("dolt_diff_summary(")) {
						const match = /dolt_diff_summary\('([^']+)', '([^']+)'\)/.exec(
							sqlText,
						);
						const tables = match
							? (driftDiffs.get(`${match[1]}->${match[2]}`) ?? [])
							: [];
						return tables.map((t) => ({
							from_table_name: t,
							to_table_name: t,
						}));
					}
					if (sqlText.includes("FROM knowledge")) {
						driftAttempts += 1;
						if (driftKind !== "none") {
							const prev = driftHead;
							const kind = driftKind;
							driftKind = "none";
							driftHead = kind === "non-knowledge" ? "drift-nk-2" : "drift-k-2";
							driftDiffs.set(
								`${prev}->${driftHead}`,
								kind === "non-knowledge"
									? ["public.domains"]
									: ["public.knowledge"],
							);
						}
						return [
							{
								id:
									driftHead === "drift-k-2"
										? "post-drift-doc"
										: "alpha-drift-doc",
								domain: "build-agents",
								title: "Alpha drift doc",
								content: "Alpha body text.",
								use_when: "testing alpha",
								entry_type: "reference",
							},
						];
					}
					return [];
				}),
				options: { max: 5 },
			} as unknown as Sql,
		});
		await driftAdapter.searchKnowledgeRanked({ query: "alpha" });
		expect(driftAttempts).toBe(1);

		driftKind = "knowledge";
		driftHead = "drift-k-1";
		driftDiffs.set("drift-nk-2->drift-k-1", ["public.knowledge"]);
		const afterDrift = await driftAdapter.searchKnowledgeRanked({
			query: "alpha",
		});
		expect(driftAttempts).toBe(3);
		expect(afterDrift.items[0]?.id).toBe("post-drift-doc");

		// SQLSTATE 42883 on dolt_diff_summary latches false once and falls back to rebuilding on HEAD change.
		const fallbackSql: string[] = [];
		let fallbackHead = "legacy-1";
		let fallbackLoads = 0;
		const fallbackAdapter = new DoltgresKnowledgeStoreAdapter({
			sql: {
				unsafe: vi.fn(async (sqlText: string) => {
					fallbackSql.push(sqlText);
					if (sqlText.includes("dolt_hashof('HEAD')")) {
						return [{ hash: fallbackHead }];
					}
					if (sqlText.includes("dolt_diff_summary(")) {
						const err = new Error(
							"function dolt_diff_summary(unknown, unknown) does not exist",
						) as Error & { code: string };
						err.name = "PostgresError";
						err.code = "42883";
						throw err;
					}
					if (sqlText.includes("FROM knowledge")) {
						fallbackLoads += 1;
						return [
							{
								id: fallbackLoads === 1 ? "legacy-doc-1" : "legacy-doc-2",
								domain: "build-agents",
								title: "Legacy alpha",
								content: "Alpha body text.",
								use_when: "testing alpha",
								entry_type: "reference",
							},
						];
					}
					return [];
				}),
				options: { max: 5 },
			} as unknown as Sql,
		});
		const fb1 = await fallbackAdapter.searchKnowledgeRanked({ query: "alpha" });
		expect(fb1.items[0]?.id).toBe("legacy-doc-1");
		fallbackHead = "legacy-2";
		const fb2 = await fallbackAdapter.searchKnowledgeRanked({ query: "alpha" });
		expect(fb2.items[0]?.id).toBe("legacy-doc-2");
		fallbackHead = "legacy-3";
		await fallbackAdapter.searchKnowledgeRanked({ query: "alpha" });
		expect(
			fallbackSql.filter((q) => q.includes("dolt_diff_summary(")).length,
		).toBe(1);
		expect(fallbackLoads).toBe(3);
	});
});
