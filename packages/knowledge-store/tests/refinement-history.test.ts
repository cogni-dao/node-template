// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/tests/refinement-history`
 * Purpose: Guards the refinement history reader's shaping: inbox drafts fold into one
 *   revision, review means another merger, citations and validated uses attach, exempt rows drop.
 * Scope: Fake query function; the native Doltgres read is proven by the app component test.
 * Invariants: NO_DIFF_JOINS, ONE_INBOX_ONE_REVISION, MERGE_COMMIT_IS_THE_REVISION, REVIEWED_MEANS_OTHER_MERGER,
 *   USE_IS_VALIDATED_SPEC,
 *   CAPPED_IS_INCOMPLETE, EXEMPT_ROWS_SKIPPED.
 * Side-effects: none
 * Links: packages/knowledge-store/src/adapters/doltgres/refinement-history.ts
 * @internal
 */

import { describe, expect, it } from "vitest";

import { readRefinementHistory } from "../src/adapters/doltgres/refinement-history.js";

const rev = (o: Record<string, unknown>) => ({
  diff_type: "modified",
  entry_type: "guide",
  ...o,
});

interface Fake {
  revisions: Record<string, unknown>[];
  commits?: Record<string, unknown>[];
  contributions?: Record<string, unknown>[];
  citations?: Record<string, unknown>[];
  uses?: Record<string, unknown>[];
}

function fakeQuery(f: Fake, queries: string[] = []) {
  return async (text: string) => {
    queries.push(text);
    expect(text).not.toMatch(/dolt_diff_\w+ d (LEFT )?JOIN/);
    if (text.includes("dolt_diff_knowledge")) return f.revisions;
    if (text.includes("FROM knowledge_contribution_commits")) return f.commits ?? [];
    if (text.includes("FROM knowledge_contributions")) return f.contributions ?? [];
    if (text.includes("dolt_diff_citations")) return f.citations ?? [];
    return f.uses ?? [];
  };
}

describe("readRefinementHistory", () => {
  it("shapes revisions, citations and uses from unjoined reads", async () => {
    const queries: string[] = [];
    const result = await readRefinementHistory(
      fakeQuery(
        {
          revisions: [
            rev({ atom: "a", diff_type: "added", at: "2026-11-01 00:00:00", to_commit: "h0", to_content: "one" }),
            rev({ atom: "a", at: "2026-11-02 00:00:00", to_commit: "h1", to_content: "draft" }),
            rev({ atom: "a", at: "2026-11-02 01:00:00", to_commit: "h2", to_content: "final" }),
            rev({ atom: "a", at: "2026-11-03 00:00:00", to_commit: "h3", to_content: "self" }),
            rev({ atom: "g", diff_type: "added", at: "2026-11-01 00:00:00", to_commit: "h0", to_content: "goal", entry_type: "goal" }),
            rev({ atom: "a", diff_type: "removed", at: "2026-11-04 00:00:00", to_commit: "h4", to_content: null }),
          ],
          commits: [
            { contribution_id: "c1", commit_hash: "h1" },
            { contribution_id: "c1", commit_hash: "h2" },
            { contribution_id: "c2", commit_hash: "h3" },
          ],
          contributions: [
            { id: "c1", state: "merged", principal_id: "agent", resolved_by: "derek", merged_commit: "h2" },
            { id: "c2", state: "merged", principal_id: "agent", resolved_by: "agent", merged_commit: "h3" },
          ],
          citations: [{ atom: "a", to_commit: "h1" }],
          uses: [
            { item_id: "task.1", seq: 1, verdict: "fail", at: "2026-11-02 12:00:00", spec_refs: ["knowledge:a"] },
            { item_id: "task.1", seq: 2, verdict: "pass", at: "2026-11-02 13:00:00", spec_refs: ["knowledge:a"] },
            { item_id: "task.2", seq: 1, verdict: "fail", at: "2026-11-02 13:00:00", spec_refs: '["knowledge:a@abc"]' },
          ],
        },
        queries,
      ),
      new Date("2026-12-01T00:00:00Z"),
    );

    expect(queries).toHaveLength(5);
    expect(queries[0]).toContain("d.to_commit_date < '2026-12-01 00:00:00.000'");
    expect(result.capped).toBe(false);
    expect(result.histories.has("g")).toBe(false);
    const a = result.histories.get("a");
    expect(a?.revisions.map((r) => [r.content, r.reviewed, r.addsCitation])).toEqual([
      ["one", false, false],
      ["final", true, true],
      ["self", false, false],
      [null, false, false],
    ]);
    expect(a?.revisions[1]?.at).toBe(Date.parse("2026-11-02T01:00:00Z"));
    expect(a?.uses).toEqual([{ at: Date.parse("2026-11-02T13:00:00Z") }]);
  });

  it("a merge commit replaces its inbox's branch commits; bad spec refs and seq ties are safe", async () => {
    const result = await readRefinementHistory(
      fakeQuery({
        revisions: [
          rev({ atom: "a", diff_type: "added", at: "2026-11-01 00:00:00", to_commit: "h0", to_content: "one" }),
          // Branch commit dated before main moved; the merge commit m1 supersedes it.
          rev({ atom: "a", at: "2026-11-02 00:00:00", to_commit: "b1", to_content: "branch" }),
          rev({ atom: "a", at: "2026-11-03 00:00:00", to_commit: "h1", to_content: "main moved" }),
          rev({ atom: "a", at: "2026-11-04 00:00:00", to_commit: "m1", to_content: "merged" }),
          // c1 also touched b with no merge row for b: the branch commit stays.
          rev({ atom: "b", diff_type: "added", at: "2026-11-02 00:00:00", to_commit: "b1", to_content: "bee" }),
        ],
        commits: [{ contribution_id: "c1", commit_hash: "b1" }],
        contributions: [
          { id: "c1", state: "merged", principal_id: "agent", resolved_by: "derek", merged_commit: "m1" },
        ],
        uses: [
          { item_id: "task.1", seq: 0, verdict: "fail", at: "2026-11-05 00:00:00", spec_refs: ["knowledge:a"] },
          { item_id: "task.1", seq: 0, verdict: "pass", at: "2026-11-06 00:00:00", spec_refs: ["knowledge:a"] },
          { item_id: "task.2", seq: 1, verdict: "pass", at: "2026-11-06 00:00:00", spec_refs: "not json" },
        ],
      }),
      new Date("2026-12-01T00:00:00Z"),
    );
    const a = result.histories.get("a");
    expect(a?.revisions.map((r) => [r.content, r.reviewed])).toEqual([
      ["one", false],
      ["main moved", false],
      ["merged", true],
    ]);
    expect(a?.revisions[2]?.at).toBe(Date.parse("2026-11-04T00:00:00Z"));
    expect(result.histories.get("b")?.revisions.map((r) => r.reviewed)).toEqual([true]);
    expect(a?.uses).toEqual([{ at: Date.parse("2026-11-06T00:00:00Z") }]);
  });
});
