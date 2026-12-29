// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/tests/edo-resolver-bfs`
 * Purpose: Unit proof that DoltgresEdoResolverAdapter uses bounded iterative BFS (never WITH RECURSIVE),
 *   respects maxDepth/maxNodes/tracks/shortest-depth, honors deadlines/aborts via KnowledgeBusyError,
 *   and isolates walkChain in a sub-lane so general readers stay responsive.
 * Scope: Fake postgres.js client; does not connect to live Doltgres.
 * Side-effects: none
 * Links: packages/knowledge-store/src/adapters/doltgres/edo-resolver.ts, bug.0130
 * @internal
 */

import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";

import {
  DoltgresEdoResolverAdapter,
  DoltgresKnowledgeStoreAdapter,
  WALK_CHAIN_DEFAULT_DEPTH,
  WALK_CHAIN_DEFAULT_MAX_NODES,
  WALK_CHAIN_MAX_DEPTH,
} from "../src/adapters/doltgres/index.js";
import { KnowledgeBusyError } from "../src/port/knowledge-store.port.js";

interface Edge {
  citing_id: string;
  cited_id: string;
  citation_type: string;
}

function makeRow(id: string): Record<string, unknown> {
  return {
    id,
    domain: "meta",
    entity_id: null,
    title: `Entry ${id}`,
    content: `Body for ${id}`,
    use_when: `when reading ${id}`,
    entry_type: "finding",
    confidence_pct: 50,
    source_type: "agent",
    source_ref: null,
    tags: null,
    evaluate_at: null,
    resolution_strategy: null,
    metric_spec: null,
    kpi_bindings: null,
    created_at: "2026-12-01T00:00:00.000Z",
  };
}

function parseInList(sql: string, column: string): string[] {
  const match = sql.match(new RegExp(`${column} IN \\(([^)]+)\\)`));
  if (!match?.[1]) return [];
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1] ?? "");
}

function createGraphSql(
  nodes: Map<string, Record<string, unknown>>,
  edges: Edge[],
  max = 5
) {
  const queries: string[] = [];
  const cancel = vi.fn();
  const sql = {
    options: { max },
    cancel,
    unsafe: async (query: string) => {
      queries.push(query);
      if (query.startsWith("SELECT * FROM knowledge WHERE id = ")) {
        const id = query.match(/id = '([^']+)'/)?.[1];
        const row = id ? nodes.get(id) : undefined;
        return row ? [row] : [];
      }
      if (query.startsWith("SELECT * FROM knowledge WHERE id IN (")) {
        const ids = parseInList(query, "id");
        return ids
          .map((id) => nodes.get(id))
          .filter((r): r is Record<string, unknown> => r !== undefined)
          .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      }
      if (query.includes("FROM citations WHERE citing_id IN (")) {
        const ids = new Set(parseInList(query, "citing_id"));
        const excludeTracks = query.includes("citation_type <> 'tracks'");
        return edges
          .filter(
            (e) =>
              ids.has(e.citing_id) &&
              (!excludeTracks || e.citation_type !== "tracks")
          )
          .sort(
            (a, b) =>
              a.citing_id.localeCompare(b.citing_id) ||
              a.cited_id.localeCompare(b.cited_id) ||
              a.citation_type.localeCompare(b.citation_type)
          );
      }
      if (query.includes("FROM citations WHERE cited_id IN (")) {
        const ids = new Set(parseInList(query, "cited_id"));
        const excludeTracks = query.includes("citation_type <> 'tracks'");
        return edges
          .filter(
            (e) =>
              ids.has(e.cited_id) &&
              (!excludeTracks || e.citation_type !== "tracks")
          )
          .sort(
            (a, b) =>
              a.cited_id.localeCompare(b.cited_id) ||
              a.citing_id.localeCompare(b.citing_id) ||
              a.citation_type.localeCompare(b.citation_type)
          );
      }
      if (query.includes("FROM knowledge k")) {
        return [];
      }
      return [];
    },
  };
  return { sql: sql as unknown as Sql, queries, cancel };
}

