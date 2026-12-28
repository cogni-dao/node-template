// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/tests/graph-neighborhood`
 * Purpose: Unit tests for bounded depth 1–2 cycle-safe neighborhood traversal (`readKnowledgeNeighborhoodFromSnapshot`)
 *   and `FakeKnowledgeStoreAdapter.readKnowledgeNeighborhood` parity.
 * Scope: In-memory snapshots and `FakeKnowledgeStoreAdapter`; no database.
 * Invariants: BOUNDED_DATA_READS, CYCLE_SAFE, INDEX_CARRIES_NO_CONTENT.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-recall-path
 * @internal
 */

import { describe, expect, it } from "vitest";
import { FakeKnowledgeStoreAdapter } from "../src/adapters/fake/index.js";
import { readKnowledgeNeighborhoodFromSnapshot } from "../src/domain/graph-neighborhood.js";
import type { KnowledgeGraphSnapshot } from "../src/domain/knowledge-graph.js";

function makeSnapshot(): KnowledgeGraphSnapshot {
	const nodes = ["a", "b", "c", "d", "e", "f", "g"].map((id) => ({
		id,
		domain: "build-agents",
		title: `Title ${id}`,
		entryType: "reference",
		confidencePct: 50,
		sourceType: "manual",
	}));
	return {
		revision: "rev-1",
		domains: ["build-agents"],
		nodes,
		citations: [
			{ id: "e1", citingId: "a", citedId: "b", citationType: "supports" },
			{ id: "e2", citingId: "a", citedId: "c", citationType: "extends" },
			{ id: "e3", citingId: "b", citedId: "a", citationType: "supports" }, // cycle
			{ id: "e4", citingId: "d", citedId: "a", citationType: "tracks" },
			{ id: "e5", citingId: "b", citedId: "e", citationType: "supports" },
			{ id: "e6", citingId: "c", citedId: "f", citationType: "extends" },
			{ id: "e7", citingId: "e", citedId: "g", citationType: "supports" }, // depth 3 (excluded)
		],
	};
}

describe("readKnowledgeNeighborhoodFromSnapshot", () => {
	it("returns null root and empty arrays when entry is absent", () => {
		const res = readKnowledgeNeighborhoodFromSnapshot(makeSnapshot(), {
			id: "missing",
		});
		expect(res).toEqual({
			root: null,
			nodes: [],
			edges: [],
			nextCursor: null,
			truncated: false,
		});
	});

	it("paginates depth-1 edges deterministically with cursor", () => {
		const snap = makeSnapshot();
		const page1 = readKnowledgeNeighborhoodFromSnapshot(snap, {
			id: "a",
			depth: 1,
			limit: 2,
		});
		expect(page1.root?.id).toBe("a");
		expect(page1.edges).toHaveLength(2);
		expect(page1.truncated).toBe(true);
		expect(page1.nextCursor).toBe("2");

		const page2 = readKnowledgeNeighborhoodFromSnapshot(snap, {
			id: "a",
			depth: 1,
			limit: 2,
			cursor: page1.nextCursor ?? undefined,
		});
		expect(page2.edges).toHaveLength(2);
		expect(page2.truncated).toBe(false);
		expect(page2.nextCursor).toBeNull();
		const ids1 = new Set(page1.edges.map((e) => e.id));
		expect(page2.edges.every((e) => !ids1.has(e.id))).toBe(true);
	});

	it("filters direction and citationTypes cleanly", () => {
		const snap = makeSnapshot();
		const outOnly = readKnowledgeNeighborhoodFromSnapshot(snap, {
			id: "a",
			direction: "out",
		});
		expect(outOnly.edges.every((e) => e.direction === "out")).toBe(true);
		expect(outOnly.nodes.map((n) => n.id).sort()).toEqual(["b", "c"]);

		const tracksOnly = readKnowledgeNeighborhoodFromSnapshot(snap, {
			id: "a",
			direction: "in",
			citationTypes: ["tracks"],
		});
		expect(tracksOnly.nodes.map((n) => n.id)).toEqual(["d"]);
	});

	it("traverses depth-2 cycle-safely without descending to depth 3", () => {
		const res = readKnowledgeNeighborhoodFromSnapshot(makeSnapshot(), {
			id: "a",
			depth: 2,
		});
		const nodeIds = res.nodes.map((n) => n.id).sort();
		expect(nodeIds).toEqual(["b", "c", "d", "e", "f"]);
		expect(nodeIds).not.toContain("g");
		expect(res.nodes.every((n) => !("content" in n))).toBe(true);
	});

	it("caps node count at limit (max 50) and reports truncation", () => {
		const nodes = Array.from({ length: 65 }, (_, i) => ({
			id: `n${i}`,
			domain: "build-agents",
			title: `Node ${i}`,
			entryType: "reference",
			confidencePct: 50,
			sourceType: "manual",
		}));
		const citations = Array.from({ length: 64 }, (_, i) => ({
			id: `edge-${i}`,
			citingId: "n0",
			citedId: `n${i + 1}`,
			citationType: "supports",
		}));
		const res = readKnowledgeNeighborhoodFromSnapshot(
			{ revision: "r", domains: ["build-agents"], nodes, citations },
			{ id: "n0", depth: 2, limit: 50 },
		);
		expect(res.nodes.length).toBe(50);
		expect(res.truncated).toBe(true);
	});

	it("matches FakeKnowledgeStoreAdapter.readKnowledgeNeighborhood", async () => {
		const fake = new FakeKnowledgeStoreAdapter();
		await fake.registerDomain({ id: "build-agents", name: "Build Agents" });
		await fake.withWrite({ operationId: "s", message: "seed" }, async (w) => {
			await w.addKnowledge({
				id: "root-entry",
				domain: "build-agents",
				title: "Root",
				content: "Body",
				entryType: "reference",
				sourceType: "manual",
			});
			await w.addKnowledge({
				id: "child-entry",
				domain: "build-agents",
				title: "Child",
				content: "Body",
				entryType: "reference",
				sourceType: "manual",
			});
			await w.addCitation({
				citingId: "root-entry",
				citedId: "child-entry",
				citationType: "supports",
			});
		});
		const res = await fake.readKnowledgeNeighborhood({
			id: "root-entry",
			depth: 1,
			direction: "out",
		});
		expect(res.root?.id).toBe("root-entry");
		expect(res.nodes.map((n) => n.id)).toEqual(["child-entry"]);
	});
});
