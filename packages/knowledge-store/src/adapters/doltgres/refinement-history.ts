// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/adapters/doltgres/refinement-history`
 * Purpose: Read every atom's content revisions, review status, added citations and validated
 *   uses from Dolt history, shaped for the refinement standard.
 * Scope: Five bounded reads on the main branch, up to an end instant. No writes.
 * Invariants:
 *   - FULL_CONTENT: content comes from `dolt_diff_knowledge` columns, never the truncated
 *     history API.
 *   - ONE_INBOX_ONE_REVISION: consecutive commits of one contribution on one atom are one
 *     revision (drafts inside an inbox are not churn).
 *   - MERGE_COMMIT_IS_THE_REVISION: when a merge made its own commit (`merged_commit` is not an
 *     inbox commit), that commit's diff against main is the revision, dated at merge time; the
 *     inbox's branch commits for the same atom are dropped. A fast-forward merge keeps the
 *     branch commits, dated at commit time.
 *   - REVIEWED_MEANS_OTHER_MERGER: a revision is reviewed when its contribution merged and
 *     `resolved_by` differs from the contributor.
 *   - USE_IS_VALIDATED_SPEC: a use is a done item whose latest validation is pass or notes and
 *     whose spec refs name the atom.
 *   - NO_DIFF_JOINS: dolt_diff tables are read alone and joined in code (Doltgres 0.57.3 panics
 *     on hash joins keyed by their commit columns).
 *   - CAPPED_IS_INCOMPLETE: a read past its row cap is reported, never silently truncated.
 *   - EXEMPT_ROWS_SKIPPED: goal and hypothesis atoms are not scored.
 * Side-effects: IO (database reads)
 * Links: packages/knowledge-store/src/domain/refinement-standard.ts
 * @public
 */

import type {
  AtomHistory,
  KnowledgeRevision,
  KnowledgeUse,
} from "../../domain/refinement-standard.js";

/** Runs one read-only query; the caller owns budgets and cancellation. */
export type RefinementHistoryQuery = (
  text: string,
) => Promise<readonly Record<string, unknown>[]>;

export const REFINEMENT_HISTORY_MAX_ROWS = 20_000;
const EXEMPT = new Set(["goal", "hypothesis"]);

export interface RefinementHistory {
  readonly histories: ReadonlyMap<string, AtomHistory>;
  readonly rows: {
    revisions: number;
    commits: number;
    contributions: number;
    citations: number;
    uses: number;
  };
  readonly capped: boolean;
}

function doltUtc(at: Date): string {
  if (Number.isNaN(at.getTime())) throw new Error("invalid_window");
  return at.toISOString().replace("T", " ").replace("Z", "");
}

/** A Dolt timestamp as text ("2026-12-16 19:59:59.301", zone optional) to epoch ms, UTC. */
function ms(value: unknown): number {
  const text = String(value).trim().replace(" ", "T");
  return Date.parse(/(Z|[+-]\d\d(:?\d\d)?)$/i.test(text) ? text : `${text}Z`);
}