describe("DoltgresEdoResolverAdapter bounded BFS (bug.0130)", () => {
  it("exports safe defaults and caps", () => {
    expect(WALK_CHAIN_DEFAULT_DEPTH).toBe(2);
    expect(WALK_CHAIN_MAX_DEPTH).toBe(5);
    expect(WALK_CHAIN_DEFAULT_MAX_NODES).toBe(200);
  });

  it("walks a dense cyclic 250-node graph in <500ms with O(V/chunk) queries and zero recursive SQL", async () => {
    const nodeCount = 250;
    const nodes = new Map<string, Record<string, unknown>>();
    const edges: Edge[] = [];
    for (let i = 0; i < nodeCount; i++) {
      nodes.set(`n${i}`, makeRow(`n${i}`));
    }
    // Each node gets 8 bidirectional cyclic neighbors -> huge simple-path explosion for WITH RECURSIVE.
    for (let i = 0; i < nodeCount; i++) {
      for (const offset of [1, 2, 3, 7, 13, 29, 53, 97]) {
        edges.push({
          citing_id: `n${i}`,
          cited_id: `n${(i + offset) % nodeCount}`,
          citation_type: "supports",
        });
      }
    }

    const { sql, queries, cancel } = createGraphSql(nodes, edges);
    const store = new DoltgresKnowledgeStoreAdapter({ sql });
    const resolver = new DoltgresEdoResolverAdapter({ sql, store });

    const started = performance.now();
    const chain = await resolver.walkChain("n0", {
      direction: "both",
      maxDepth: 5,
    });
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(500);
    expect(chain.length).toBe(200);
    expect(chain[0]?.entry.id).toBe("n0");
    expect(chain[0]?.depth).toBe(0);
    expect(chain[0]?.edgeFromParent).toBeNull();
    expect(new Set(chain.map((n) => n.entry.id)).size).toBe(chain.length);
    for (let i = 1; i < chain.length; i++) {
      const prev = chain[i - 1];
      const curr = chain[i];
      if (!prev || !curr) throw new Error("unexpected missing chain entry");
      expect(
        curr.depth > prev.depth ||
          (curr.depth === prev.depth &&
            curr.entry.id.localeCompare(prev.entry.id) >= 0)
      ).toBe(true);
    }
    expect(queries.length).toBeLessThanOrEqual(25);
    expect(queries.some((q) => /WITH\s+RECURSIVE/i.test(q))).toBe(false);
    expect(queries.some((q) => /statement_timeout/i.test(q))).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("handles cycles, enforces shortest-depth wins, skips tracks and missing targets without consuming maxNodes", async () => {
    const nodes = new Map<string, Record<string, unknown>>([
      ["root", makeRow("root")],
      ["a", makeRow("a")],
      ["b", makeRow("b")],
      ["target", makeRow("target")],
      ["tracked-only", makeRow("tracked-only")],
    ]);
    const edges: Edge[] = [
      { citing_id: "root", cited_id: "a", citation_type: "supports" },
      { citing_id: "a", cited_id: "b", citation_type: "supports" },
      { citing_id: "b", cited_id: "target", citation_type: "supports" },
      { citing_id: "b", cited_id: "root", citation_type: "supports" },
      // Direct edge puts target at depth 1 (beats depth 3 path root->a->b->target).
      { citing_id: "root", cited_id: "target", citation_type: "extends" },
      // Must be ignored (tracks edge and missing knowledge node).
      { citing_id: "root", cited_id: "task.9999", citation_type: "tracks" },
      { citing_id: "task.9999", cited_id: "tracked-only", citation_type: "tracks" },
      { citing_id: "root", cited_id: "missing-node", citation_type: "supports" },
      { citing_id: "missing-node", cited_id: "tracked-only", citation_type: "supports" },
    ];
    const { sql } = createGraphSql(nodes, edges);
    const store = new DoltgresKnowledgeStoreAdapter({ sql });
    const resolver = new DoltgresEdoResolverAdapter({ sql, store });

    const chain = await resolver.walkChain("root", {
      direction: "out",
      maxDepth: 5,
      maxNodes: 3,
    });
    expect(chain.map((n) => ({ id: n.entry.id, depth: n.depth }))).toEqual([
      { id: "root", depth: 0 },
      { id: "a", depth: 1 },
      { id: "target", depth: 1 },
    ]);
    expect(chain.find((n) => n.entry.id === "target")?.edgeFromParent).toEqual({
      citationType: "extends",
      direction: "out",
    });

    const full = await resolver.walkChain("root", {
      direction: "out",
      maxDepth: 5,
    });
    expect(full.map((n) => n.entry.id)).toEqual(["root", "a", "target", "b"]);
  });

  it("applies default maxDepth=2, clamps maxDepth=10 to 5, and supports maxDepth=0", async () => {
    const nodes = new Map<string, Record<string, unknown>>();
    const edges: Edge[] = [];
    for (let i = 0; i <= 7; i++) {
      nodes.set(`d${i}`, makeRow(`d${i}`));
      if (i > 0) {
        edges.push({
          citing_id: `d${i - 1}`,
          cited_id: `d${i}`,
          citation_type: "supports",
        });
      }
    }
    const { sql } = createGraphSql(nodes, edges);
    const store = new DoltgresKnowledgeStoreAdapter({ sql });
    const resolver = new DoltgresEdoResolverAdapter({ sql, store });

    expect((await resolver.walkChain("d0", { direction: "out" })).map((n) => n.entry.id)).toEqual([
      "d0",
      "d1",
      "d2",
    ]);
    expect(
      (await resolver.walkChain("d0", { direction: "out", maxDepth: 10 })).map(
        (n) => n.entry.id
      )
    ).toEqual(["d0", "d1", "d2", "d3", "d4", "d5"]);
    expect(
      (await resolver.walkChain("d0", { direction: "out", maxDepth: 0 })).map(
        (n) => n.entry.id
      )
    ).toEqual(["d0"]);
  });

  it("returns [] for missing root without issuing citation queries", async () => {
    const { sql, queries } = createGraphSql(new Map(), []);
    const store = new DoltgresKnowledgeStoreAdapter({ sql });
    const resolver = new DoltgresEdoResolverAdapter({ sql, store });

    await expect(resolver.walkChain("nope")).resolves.toEqual([]);
    expect(queries).toHaveLength(1);
  });

  it("throws KnowledgeBusyError on timeout and abort without calling .cancel()", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const stalledSql = {
        options: { max: 5 },
        cancel,
        unsafe: vi.fn(() => new Promise<never>(() => undefined)),
      } as unknown as Sql;
      const store = new DoltgresKnowledgeStoreAdapter({ sql: stalledSql });
      const resolver = new DoltgresEdoResolverAdapter({
        sql: stalledSql,
        store,
        readTimeoutMs: 30,
      });

      const timedOut = expect(resolver.walkChain("root")).rejects.toBeInstanceOf(
        KnowledgeBusyError
      );
      await vi.advanceTimersByTimeAsync(30);
      await timedOut;

      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        resolver.walkChain("root", { signal: preAborted.signal })
      ).rejects.toBeInstanceOf(KnowledgeBusyError);

      const midWalk = new AbortController();
      const pending = expect(
        resolver.walkChain("root", { signal: midWalk.signal })
      ).rejects.toBeInstanceOf(KnowledgeBusyError);
      await vi.advanceTimersByTimeAsync(0);
      midWalk.abort();
      await pending;

      const pendingRes = expect(
        resolver.pendingResolutions(new Date(), { signal: preAborted.signal })
      ).rejects.toBeInstanceOf(KnowledgeBusyError);
      await pendingRes;

      const pendingTimeout = expect(
        resolver.pendingResolutions(new Date())
      ).rejects.toBeInstanceOf(KnowledgeBusyError);
      await vi.advanceTimersByTimeAsync(30);
      await pendingTimeout;

      expect(cancel).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates stalled walkChain calls to the edo.walkChain sub-lane on a shared max:5 pool", async () => {
    vi.useFakeTimers();
    try {
      const pendingWalks: Array<() => void> = [];
      const sql = {
        options: { max: 5 },
        unsafe: vi.fn((query: string) => {
          if (query.includes("'fast-doc'")) {
            return Promise.resolve([makeRow("fast-doc")]);
          }
          return new Promise<Record<string, unknown>[]>((resolve) => {
            pendingWalks.push(() => resolve([]));
          });
        }),
      } as unknown as Sql;
      const store = new DoltgresKnowledgeStoreAdapter({
        sql,
        browseTimeoutMs: 200,
      });
      const resolver = new DoltgresEdoResolverAdapter({
        sql,
        store,
        readTimeoutMs: 200,
      });

      // Launch 3 concurrent walkChain calls — sub-lane width on max:5 (lane width 4) is 2.
      const w1 = resolver.walkChain("slow-1").catch((e: unknown) => e);
      const w2 = resolver.walkChain("slow-2").catch((e: unknown) => e);
      const w3 = resolver.walkChain("slow-3").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(0);

      expect(pendingWalks).toHaveLength(2);

      // General knowledge read shares the same pool and must NOT be blocked by w3 waiting on sub-lane.
      const fast = await store.getKnowledge("fast-doc");
      expect(fast?.id).toBe("fast-doc");

      await vi.advanceTimersByTimeAsync(200);
      expect(await w1).toBeInstanceOf(KnowledgeBusyError);
      expect(await w2).toBeInstanceOf(KnowledgeBusyError);
      expect(await w3).toBeInstanceOf(KnowledgeBusyError);
    } finally {
      vi.useRealTimers();
    }
  });
});
