// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/domain/refinement-standard`
 * Purpose: Classify each knowledge revision as refinement, restructure or churn, and replay
 *   line-level content trust that only reviewed refinement and validated use can raise.
 * Scope: Pure policy. No I/O. The Doltgres history reader feeds it; KPIs and (later) served
 *   confidence read its output.
 * Invariants:
 *   - TRUST_LIVES_IN_TEXT: trust belongs to lines, not atoms. New text starts at the floor; a
 *     line gains trust only when it survives a reviewed refinement or a validated use.
 *   - NO_TIME_NO_LINKS: elapsed time, dormancy and inbound edges never raise trust.
 *   - CHURN_EARNS_NOTHING: an unreviewed write, re-added deleted text (oscillation), or growth
 *     with no new citation (bloat) is churn. Reworking fresh text is not churn by itself: text
 *     that does not survive simply never earns trust. Kept lines gain nothing and the atom's churn
 *     penalty rises until later refinements work it off.
 *   - RESTRUCTURE_RESETS_REPLACED: a reviewed revision that keeps under the vetted-keep share
 *     is restructure: replaced text restarts at the floor, kept text still gains.
 *   - SURVIVAL_NEEDS_EXPOSURE: the honesty measure scores only atoms revised in the window;
 *     text that nobody revisited proves nothing.
 *   - STANDARD_IS_VERSIONED_DATA: thresholds live in the standard object; a changed value is a
 *     new `id`.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-confidence-policy
 * @public
 */

export interface RevisionStandard {
  /** Immutable standard id. A changed threshold is a new id. */
  readonly id: string;
  /** Trust of a new or replaced line. */
  readonly floor: number;
  /** A reviewed revision keeping at least this share of vetted lines is refinement. */
  readonly vettedKeepMin: number;
  /** Character growth allowed without a new outbound citation: share plus fixed slack. */
  readonly growthTolerance: number;
  /** About one 20-word sentence (syntropy rule 7), so small atoms can gain a line. */
  readonly growthSlackChars: number;
  /** Trust gain fraction toward 1 for each kept line, by event. */
  readonly gain: {
    readonly refinement: number;
    readonly restructure: number;
    readonly use: number;
  };
  /** Penalty added per churn revision, and worked off per refinement. */
  readonly churnPenalty: number;
  readonly churnRecovery: number;
  /** Atom confidence ceiling until its first independently reviewed revision. */
  readonly unreviewedCap: number;
  /** Served ceiling; 1 is never served. */
  readonly ceiling: number;
}

export const REVISION_STANDARD_V1: RevisionStandard = {
  id: "revision-class@1",
  floor: 0.1,
  vettedKeepMin: 0.75,
  growthTolerance: 0.1,
  growthSlackChars: 160,
  gain: { refinement: 0.2, restructure: 0.2, use: 0.1 },
  churnPenalty: 0.15,
  churnRecovery: 0.05,
  unreviewedCap: 0.19,
  ceiling: 0.95,
};

export type RevisionClass =
  | "create"
  | "refinement"
  | "restructure"
  | "churn"
  | "remove";

export type ChurnReason = "unreviewed" | "oscillation" | "bloat";

/** One content revision of one atom; `content` null means the atom was removed. */
export interface KnowledgeRevision {
  readonly at: number;
  readonly content: string | null;
  /** Merged from an inbox by someone other than its contributor. */
  readonly reviewed: boolean;
  /** The same revision added an outbound citation from this atom. */
  readonly addsCitation: boolean;
}

/** A done work item cited the atom as its spec and its latest validation passed. */
export interface KnowledgeUse {
  readonly at: number;
}

export interface ClassifiedRevision {
  readonly at: number;
  readonly class: RevisionClass;
  readonly reasons: readonly ChurnReason[];
  /** Share of vetted lines the revision kept (1 when nothing was vetted yet). */
  readonly keptVettedShare: number;
}

export interface AtomTrust {
  readonly lines: readonly string[];
  readonly trust: readonly number[];
  readonly churnPenalty: number;
  readonly reviewedOnce: boolean;
  readonly revisions: readonly ClassifiedRevision[];
  /** Internal: every line a revision deleted, for oscillation. */
  readonly deleted: ReadonlySet<string>;
}

export const EMPTY_ATOM_TRUST: AtomTrust = {
  lines: [],
  trust: [],
  churnPenalty: 0,
  reviewedOnce: false,
  revisions: [],
  deleted: new Set(),
};

