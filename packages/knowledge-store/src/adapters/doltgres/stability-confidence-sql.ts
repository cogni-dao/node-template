// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/adapters/doltgres/stability-confidence-sql`
 * Purpose: SQL twin of the stability confidence policy, for ORDER BY and keyset seeks.
 * Scope: Builds one SQL expression. No I/O.
 * Invariants:
 *   - SQL_MATCHES_TS: the expression orders rows by exactly the value `stabilityConfidence` returns.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-confidence-definition
 * @internal
 */

import {
  DAY_MS,
  STABILITY_CONFIDENCE_V1,
  type StabilityConfidencePolicy,
} from "../../domain/stability-confidence.js";
import { escapeValue } from "./util.js";

/**
 * SQL twin of `stabilityConfidence` over the `knowledge` table columns, for ORDER BY and
 * keyset seeks. Timestamps are literals computed from `now`, so the database only compares.
 */
export function stabilityConfidenceSql(
  now: Date,
  policy: StabilityConfidencePolicy = STABILITY_CONFIDENCE_V1
): string {
  const exempt = policy.exemptEntryTypes.map(escapeValue).join(", ");
  const at = "COALESCE(updated_at, created_at)";
  const steps = [...policy.steps].reverse();
  const branches = steps
    .map(([minAgeDays, pct]) => {
      const cutoff = new Date(now.getTime() - minAgeDays * DAY_MS).toISOString();
      // Same literal comparison the createdAt keyset seek already runs on Doltgres.
      return `WHEN ${at} <= ${escapeValue(cutoff)} THEN ${pct}`;
    })
    .join(" ");
  const youngest = policy.steps[0]?.[1] ?? 0;
  return `(CASE WHEN entry_type IN (${exempt}) THEN confidence_pct WHEN ${at} IS NULL THEN confidence_pct ${branches} ELSE ${youngest} END)`;
}
