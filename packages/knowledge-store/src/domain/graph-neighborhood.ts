// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/domain/graph-neighborhood`
 * Purpose: Pure bounded depth 1-2 cycle-safe neighborhood traversal over a `KnowledgeGraphSnapshot`.
 * Scope: Metadata only (zero bodies). No I/O, no SQL, ES2020-compatible.
 * Invariants:
 *   - BOUNDED_DATA_READS: depth capped at 1..2, limit capped at 1..50 (default 20), depth-1 cursor pagination.
 *   - CYCLE_SAFE: visited node set and edge dedup prevent infinite loops or duplicate rows.
 *   - INDEX_CARRIES_NO_CONTENT: returns `KnowledgeGraphNode` projections only.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-recall-path, https://node-template.cognidao.org/knowledge/bounded-data-reads
 * @public
 */

import {
	KNOWLEDGE_NEIGHBORHOOD_LIMIT_MAX,
	type KnowledgeNeighborhoodEdge,
	type KnowledgeNeighborhoodInput,
	type KnowledgeNeighborhoodNode,
	type KnowledgeNeighborhoodResponse,
} from "../contracts.js";
import type {
	KnowledgeGraphCitation,
	KnowledgeGraphNode,
	KnowledgeGraphSnapshot,
} from "./knowledge-graph.js";

const DEFAULT_NEIGHBORHOOD_LIMIT = 20;

interface TraversalEdge {
	readonly citation: KnowledgeGraphCitation;
	readonly direction: "out" | "in";
	readonly neighborId: string;
}

/** Traverse a bounded cycle-safe neighborhood around `input.id` from a projected graph snapshot. */
export function readKnowledgeNeighborhoodFromSnapshot(
	snapshot: KnowledgeGraphSnapshot,
	input: KnowledgeNeighborhoodInput,
): KnowledgeNeighborhoodResponse {
	const depthLimit = Math.min(Math.max(1, input.depth ?? 1), 2);
	const direction = input.direction ?? "both";
	const limit = Math.min(
		Math.max(1, input.limit ?? DEFAULT_NEIGHBORHOOD_LIMIT),
		KNOWLEDGE_NEIGHBORHOOD_LIMIT_MAX,
	);
	const typeFilter =
		input.citationTypes && input.citationTypes.length > 0
			? new Set(input.citationTypes)
			: null;

	const nodesById = new Map<string, KnowledgeGraphNode>();
	for (const node of snapshot.nodes) {
		nodesById.set(node.id, node);
	}

	const rootNode = nodesById.get(input.id) ?? null;
	if (!rootNode) {
		return {
			root: null,
			nodes: [],
			edges: [],
			nextCursor: null,
			truncated: false,
		};
	}

	const adjacency = new Map<string, TraversalEdge[]>();
	const pushEdge = (fromId: string, item: TraversalEdge): void => {
		let list = adjacency.get(fromId);
		if (!list) {
			list = [];
			adjacency.set(fromId, list);
		}
		list.push(item);
	};

	for (const citation of snapshot.citations) {
		if (typeFilter && !typeFilter.has(citation.citationType)) continue;
		if (!nodesById.has(citation.citingId) || !nodesById.has(citation.citedId)) {
			continue;
		}
		if (direction === "both" || direction === "out") {
			pushEdge(citation.citingId, {
				citation,
				direction: "out",
				neighborId: citation.citedId,
			});
		}
		if (direction === "both" || direction === "in") {
			pushEdge(citation.citedId, {
				citation,
				direction: "in",
				neighborId: citation.citingId,
			});
		}
	}

	// Deterministic edge order for stable cursor pagination at depth 1.
	for (const list of adjacency.values()) {
		list.sort(
			(a, b) =>
				a.direction.localeCompare(b.direction) ||
				a.citation.citationType.localeCompare(b.citation.citationType) ||
				a.neighborId.localeCompare(b.neighborId) ||
				a.citation.id.localeCompare(b.citation.id),
		);
	}

	const startOffset =
		depthLimit === 1 && input.cursor ? parseOffsetCursor(input.cursor) : 0;

	if (depthLimit === 1) {
		const allEdges = adjacency.get(rootNode.id) ?? [];
		const uniqueEdges: TraversalEdge[] = [];
		const seenEdges = new Set<string>();
		for (const item of allEdges) {
			if (seenEdges.has(item.citation.id)) continue;
			seenEdges.add(item.citation.id);
			uniqueEdges.push(item);
		}
		const slice = uniqueEdges.slice(startOffset, startOffset + limit);
		const seenNodes = new Set<string>();
		const nodes: KnowledgeNeighborhoodNode[] = [];
		const edges: KnowledgeNeighborhoodEdge[] = [];

		for (const item of slice) {
			edges.push({
				id: item.citation.id,
				source: item.citation.citingId,
				target: item.citation.citedId,
				citationType: item.citation.citationType,
				direction: item.direction,
				depth: 1,
			});
			if (item.neighborId !== rootNode.id && !seenNodes.has(item.neighborId)) {
				const node = nodesById.get(item.neighborId);
				if (node) {
					seenNodes.add(node.id);
					nodes.push({ ...node, depth: 1 });
				}
			}
		}

		const nextOffset = startOffset + slice.length;
		const truncated = nextOffset < uniqueEdges.length;
		return {
			root: { ...rootNode, depth: 0 },
			nodes,
			edges,
			nextCursor: truncated ? String(nextOffset) : null,
			truncated,
		};
	}

	// Depth 2: cycle-safe BFS capped at `limit` neighbor nodes.
	const visited = new Set<string>([rootNode.id]);
	const seenEdges = new Set<string>();
	const nodes: KnowledgeNeighborhoodNode[] = [];
	const edges: KnowledgeNeighborhoodEdge[] = [];
	let frontier: Array<{ id: string; depth: number }> = [
		{ id: rootNode.id, depth: 0 },
	];
	let truncated = false;

	while (frontier.length > 0 && !truncated) {
		const nextFrontier: Array<{ id: string; depth: number }> = [];
		for (const current of frontier) {
			if (current.depth >= depthLimit) continue;
			const nextDepth = current.depth + 1;
			for (const item of adjacency.get(current.id) ?? []) {
				const isNewNode = !visited.has(item.neighborId);
				if (isNewNode && nodes.length >= limit) {
					truncated = true;
					break;
				}
				if (!seenEdges.has(item.citation.id)) {
					seenEdges.add(item.citation.id);
					edges.push({
						id: item.citation.id,
						source: item.citation.citingId,
						target: item.citation.citedId,
						citationType: item.citation.citationType,
						direction: item.direction,
						depth: nextDepth,
					});
				}
				if (isNewNode) {
					const node = nodesById.get(item.neighborId);
					if (node) {
						visited.add(node.id);
						nodes.push({ ...node, depth: nextDepth });
						nextFrontier.push({ id: node.id, depth: nextDepth });
					}
				}
			}
			if (truncated) break;
		}
		frontier = nextFrontier;
	}

	return {
		root: { ...rootNode, depth: 0 },
		nodes,
		edges,
		nextCursor: null,
		truncated,
	};
}

function parseOffsetCursor(cursor: string): number {
	const n = Number.parseInt(cursor, 10);
	if (!Number.isFinite(n) || n < 0 || String(n) !== cursor) return 0;
	return n;
}