/** Spec refs arrive as jsonb arrays or JSON text; anything else names no atom. */
function specRefs(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function readRefinementHistory(
  query: RefinementHistoryQuery,
  end: Date,
): Promise<RefinementHistory> {
  const before = doltUtc(end);
  const cap = REFINEMENT_HISTORY_MAX_ROWS;
  // NO_DIFF_JOINS: Doltgres 0.57.3 panics on a hash join keyed by a dolt_diff commit column once
  // history grows, so each table is read alone and joined here.
  const revisionRows = await query(
    `SELECT COALESCE(d.to_id, d.from_id) AS atom, d.diff_type, CAST(d.to_commit_date AS TEXT) AS at, d.to_commit, d.to_content, COALESCE(d.to_entry_type, d.from_entry_type) AS entry_type FROM dolt_diff_knowledge d WHERE d.to_commit <> 'WORKING' AND d.to_commit_date < '${before}' AND (d.diff_type <> 'modified' OR d.from_content IS DISTINCT FROM d.to_content) ORDER BY d.to_commit_date, d.to_commit LIMIT ${cap + 1}`,
  );
  const commitRows = await query(
    `SELECT contribution_id, commit_hash FROM knowledge_contribution_commits LIMIT ${cap + 1}`,
  );
  const contributionRows = await query(
    `SELECT id, state, principal_id, resolved_by, merged_commit FROM knowledge_contributions LIMIT ${cap + 1}`,
  );
  const citationRows = await query(
    `SELECT d.to_citing_id AS atom, d.to_commit FROM dolt_diff_citations d WHERE d.to_commit <> 'WORKING' AND d.diff_type = 'added' AND d.to_commit_date < '${before}' LIMIT ${cap + 1}`,
  );
  const useRows = await query(
    `SELECT a.item_id, a.seq, a.verdict, CAST(a.created_at AS TEXT) AS at, w.spec_refs FROM work_item_artifacts a JOIN work_items w ON w.id = a.item_id WHERE a.kind = 'validation' AND w.status = 'done' AND a.created_at < '${before}' LIMIT ${cap + 1}`,
  );

  const inboxOf = new Map(
    commitRows
      .slice(0, cap)
      .map((r) => [String(r.commit_hash), String(r.contribution_id)]),
  );
  const contributions = new Map(
    contributionRows.slice(0, cap).map((r) => [String(r.id), r]),
  );
  const mergedBy = new Map<string, string>();
  for (const r of contributions.values())
    if (r.merged_commit != null && !inboxOf.has(String(r.merged_commit)))
      mergedBy.set(String(r.merged_commit), String(r.id));
  const citedBy = new Set<string>();
  for (const r of citationRows.slice(0, cap)) {
    const contribution = inboxOf.get(String(r.to_commit));
    if (contribution) citedBy.add(`${String(r.atom)}\u0000${contribution}`);
  }

  const revisions = new Map<string, KnowledgeRevision[]>();
  const lastContribution = new Map<string, string | null>();
  const entryType = new Map<string, string>();
  // MERGE_COMMIT_IS_THE_REVISION: a merge commit that is not an inbox commit speaks for its inbox.
  const kept = revisionRows.slice(0, cap).map((row): Record<string, unknown> => {
    const commit = String(row.to_commit);
    const merged = mergedBy.get(commit);
    const contribution = inboxOf.get(commit) ?? merged ?? null;
    const k = contribution ? contributions.get(contribution) : undefined;
    return {
      ...row,
      contribution_id: contribution,
      merged_by_commit: merged ?? null,
      state: k?.state ?? null,
      principal_id: k?.principal_id ?? null,
      resolved_by: k?.resolved_by ?? null,
    };
  });
  const mergeCommitted = new Set(
    kept
      .filter((r) => r.merged_by_commit != null)
      .map((r) => `${String(r.atom)}\u0000${String(r.merged_by_commit)}`),
  );
  for (const row of kept) {
    const atom = String(row.atom);
    if (
      row.merged_by_commit == null &&
      row.contribution_id != null &&
      mergeCommitted.has(`${atom}\u0000${String(row.contribution_id)}`)
    )
      continue;
    if (row.entry_type) entryType.set(atom, String(row.entry_type));
    const contribution = row.contribution_id ? String(row.contribution_id) : null;
    const reviewed =
      contribution !== null &&
      row.state === "merged" &&
      row.resolved_by != null &&
      String(row.resolved_by) !== String(row.principal_id);
    const revision: KnowledgeRevision = {
      at: ms(row.at),
      content: row.diff_type === "removed" ? null : String(row.to_content ?? ""),
      reviewed,
      addsCitation:
        contribution !== null && citedBy.has(`${atom}\u0000${contribution}`),
    };
    const list = revisions.get(atom) ?? [];
    // ONE_INBOX_ONE_REVISION: a later commit of the same inbox replaces the draft.
    if (contribution !== null && lastContribution.get(atom) === contribution && list.length > 0)
      list[list.length - 1] = revision;
    else list.push(revision);
    revisions.set(atom, list);
    lastContribution.set(atom, contribution);
  }

  const latestValidation = new Map<string, Record<string, unknown>>();
  for (const row of useRows.slice(0, cap)) {
    const id = String(row.item_id);
    const prev = latestValidation.get(id);
    // Legacy rows share seq 0; the later artifact wins the tie.
    if (
      !prev ||
      Number(row.seq) > Number(prev.seq) ||
      (Number(row.seq) === Number(prev.seq) && ms(row.at) > ms(prev.at))
    )
      latestValidation.set(id, row);
  }
  const uses = new Map<string, KnowledgeUse[]>();
  for (const row of latestValidation.values()) {
    if (row.verdict !== "pass" && row.verdict !== "notes") continue;
    const refs = specRefs(row.spec_refs);
    const at = ms(row.at);
    for (const ref of refs) {
      const text = String(ref);
      if (!text.startsWith("knowledge:")) continue;
      const atom = text.slice("knowledge:".length).split("@")[0] ?? "";
      if (!atom) continue;
      const list = uses.get(atom) ?? [];
      list.push({ at });
      uses.set(atom, list);
    }
  }

  const histories = new Map<string, AtomHistory>();
  for (const [atom, list] of revisions) {
    if (EXEMPT.has(entryType.get(atom) ?? "")) continue;
    histories.set(atom, { revisions: list, uses: uses.get(atom) ?? [] });
  }
  return {
    histories,
    rows: {
      revisions: revisionRows.length,
      commits: commitRows.length,
      contributions: contributionRows.length,
      citations: citationRows.length,
      uses: useRows.length,
    },
    capped:
      revisionRows.length > cap ||
      commitRows.length > cap ||
      contributionRows.length > cap ||
      citationRows.length > cap ||
      useRows.length > cap,
  };
}
