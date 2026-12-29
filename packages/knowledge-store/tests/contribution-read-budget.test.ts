// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/tests/contribution-read-budget`
 * Purpose: Prove all DoltgresKnowledgeContributionAdapter reads and audited DoltgresKnowledgeStoreAdapter
 *   reads enforce readBrowseWithinBudget deadlines (-> KnowledgeBusyError) and SQL LIMIT bounds,
 *   without running dolt.commits probes after KnowledgeBusyError.
 * Scope: Fake stalled/recording postgres.js clients; no live Doltgres.
 * Side-effects: none
 * Links: packages/knowledge-store/src/adapters/doltgres/contribution-adapter.ts, packages/knowledge-store/src/adapters/doltgres/index.ts, bug.0130
 * @internal
 */

import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";

import {
  DoltgresKnowledgeContributionAdapter,
  DoltgresKnowledgeStoreAdapter,
} from "../src/adapters/doltgres/index.js";
import { KnowledgeBusyError } from "../src/port/knowledge-store.port.js";

const HEAD = "a".repeat(32);
const baseRecord = {
  id: "contrib-1",
  branch: "contrib/agent-1",
  base_commit: "base123",
  head_commit: HEAD,
  commit_count: 1,
  state: "open",
  principal_kind: "agent",
  principal_id: "agent-1",
  message: "test",
  merged_commit: null,
  closed_reason: null,
  idempotency_key: null,
  created_at: new Date("2026-12-01T00:00:00.000Z"),
  resolved_at: null,
  resolved_by: null,
};

function makeBranchStub(): Sql {
  return {
    options: { max: 1 },
    unsafe: vi.fn(async () => []),
    reserve: vi.fn(async () => ({
      unsafe: async () => [],
      release: () => undefined,
    })),
  } as unknown as Sql;
}

