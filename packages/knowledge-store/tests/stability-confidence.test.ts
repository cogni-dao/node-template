// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/tests/stability-confidence`
 * Purpose: Guards the read-time confidence policy (stability@1) and its SQL twin.
 * Scope: Pure policy and SQL-string assertions; no database.
 * Invariants: CONFIDENCE_IS_STABILITY, EXEMPT_ROWS_KEEP_STORED, NO_AGE_NO_DERIVATION, HOURLY_CLOCK, SQL_MATCHES_TS.
 * Side-effects: none
 * Links: packages/knowledge-store/src/domain/stability-confidence.ts, https://node-template.cognidao.org/knowledge/knowledge-confidence-definition
 * @internal
 */

import { describe, expect, it } from "vitest";

import { stabilityConfidenceSql } from "../src/adapters/doltgres/stability-confidence-sql.js";
import {
  confidenceClock,
  STABILITY_CONFIDENCE_V1,
  stabilityConfidence,
} from "../src/domain/stability-confidence.js";

const NOW = new Date("2026-12-19T12:00:00.000Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const atom = (ageDays: number, storedPct = 100) => ({
  entryType: "guide",
  storedPct,
  updatedAt: daysAgo(ageDays),
});

describe("stability@1 serves confidence from days since the last write", () => {
  it("ignores the stored value: a guide stored at 100 but edited today serves 20", () => {
    expect(stabilityConfidence(atom(0), NOW)).toBe(20);
  });

  it("rises with stillness and never reaches 100", () => {
    expect(stabilityConfidence(atom(7), NOW)).toBe(35);
    expect(stabilityConfidence(atom(30), NOW)).toBe(50);
    expect(stabilityConfidence(atom(10_000), NOW)).toBe(70);
  });

  it("keeps the stored value of goals and hypotheses", () => {
    expect(
      stabilityConfidence({ ...atom(0, 64), entryType: "hypothesis" }, NOW)
    ).toBe(64);
    expect(stabilityConfidence({ ...atom(0, 90), entryType: "goal" }, NOW)).toBe(
      90
    );
  });

  it("keeps the stored value when the row has no timestamp", () => {
    expect(
      stabilityConfidence(
        { entryType: "guide", storedPct: 30, updatedAt: null },
        NOW
      )
    ).toBe(30);
  });

  it("falls back to created_at and clamps a future write to age 0", () => {
    expect(
      stabilityConfidence(
        { entryType: "rule", storedPct: 30, updatedAt: null, createdAt: daysAgo(30) },
        NOW
      )
    ).toBe(50);
    expect(stabilityConfidence(atom(-2), NOW)).toBe(20);
  });

  it("floors the clock to the UTC hour so keyset pages agree", () => {
    expect(confidenceClock(new Date("2026-12-19T12:59:59.999Z"))).toEqual(NOW);
  });
});

describe("SQL twin orders rows by the same value", () => {
  // Evaluate the generated CASE for one timestamp: first matching WHEN wins.
  function evalSql(sql: string, at: Date): number {
    const whens = [
      ...sql.matchAll(
        /<= '([^']+)' THEN (\d+)/g
      ),
    ];
    for (const [, cutoff, pct] of whens) {
      if (at.getTime() <= Date.parse(cutoff as string)) return Number(pct);
    }
    const youngest = sql.match(/ELSE (\d+) END\)$/);
    return Number(youngest?.[1]);
  }

  it("matches stabilityConfidence at every step boundary and between steps", () => {
    const sql = stabilityConfidenceSql(NOW);
    const ages = STABILITY_CONFIDENCE_V1.steps.flatMap(([d]) => [
      d,
      d + 0.5,
      Math.max(0, d - 0.01),
    ]);
    for (const age of [...ages, -1, 5000]) {
      expect(evalSql(sql, daysAgo(age))).toBe(
        stabilityConfidence(atom(age), NOW)
      );
    }
  });

  it("serves stored confidence for exempt types and timestamp-less rows", () => {
    expect(stabilityConfidenceSql(NOW)).toMatch(
      /^\(CASE WHEN entry_type IN \('goal', 'hypothesis'\) THEN confidence_pct WHEN COALESCE\(updated_at, created_at\) IS NULL THEN confidence_pct /
    );
  });
});

describe("a browse page chain keeps its first page's confidence clock", () => {
  it("serves and seeks page 2 at the cursor's clock, even an hour later", async () => {
    const { DoltgresKnowledgeStoreAdapter } = await import(
      "../src/adapters/doltgres/index.js"
    );
    const { browseQuery, nextBrowseCursor } = await import(
      "../src/domain/browse.js"
    );
    const queries: string[] = [];
    const sql = {
      unsafe: async (query: string) => {
        if (query.includes("dolt_hashof")) return [{ hash: "head-a" }];
        if (query.startsWith("SELECT COUNT(*)")) return [{ total: 0 }];
        queries.push(query);
        return [];
      },
    };
    const store = new DoltgresKnowledgeStoreAdapter({ sql: sql as never });
    const firstClock = confidenceClock(new Date(Date.now() - 3_600_000));
    const { signature } = browseQuery({ sort: "confidencePct" });
    const cursor = nextBrowseCursor(
      signature,
      {
        id: "a",
        domain: "d",
        entityId: null,
        useWhen: null,
        title: "A",
        entryType: "guide",
        confidencePct: 30,
        sourceType: "human",
        createdAt: null,
      },
      "confidencePct",
      30,
      firstClock
    );
    await store.browseKnowledge({ sort: "confidencePct", cursor });
    expect(queries[0]).toContain(`<= '${firstClock.toISOString()}' THEN 20`);
  });

  it("refuses a cursor whose clock is older than 24 hours", async () => {
    const { browseQuery, nextBrowseCursor } = await import(
      "../src/domain/browse.js"
    );
    const { signature } = browseQuery({ sort: "confidencePct" });
    const stale = nextBrowseCursor(
      signature,
      {
        id: "a",
        domain: "d",
        entityId: null,
        useWhen: null,
        title: "A",
        entryType: "guide",
        confidencePct: 30,
        sourceType: "human",
        createdAt: null,
      },
      "confidencePct",
      30,
      new Date(Date.now() - 25 * 3_600_000)
    );
    expect(() => browseQuery({ sort: "confidencePct", cursor: stale })).toThrow(
      /expired/
    );
  });
});

describe("WRITE_MOVES_UPDATED_AT on the direct write plane", () => {
  async function updateSql(update: Record<string, unknown>): Promise<string> {
    const { DoltgresKnowledgeStoreAdapter } = await import(
      "../src/adapters/doltgres/index.js"
    );
    let captured = "";
    const sql = {
      unsafe: async (query: string) => {
        if (query.startsWith("UPDATE knowledge")) {
          captured = query;
          return [
            {
              id: "a",
              domain: "d",
              title: "A",
              content: "x",
              entry_type: "guide",
              confidence_pct: 30,
              source_type: "human",
            },
          ];
        }
        if (query.includes("entry_type")) return [{ entry_type: "guide" }];
        return [];
      },
    };
    const store = new DoltgresKnowledgeStoreAdapter({ sql: sql as never });
    (store as unknown as { scopeOpen: boolean }).scopeOpen = true;
    await store.updateKnowledge("a", update);
    return captured;
  }

  it("a content update resets the atom's age", async () => {
    expect(await updateSql({ content: "new text" })).toContain(
      "updated_at = now()"
    );
  });

  it("a confidence-only update (EDO recompute) keeps the atom's age", async () => {
    expect(await updateSql({ confidencePct: 55 })).not.toContain("updated_at");
  });
});
