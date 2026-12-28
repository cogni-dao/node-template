// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/tests/search-recall`
 * Purpose: Deterministic 32-query cold-agent recall and 404 recovery benchmark suite for `@cogni-dao/knowledge-store`.
 * Scope: Self-contained synthetic corpus modeling Cogni hub structure (domains, governing priors, tags, `useWhen`,
 *   citation edges, superseded atoms, typos, foreign-hub IDs). No network or DB access.
 * Invariants: Recall@3 >= 0.85, Recall@10 >= 0.95, MRR >= 0.80, ZRR === 0, exact-ID top-1 === 1.00,
 *   typo recovery >= 0.85, foreign-ID false positives === 0.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-search-research
 * @internal
 */

import { describe, expect, it } from "vitest";
import {
	buildKnowledgeSearchIndex,
	type KnowledgeSearchCitationEdge,
	type KnowledgeSearchDocument,
	searchKnowledgeIndex,
	suggestKnowledgeIdsFromIndex,
} from "../src/domain/search-index.js";

const CORPUS: readonly KnowledgeSearchDocument[] = [
	{
		id: "knowledge-syntropy-protocol",
		domain: "build-agents",
		entryType: "rule",
		title: "Keep hub knowledge concise, atomic, and linked",
		useWhen: "creating, refining, or reviewing hub knowledge atoms",
		tags: ["syntropy", "knowledge", "rules"],
		content:
			"Every atom stays atomic, cites peers, passes ToC parity, and avoids sprawl.",
	},
	{
		id: "knowledge-recall-path",
		domain: "build-agents",
		entryType: "reference",
		title: "Recall by index first, then fetch one entry",
		useWhen: "finding existing knowledge before writing or searching the web",
		tags: ["retrieval", "index", "search"],
		content:
			"Route with content-free metadata first, then fetch one chosen atom.",
	},
	{
		id: "knowledge-search-research",
		domain: "build-agents",
		entryType: "finding",
		title: "Evidence for a future knowledge search index",
		useWhen: "deciding whether to add embeddings, vectors, or pgvector",
		tags: ["embeddings", "bm25", "research"],
		content:
			"Below 5000 curated atoms, BM25F plus 1-hop graph expansion beats naive vector RAG.",
	},
	{
		id: "knowledge-usage-telemetry",
		domain: "build-agents",
		entryType: "design",
		title: "Agent atom read counters and the read-miss KPI",
		useWhen: "measuring whether agents find knowledge or counting atom reads",
		tags: ["telemetry", "kpi", "metrics"],
		content:
			"Daily counter table knowledge_read_daily tracks distinct principal-atom units.",
	},
	{
		id: "knowledge-confidence-policy",
		domain: "build-agents",
		entryType: "rule",
		title: "Confidence baseline and raise rules",
		useWhen: "setting or raising confidencePct on a knowledge entry",
		tags: ["confidence", "policy"],
		content:
			"New contributor entries cap at 30 until verified evidence raises confidence.",
	},
	{
		id: "node-mcp-design",
		domain: "build-agents",
		entryType: "design",
		title: "Shared node Streamable HTTP MCP and WebMCP server",
		useWhen: "building or reviewing @cogni-dao/node-mcp or /api/v1/mcp tools",
		tags: ["mcp", "webmcp", "tools"],
		content:
			"Stateless Streamable HTTP MCP server exposing bounded read and write tools.",
	},
	{
		id: "agent-tool-context-envelope",
		domain: "build-agents",
		entryType: "design",
		title: "Stable bounded context envelopes for agent tools",
		useWhen: "shaping tool responses or reducing context window bloat",
		tags: ["envelope", "context", "tools"],
		content:
			"Drop duplicate arrays, preserve additive fields, and normalize errors cleanly.",
	},
	{
		id: "agent-contract-design-basis",
		domain: "build-agents",
		entryType: "reference",
		title: "Basis for the session agent contract",
		useWhen: "editing or validating the agent-contract section of cognition",
		tags: ["contract", "cognition"],
		content:
			"Defines required invariants delivered in the session-start cognition bundle.",
	},
	{
		id: "agent-human-boundary",
		domain: "build-agents",
		entryType: "rule",
		title: "Boundary between human judgment and agent execution",
		useWhen: "deciding whether an action needs human approval or RBAC",
		tags: ["authority", "rbac", "boundary"],
		content:
			"AUTHORITY_IS_NOT_KIND: RBAC gates apply equally to humans and AI bearers.",
	},
	{
		id: "knowledge-contribution-flow",
		domain: "build-agents",
		entryType: "guide",
		title: "Open, commit, review, and merge knowledge contributions",
		useWhen: "proposing changes to hub knowledge via branch inboxes",
		tags: ["contribution", "inbox", "branch"],
		content:
			"All contributor edits land on an open branch inbox before review and merge.",
	},
	{
		id: "knowledge-write-contract",
		domain: "build-agents",
		entryType: "reference",
		title: "Knowledge write roles, gates, and error codes",
		useWhen: "handling knowledge write errors or checking gate rules",
		tags: ["write", "gates", "errors"],
		content:
			"Strict patch preserves content while update reruns all deterministic gates.",
	},
	{
		id: "knowledge-store-schema",
		domain: "build-core",
		entryType: "reference",
		title: "Doltgres knowledge and citations table schema",
		useWhen: "writing SQL against Doltgres knowledge or citations tables",
		tags: ["doltgres", "schema", "sql"],
		content:
			"Doltgres has no ILIKE and LOWER panics on out-of-line text storage.",
	},
	{
		id: "node-schema-update-contract",
		domain: "build-core",
		entryType: "rule",
		title: "Postgres and Doltgres migration contract",
		useWhen: "changing Drizzle schema definitions or generating migrations",
		tags: ["migration", "drizzle", "postgres"],
		content:
			"Append FORCE RLS SQL and run generated migrations cleanly on candidate.",
	},
	{
		id: "bounded-data-reads",
		domain: "build-core",
		entryType: "rule",
		title: "Bounded pagination and projection rules for reads",
		useWhen: "adding list endpoints, cursors, or database projections",
		tags: ["pagination", "cursor", "bounds"],
		content:
			"Reject oversized limits, paginate with opaque cursors, and omit unused bodies.",
	},
	{
		id: "metrics-oss-boundary",
		domain: "build-core",
		entryType: "rule",
		title: "Write-time counters and Prometheus cardinality boundary",
		useWhen: "choosing between Postgres counters, Prometheus, and Loki logs",
		tags: ["metrics", "prometheus", "loki"],
		content:
			"Count high-cardinality keys at write time in Postgres; never put user IDs in labels.",
	},
	{
		id: "record-homes",
		domain: "build-core",
		entryType: "reference",
		title: "Canonical storage home for each data class",
		useWhen: "deciding where durable records versus ephemeral logs live",
		tags: ["storage", "records", "loki"],
		content:
			"Logs are short-retention evidence, never an authoritative ledger.",
	},
	{
		id: "work-status-ladder",
		domain: "build-agents",
		entryType: "rule",
		title: "Work item status stages and exit gates",
		useWhen:
			"transitioning work item status or checking required stage artifacts",
		tags: ["work", "status", "gates"],
		content:
			"Record triage, design_review, implementation_review, and validation before advancing.",
	},
	{
		id: "work-item-triage",
		domain: "build-agents",
		entryType: "guide",
		title: "Triage scoring and research vs design routing",
		useWhen: "triaging a new work item in needs_triage",
		tags: ["triage", "scores", "routing"],
		content:
			"Fill six axes, attach goal label, and set moves or measurement gap.",
	},
	{
		id: "package-release-train",
		domain: "build-core",
		entryType: "reference",
		title: "Coordinated release train for core packages",
		useWhen: "releasing @cogni-dao/knowledge-store or other train members",
		tags: ["release", "train", "packages"],
		content:
			"Release train bumps shared packages together via packages/release-train.json.",
	},
	{
		id: "node-template-architect",
		domain: "build-core",
		entryType: "rule",
		title: "Package placement and fleet reuse architecture",
		useWhen: "deciding whether code belongs in a shared package or app",
		tags: ["architecture", "placement", "packages"],
		content:
			"Fleet-carried mechanisms live in published packages, never duplicated in apps.",
	},
	{
		id: "old-search-draft",
		domain: "build-agents",
		entryType: "design",
		title: "Legacy knowledge search draft",
		useWhen: "legacy substring search notes",
		tags: ["search", "legacy"],
		content: "Superseded substring design notes.",
	},
	{
		id: "activity-attribution",
		domain: "build-core",
		entryType: "rule",
		title: "Caller attribution on all node mutations",
		useWhen: "wiring write endpoints or MCP write handlers",
		tags: ["attribution", "audit", "writes"],
		content:
			"Pass routeAttribution(caller.userId); never derive actor from tool arguments.",
	},
	{
		id: "node-capability-grants-standard",
		domain: "build-core",
		entryType: "rule",
		title: "Scoped agent capability grants and authorizeRoute",
		useWhen: "granting or checking bearer agent write permissions",
		tags: ["grants", "authz", "scopes"],
		content:
			"Scope-gated writes call authorizeRoute with tool id and route id.",
	},
	{
		id: "edo-loop-contract",
		domain: "build-agents",
		entryType: "reference",
		title: "Hypothesis, decision, and outcome chain contract",
		useWhen:
			"creating or resolving EDO hypothesis, decision, or outcome chains",
		tags: ["edo", "hypothesis", "outcome"],
		content:
			"Chain reads separate experimental evidence from governing guidance.",
	},
];