/** Non-empty trimmed lines; whitespace-only edits change nothing. */
export function contentLines(text: string | null): string[] {
  if (!text) return [];
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** LCS cell budget; larger pairs fall back to in-order exact matching. */
const LCS_MAX_CELLS = 4_000_000;

/**
 * For each line of `after`, the index of the `before` line it keeps, or -1 when new.
 * Longest common subsequence of lines, so moved text counts as replaced.
 */
export function matchLines(
  before: readonly string[],
  after: readonly string[],
): Int32Array {
  const n = before.length;
  const m = after.length;
  const kept = new Int32Array(m).fill(-1);
  if (n === 0 || m === 0) return kept;
  if (n * m > LCS_MAX_CELLS) {
    const queue = new Map<string, number[]>();
    before.forEach((line, i) => {
      const at = queue.get(line);
      if (at) at.push(i);
      else queue.set(line, [i]);
    });
    let floor = -1;
    after.forEach((line, j) => {
      const at = queue.get(line);
      const next = at?.find((i) => i > floor);
      if (next !== undefined) {
        kept[j] = next;
        floor = next;
      }
    });
    return kept;
  }
  const width = m + 1;
  const table = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        before[i] === after[j]
          ? (table[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(
              table[(i + 1) * width + j] ?? 0,
              table[i * width + j + 1] ?? 0,
            );
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      kept[j] = i;
      i++;
      j++;
    } else if (
      (table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)
    )
      i++;
    else j++;
  }
  return kept;
}

const chars = (lines: readonly string[]) =>
  lines.reduce((sum, line) => sum + line.length, 0);

const sameLines = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((line, i) => line === b[i]);

/**
 * Apply one revision: classify it against the current state, then move line trust.
 * A revision that leaves the lines unchanged (metadata-only, or a merge repeat) is a no-op.
 */
export function applyRevision(
  state: AtomTrust,
  revision: KnowledgeRevision,
  standard: RevisionStandard = REVISION_STANDARD_V1,
): AtomTrust {
  const after = contentLines(revision.content);
  const last = state.revisions.at(-1);
  const existed = last !== undefined && last.class !== "remove";
  if (revision.content === null) {
    if (!existed) return state;
    return {
      ...state,
      lines: [],
      trust: [],
      deleted: new Set([...state.deleted, ...state.lines]),
      revisions: [
        ...state.revisions,
        { at: revision.at, class: "remove", reasons: [], keptVettedShare: 0 },
      ],
    };
  }
  if (!existed) {
    return {
      ...state,
      lines: after,
      trust: after.map(() => standard.floor),
      reviewedOnce: state.reviewedOnce || revision.reviewed,
      revisions: [
        ...state.revisions,
        { at: revision.at, class: "create", reasons: [], keptVettedShare: 1 },
      ],
    };
  }
  if (sameLines(state.lines, after)) return state;

  const kept = matchLines(state.lines, after);
  const keptBefore = new Set<number>();
  for (const i of kept) if (i >= 0) keptBefore.add(i);
  let vetted = 0;
  let vettedKept = 0;
  state.trust.forEach((t, i) => {
    if (t > standard.floor) {
      vetted++;
      if (keptBefore.has(i)) vettedKept++;
    }
  });
  const keptVettedShare = vetted === 0 ? 1 : vettedKept / vetted;
  const removed = state.lines.filter((_, i) => !keptBefore.has(i));
  const added = after.filter((_, j) => (kept[j] ?? -1) < 0);

  const reasons: ChurnReason[] = [];
  if (!revision.reviewed) reasons.push("unreviewed");
  const before = new Set(state.lines);
  if (added.some((line) => state.deleted.has(line) && !before.has(line)))
    reasons.push("oscillation");
  if (
    chars(after) >
      chars(state.lines) * (1 + standard.growthTolerance) +
        standard.growthSlackChars &&
    !revision.addsCitation
  )
    reasons.push("bloat");

  const cls: RevisionClass =
    reasons.length > 0
      ? "churn"
      : keptVettedShare < standard.vettedKeepMin
        ? "restructure"
        : "refinement";
  const gain =
    cls === "refinement"
      ? standard.gain.refinement
      : cls === "restructure"
        ? standard.gain.restructure
        : 0;
  const trust = after.map((_, j) => {
    const from = kept[j] ?? -1;
    if (from < 0) return standard.floor;
    const t = state.trust[from] ?? standard.floor;
    return t + (1 - t) * gain;
  });
  const churnPenalty =
    cls === "churn"
      ? Math.min(1, state.churnPenalty + standard.churnPenalty)
      : cls === "refinement"
        ? Math.max(0, state.churnPenalty - standard.churnRecovery)
        : state.churnPenalty;
  return {
    lines: after,
    trust,
    churnPenalty,
    reviewedOnce: state.reviewedOnce || revision.reviewed,
    deleted: new Set([...state.deleted, ...removed]),
    revisions: [
      ...state.revisions,
      { at: revision.at, class: cls, reasons, keptVettedShare },
    ],
  };
}

/** A validated use exposes every current line; each gains `gain.use` toward 1. */
export function applyUse(
  state: AtomTrust,
  standard: RevisionStandard = REVISION_STANDARD_V1,
): AtomTrust {
  if (state.lines.length === 0) return state;
  return {
    ...state,
    trust: state.trust.map((t) => t + (1 - t) * standard.gain.use),
  };
}

export interface AtomHistory {
  readonly revisions: readonly KnowledgeRevision[];
  readonly uses: readonly KnowledgeUse[];
}

/** Replay revisions and uses in time order up to and including `until` (ms). */
export function replayAtom(
  history: AtomHistory,
  until: number = Number.POSITIVE_INFINITY,
  standard: RevisionStandard = REVISION_STANDARD_V1,
): AtomTrust {
  const events = [
    ...history.revisions.map((r) => ({ at: r.at, revision: r })),
    ...history.uses.map((u) => ({ at: u.at, revision: null })),
  ]
    .filter((e) => e.at <= until)
    // Same instant: the revision lands before the use that read it.
    .sort((a, b) => a.at - b.at || (a.revision ? -1 : 1));
  let state = EMPTY_ATOM_TRUST;
  for (const e of events)
    state = e.revision
      ? applyRevision(state, e.revision, standard)
      : applyUse(state, standard);
  return state;
}

/**
 * Earned confidence, 0..ceiling: length-weighted mean line trust, reduced by the churn
 * penalty, capped until the first independently reviewed revision.
 */
export function atomConfidence(
  state: AtomTrust,
  standard: RevisionStandard = REVISION_STANDARD_V1,
): number {
  if (state.lines.length === 0) return 0;
  let weight = 0;
  let sum = 0;
  state.lines.forEach((line, i) => {
    weight += line.length;
    sum += line.length * (state.trust[i] ?? standard.floor);
  });
  const mean = weight === 0 ? standard.floor : sum / weight;
  const value = mean * (1 - state.churnPenalty);
  const capped = state.reviewedOnce ? value : Math.min(value, standard.unreviewedCap);
  return Math.min(capped, standard.ceiling);
}

export interface RefinementShare {
  readonly refinement: number;
  readonly restructure: number;
  readonly churn: number;
  /** refinement / (refinement + restructure + churn); null with no such revisions. */
  readonly share: number | null;
}

/** Share of content revisions in [start, end) that are refinement. Creates and removes are excluded. */
export function refinementShare(
  atoms: Iterable<AtomTrust>,
  start: number,
  end: number,
): RefinementShare {
  let refinement = 0;
  let restructure = 0;
  let churn = 0;
  for (const atom of atoms)
    for (const r of atom.revisions) {
      if (r.at < start || r.at >= end) continue;
      if (r.class === "refinement") refinement++;
      else if (r.class === "restructure") restructure++;
      else if (r.class === "churn") churn++;
    }
  const total = refinement + restructure + churn;
  return {
    refinement,
    restructure,
    churn,
    share: total === 0 ? null : refinement / total,
  };
}

export interface TrustSurvival {
  readonly atoms: number;
  readonly lines: number;
  readonly survived: number;
  /** AUC of line trust at `start` for surviving to `end`; null when one class is empty. */
  readonly auc: number | null;
}

/** Rank AUC with midranks for ties. */
export function rankAuc(
  scores: readonly number[],
  labels: readonly boolean[],
): number | null {
  const order = scores
    .map((score, i) => ({ score, positive: labels[i] === true }))
    .sort((a, b) => a.score - b.score);
  let rankSum = 0;
  let positives = 0;
  let negatives = 0;
  let k = 0;
  while (k < order.length) {
    let e = k;
    while (e < order.length && order[e]?.score === order[k]?.score) e++;
    const midrank = (k + 1 + e) / 2;
    for (let q = k; q < e; q++) {
      if (order[q]?.positive) {
        rankSum += midrank;
        positives++;
      } else negatives++;
    }
    k = e;
  }
  if (positives === 0 || negatives === 0) return null;
  return (rankSum - (positives * (positives + 1)) / 2) / (positives * negatives);
}

/**
 * Honesty: among atoms with a content revision in (start, end], does a line's trust at
 * `start` predict that the line is still present at `end`? Unrevised atoms are excluded
 * (SURVIVAL_NEEDS_EXPOSURE).
 */
export function trustSurvival(
  histories: Iterable<AtomHistory>,
  start: number,
  end: number,
  standard: RevisionStandard = REVISION_STANDARD_V1,
): TrustSurvival {
  const scores: number[] = [];
  const labels: boolean[] = [];
  let atoms = 0;
  for (const history of histories) {
    const at = replayAtom(history, start, standard);
    if (at.lines.length === 0) continue;
    const later = replayAtom(history, end, standard);
    const exposed = later.revisions.some(
      (r) => r.at > start && r.at <= end && r.class !== "create",
    );
    if (!exposed) continue;
    atoms++;
    const present = new Set(later.lines);
    at.lines.forEach((line, i) => {
      scores.push(at.trust[i] ?? standard.floor);
      labels.push(present.has(line));
    });
  }
  return {
    atoms,
    lines: scores.length,
    survived: labels.filter(Boolean).length,
    auc: rankAuc(scores, labels),
  };
}
