// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/domain/stability-confidence`
 * Purpose: Read-time knowledge confidence from how long an atom's text has held still.
 * Scope: Pure policy. No I/O. Adapters apply it to every row they read.
 * Invariants:
 *   - CONFIDENCE_IS_STABILITY: confidence predicts that an atom's content stays unchanged. A row's
 *     value is the step for the days since its last write (`updated_at`).
 *   - POLICY_IS_VERSIONED_DATA: the step table is the policy. A changed table gets a new `id`.
 *   - EXEMPT_ROWS_KEEP_STORED: `goal` and `hypothesis` rows keep their stored value (human
 *     commitment; EDO outcome resolution).
 *   - NO_AGE_NO_DERIVATION: a row with no timestamp keeps its stored value.
 *   - HOURLY_CLOCK: readers floor `now` to the UTC hour, so one hour of reads (and keyset pages)
 *     agree on every value.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-confidence-definition
 * @public
 */

export const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export interface StabilityConfidencePolicy {
  /** Immutable policy id. A changed table is a new id. */
  readonly id: string;
  /** Entry types whose stored confidence is served unchanged. */
  readonly exemptEntryTypes: readonly string[];
  /** `[minAgeDays, confidencePct]`, ascending by age; the first step starts at 0 days. */
  readonly steps: readonly (readonly [number, number])[];
}

/**
 * stability@1. Backtested 2026-12-19 on node-template's hub history: days since the last
 * content write ranked 30-day stability at AUC 0.62–0.80 over five windows; the stored
 * policy-v1 values ranked it below chance. Values follow 20 + 6·log2(1 + days), rounded
 * to 5 and capped at 70, so a young hub sits at 20–50 and 100 is unreachable.
 */
export const STABILITY_CONFIDENCE_V1: StabilityConfidencePolicy = {
  id: "stability@1",
  exemptEntryTypes: ["goal", "hypothesis"],
  steps: [
    [0, 20],
    [1, 25],
    [3, 30],
    [5, 35],
    [10, 40],
    [20, 45],
    [30, 50],
    [60, 55],
    [120, 60],
    [240, 65],
    [365, 70],
  ],
};

export interface StabilityConfidenceRow {
  readonly entryType: string | null | undefined;
  readonly storedPct: number | null | undefined;
  readonly updatedAt: Date | string | null | undefined;
  readonly createdAt?: Date | string | null | undefined;
}

/** `now` floored to the UTC hour (HOURLY_CLOCK). */
export function confidenceClock(now: Date = new Date()): Date {
  return new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
}

function toTime(value: Date | string | null | undefined): number | null {
  if (value == null || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** The confidence a reader serves for one row. */
export function stabilityConfidence(
  row: StabilityConfidenceRow,
  now: Date,
  policy: StabilityConfidencePolicy = STABILITY_CONFIDENCE_V1
): number | null {
  const stored = row.storedPct == null ? null : Number(row.storedPct);
  if (policy.exemptEntryTypes.includes(row.entryType ?? "")) return stored;
  const at = toTime(row.updatedAt) ?? toTime(row.createdAt);
  if (at === null) return stored;
  const ageDays = Math.max(0, (now.getTime() - at) / DAY_MS);
  let value = policy.steps[0]?.[1] ?? stored;
  for (const [minAgeDays, pct] of policy.steps) {
    if (ageDays >= minAgeDays) value = pct;
  }
  return value;
}