const EDGES: readonly KnowledgeSearchCitationEdge[] = [
	{
		citingId: "knowledge-recall-path",
		citedId: "old-search-draft",
		citationType: "supersedes",
	},
	{
		citingId: "node-mcp-design",
		citedId: "knowledge-recall-path",
		citationType: "supports",
	},
	{
		citingId: "knowledge-usage-telemetry",
		citedId: "metrics-oss-boundary",
		citationType: "supports",
	},
];

const NL_QUERIES: ReadonlyArray<{ q: string; expected: string[] }> = [
	{
		q: "context envelope tool bloat",
		expected: ["agent-tool-context-envelope"],
	},
	{
		q: "read miss counter daily table",
		expected: ["knowledge-usage-telemetry"],
	},
	{
		q: "should we add embeddings or pgvector",
		expected: ["knowledge-search-research"],
	},
	{
		q: "doltgres LOWER panic text column",
		expected: ["knowledge-store-schema"],
	},
	{ q: "cursor pagination limit max", expected: ["bounded-data-reads"] },
	{
		q: "branch inbox contribution merge",
		expected: ["knowledge-contribution-flow"],
	},
	{ q: "human approval RBAC boundary", expected: ["agent-human-boundary"] },
	{ q: "prometheus cardinality user ids", expected: ["metrics-oss-boundary"] },
	{
		q: "confidence baseline raise 30",
		expected: ["knowledge-confidence-policy"],
	},
	{ q: "streamable HTTP webmcp server", expected: ["node-mcp-design"] },
	{ q: "index before body recall order", expected: ["knowledge-recall-path"] },
	{
		q: "shared package placement fleet reuse",
		expected: ["node-template-architect"],
	},
	{ q: "release train knowledge store", expected: ["package-release-train"] },
	{
		q: "migration force RLS drizzle",
		expected: ["node-schema-update-contract"],
	},
	{ q: "logs retention versus ledger", expected: ["record-homes"] },
	{ q: "work item stage exit artifacts", expected: ["work-status-ladder"] },
	{ q: "triage six scores goal label", expected: ["work-item-triage"] },
	{
		q: "strict patch preserves content",
		expected: ["knowledge-write-contract"],
	},
	{
		q: "atomic linked toc parity rules",
		expected: ["knowledge-syntropy-protocol"],
	},
	{
		q: "caller attribution mutation audit",
		expected: ["activity-attribution"],
	},
	{
		q: "authorizeRoute bearer write scopes",
		expected: ["node-capability-grants-standard"],
	},
	{ q: "hypothesis decision outcome chain", expected: ["edo-loop-contract"] },
	{
		q: "agent contract cognition bundle",
		expected: ["agent-contract-design-basis"],
	},
	{
		q: "BM25F graph expansion curated atoms",
		expected: ["knowledge-search-research"],
	},
];