describe("DoltgresKnowledgeContributionAdapter read budgets (bug.0130)", () => {
  it("times out stalled read methods with KnowledgeBusyError and skips dolt.commits probe", async () => {
    vi.useFakeTimers();
    try {
      const queries: string[] = [];
      const stalledSql = {
        options: { max: 1 },
        unsafe: vi.fn((query: string) => {
          queries.push(query);
          return new Promise<never>(() => undefined);
        }),
      } as unknown as Sql;

      const cases: Array<
        [string, (a: DoltgresKnowledgeContributionAdapter) => Promise<unknown>]
      > = [
        ["list", (a) => a.list({ state: "open", limit: 10 })],
        ["getById", (a) => a.getById("contrib-1")],
        ["findOpenForPrincipal", (a) => a.findOpenForPrincipal("agent-1")],
        ["listCommits", (a) => a.listCommits("contrib-1")],
        ["diff", (a) => a.diff("contrib-1")],
        ["diffCitations", (a) => a.diffCitations("contrib-1")],
        ["touchedIds", (a) => a.touchedIds("contrib-1")],
        [
          "readParityContext",
          (a) =>
            a.readParityContext({
              ref: HEAD,
              entryIds: ["a"],
              targetIds: ["b"],
            }),
        ],
      ];

      for (const [label, run] of cases) {
        // Fresh pool object per case so a quarantined permit from one case does not affect the next.
        const caseQueries: string[] = [];
        const caseSql = {
          options: { max: 1 },
          unsafe: vi.fn((query: string) => {
            caseQueries.push(query);
            return new Promise<never>(() => undefined);
          }),
        } as unknown as Sql;
        const adapter = new DoltgresKnowledgeContributionAdapter({
          sql: caseSql,
          branchSql: makeBranchStub(),
          readTimeoutMs: 25,
        });
        const pending = expect(run(adapter), label).rejects.toBeInstanceOf(
          KnowledgeBusyError
        );
        await vi.advanceTimersByTimeAsync(25);
        await pending;
        expect(
          caseQueries.some((q) => q.includes("FROM dolt.commits")),
          `${label} should not probe dolt.commits on busy timeout`
        ).toBe(false);
      }

      // Also verify diff timeout AFTER metadata succeeds does not probe dolt.commits.
      const diffQueries: string[] = [];
      const diffSql = {
        options: { max: 1 },
        unsafe: vi.fn((query: string) => {
          diffQueries.push(query);
          if (query.includes("FROM knowledge_contributions")) {
            return Promise.resolve([baseRecord]);
          }
          return new Promise<never>(() => undefined);
        }),
      } as unknown as Sql;
      const diffAdapter = new DoltgresKnowledgeContributionAdapter({
        sql: diffSql,
        branchSql: makeBranchStub(),
        readTimeoutMs: 25,
      });
      const diffPending = expect(
        diffAdapter.diff("contrib-1")
      ).rejects.toBeInstanceOf(KnowledgeBusyError);
      await vi.advanceTimersByTimeAsync(25);
      await diffPending;
      expect(diffQueries.some((q) => q.includes("FROM dolt.commits"))).toBe(
        false
      );
      void stalledSql;
      void queries;
    } finally {
      vi.useRealTimers();
    }
  });

  it("queues concurrent diff and diffCitations safely on max:1 without self-deadlock", async () => {
    const queries: string[] = [];
    const sql = {
      options: { max: 1 },
      unsafe: vi.fn(async (query: string) => {
        queries.push(query);
        if (query.includes("FROM knowledge_contributions")) {
          return [baseRecord];
        }
        return [];
      }),
    } as unknown as Sql;
    const adapter = new DoltgresKnowledgeContributionAdapter({
      sql,
      branchSql: makeBranchStub(),
      readTimeoutMs: 500,
    });

    const [entries, citations] = await Promise.all([
      adapter.diff("contrib-1"),
      adapter.diffCitations("contrib-1"),
    ]);
    expect(entries).toEqual([]);
    expect(citations).toEqual([]);
    expect(queries.filter((q) => q.includes("dolt_diff"))).toHaveLength(2);
  });

  it("clamps contribution list limit and bounds listCommits with LIMIT 500", async () => {
    const queries: string[] = [];
    const sql = {
      options: { max: 1 },
      unsafe: vi.fn(async (query: string) => {
        queries.push(query);
        return [];
      }),
    } as unknown as Sql;
    const adapter = new DoltgresKnowledgeContributionAdapter({
      sql,
      branchSql: makeBranchStub(),
    });

    await adapter.list({ state: "all", limit: 9999 });
    await adapter.listCommits("contrib-1");

    expect(queries[0]).toMatch(/LIMIT 500$/);
    expect(queries[1]).toMatch(/LIMIT 500$/);
  });
});

describe("DoltgresKnowledgeStoreAdapter audited read bounds (bug.0130)", () => {
  it("emits LIMIT clauses on citation and listKnowledge reads and times out with KnowledgeBusyError", async () => {
    const queries: string[] = [];
    const sql = {
      options: { max: 5 },
      unsafe: vi.fn(async (query: string) => {
        queries.push(query);
        return [];
      }),
    } as unknown as Sql;
    const store = new DoltgresKnowledgeStoreAdapter({ sql });

    await store.listCitationsByCitingId("a");
    await store.listCitationsByCitedId("a");
    await store.listKnowledge("meta", { q: "needle", limit: 9999 });
    await store.log(9999);

    expect(queries[0]).toMatch(/ORDER BY created_at, id LIMIT 1000$/);
    expect(queries[1]).toMatch(/ORDER BY created_at, id LIMIT 1000$/);
    expect(queries[2]).toMatch(/ORDER BY created_at DESC LIMIT 5000$/);
    expect(queries[3]).toMatch(/LIMIT 500$/);

    vi.useFakeTimers();
    try {
      const stalled = new DoltgresKnowledgeStoreAdapter({
        sql: {
          options: { max: 2 },
          unsafe: vi.fn(() => new Promise<never>(() => undefined)),
        } as unknown as Sql,
        browseTimeoutMs: 25,
      });
      const pending = expect(stalled.getKnowledge("x")).rejects.toBeInstanceOf(
        KnowledgeBusyError
      );
      await vi.advanceTimersByTimeAsync(25);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });
});