const EXACT_ID_QUERIES = [
	"knowledge-syntropy-protocol",
	"node-mcp-design",
	"agent-tool-context-envelope",
	"bounded-data-reads",
	"knowledge-recall-path",
	"knowledge-usage-telemetry",
	"old-search-draft",
	"work-status-ladder",
];

const TYPO_CASES: ReadonlyArray<{ missing: string; expected: string }> = [
	{ missing: "agent-contract", expected: "agent-contract-design-basis" },
	{
		missing: "knowledge-confidence-stability-policy",
		expected: "knowledge-confidence-policy",
	},
	{
		missing: "knowledge-syntropy-protocl",
		expected: "knowledge-syntropy-protocol",
	},
	{ missing: "node-mcp-desgn", expected: "node-mcp-design" },
	{ missing: "bounded-data-read", expected: "bounded-data-reads" },
	{ missing: "work-status-lader", expected: "work-status-ladder" },
	{
		missing: "knowledge-recall-pth",
		expected: "knowledge-recall-path",
	},
];

const FOREIGN_IDS = [
	"review-design",
	"closeout",
	"node-self-serve-secrets",
	"zzznonexistentatomxyz999",
	"billing-invoice-reconcile",
	"quantum-lattice-compiler",
];

describe("search-recall deterministic gold set (32 queries + 404 recovery)", () => {
	const index = buildKnowledgeSearchIndex(CORPUS, EDGES);

	it("meets Recall@3, Recall@10, MRR, ZRR, and exact-ID top-1 targets", () => {
		let r3 = 0;
		let r10 = 0;
		let mrr = 0;
		let zrr = 0;

		for (const tc of NL_QUERIES) {
			const res = searchKnowledgeIndex(index, { query: tc.q, limit: 10 });
			const ids = res.items.map((h) => h.id);
			if (ids.length === 0) zrr += 1;
			const top3 = new Set(ids.slice(0, 3));
			const top10 = new Set(ids.slice(0, 10));
			r3 += tc.expected.filter((e) => top3.has(e)).length / tc.expected.length;
			r10 +=
				tc.expected.filter((e) => top10.has(e)).length / tc.expected.length;
			const firstRank = ids.findIndex((id) => tc.expected.includes(id));
			if (firstRank >= 0) mrr += 1 / (firstRank + 1);
		}

		const n = NL_QUERIES.length;
		expect(r3 / n).toBeGreaterThanOrEqual(0.85);
		expect(r10 / n).toBeGreaterThanOrEqual(0.95);
		expect(mrr / n).toBeGreaterThanOrEqual(0.8);
		expect(zrr).toBe(0);

		let exactTop1 = 0;
		for (const id of EXACT_ID_QUERIES) {
			const res = searchKnowledgeIndex(index, { query: id, limit: 5 });
			if (res.items[0]?.id === id) exactTop1 += 1;
		}
		expect(exactTop1 / EXACT_ID_QUERIES.length).toBe(1);
		expect(
			searchKnowledgeIndex(index, { query: "old-search-draft" }).items[0]
				?.supersededBy,
		).toBe("knowledge-recall-path");
	});

	it("recovers typos >= 0.85 with zero foreign-ID false positives", () => {
		let recovered = 0;
		for (const tc of TYPO_CASES) {
			const suggestions = suggestKnowledgeIdsFromIndex(index, tc.missing);
			if (suggestions.includes(tc.expected)) recovered += 1;
		}
		expect(recovered / TYPO_CASES.length).toBeGreaterThanOrEqual(0.85);

		const falsePositives = FOREIGN_IDS.filter(
			(id) => suggestKnowledgeIdsFromIndex(index, id).length > 0,
		);
		expect(falsePositives).toEqual([]);
	});
});
