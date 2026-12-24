// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/domain/refinement-standard`
 * Purpose: Classify each knowledge revision as refinement, restructure or churn, and replay
 *   unit-level content trust (a unit is one sentence or one table cell) that only reviewed
 *   refinement and validated use can raise.
 * Scope: Pure policy. No I/O. The Doltgres history reader feeds it; KPIs and (later) served
 *   confidence read its output.
 * Invariants:
 *   - TRUST_LIVES_IN_TEXT: trust belongs to units (sentences, table cells), not atoms. New text
 *     starts at the floor; a unit gains trust only when it survives a reviewed refinement or a
 *     validated use.
 *   - NO_TIME_NO_LINKS: elapsed time, dormancy and inbound edges never raise trust.
 *   - CHURN_EARNS_NOTHING: an unreviewed write, re-added deleted text (oscillation; headings,
 *     separators and short fragments excluded), or growth with no new citation (bloat) is churn.
 *     Reworking fresh text is not churn by itself: text that does not survive simply never earns
 *     trust. Kept units gain nothing and the atom's churn penalty rises until later refinements
 *     work it off.
 *   - RESTRUCTURE_RESETS_REPLACED: a reviewed revision that keeps under the vetted-keep share
 *     is restructure: replaced text restarts at the floor, kept text still gains.
 *   - SURVIVAL_NEEDS_EXPOSURE: the honesty measure scores only atoms revised in the window;
 *     text that nobody revisited proves nothing.
 *   - TRUST_BEATS_CONTROLS: the honesty measure is lift over the best naive control (unit age,
 *     ungated survived-revision count), with an atom-bootstrap interval; raw AUC alone proves
 *     nothing.
 *   - STANDARD_IS_VERSIONED_DATA: thresholds live in the standard object; a changed value is a
 *     new `id`.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-confidence-policy
 * @public
 */

export interface RevisionStandard {
  /** Immutable standard id. A changed threshold is a new id. */
  readonly id: string;
  /** Trust of a new or replaced unit. */
  readonly floor: number;
  /** A reviewed revision keeping at least this share of vetted units is refinement. */
  readonly vettedKeepMin: number;
  /** Character growth allowed without a new outbound citation: share plus fixed slack. */
  readonly growthTolerance: number;
  /** About one 20-word sentence (syntropy rule 7), so small atoms can gain a unit. */
  readonly growthSlackChars: number;
  /** Trust gain fraction toward 1 for each kept unit, by event. */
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
  /** Share of vetted units the revision kept (1 when nothing was vetted yet). */
  readonly keptVettedShare: number;
}

export interface AtomTrust {
  readonly units: readonly string[];
  readonly trust: readonly number[];
  /** Control signals for the honesty measure, parallel to `units`; never served. */
  readonly born: readonly number[];
  readonly revisionsSurvived: readonly number[];
  readonly churnPenalty: number;
  readonly reviewedOnce: boolean;
  readonly revisions: readonly ClassifiedRevision[];
  /** Internal: every substantive unit a revision deleted, for oscillation. */
  readonly deleted: ReadonlySet<string>;
}

export const EMPTY_ATOM_TRUST: AtomTrust = {
  units: [],
  trust: [],
  born: [],
  revisionsSurvived: [],
  churnPenalty: 0,
  reviewedOnce: false,
  revisions: [],
  deleted: new Set(),
};

const TABLE_ROW = /^\|.*\|$/;
const CELL_SPLIT = /(?<!\\)\|/;
const SEPARATOR_CELL = /^:?-+:?$/;
const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=[A-Z0-9`*_"'(\[])/;

/**
 * Trust units: each table cell (separator cells dropped) and each prose sentence, trimmed.
 * Whitespace-only edits change nothing, and one edited sentence does not reset its paragraph.
 */
export function contentUnits(text: string | null): string[] {
  if (!text) return [];
  const units: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const parts = TABLE_ROW.test(line)
      ? line.slice(1, -1).split(CELL_SPLIT)
      : line.split(SENTENCE_SPLIT);
    for (const part of parts) {
      const unit = part.trim();
      if (unit && !SEPARATOR_CELL.test(unit)) units.push(unit);
    }
  }
  return units;
}

const STRUCTURAL_MIN_CHARS = 12;
const MARKUP_ONLY = /^[\s#>*+\-_=`|:.()[\]\d]*$/;
const HEADING = /^#{1,6}\s/;

/** Headings, markup and short fragments recur by design; they never signal oscillation. */
export function isStructuralUnit(unit: string): boolean {
  return (
    unit.length < STRUCTURAL_MIN_CHARS ||
    MARKUP_ONLY.test(unit) ||
    HEADING.test(unit)
  );
}

/** LCS cell budget; larger pairs fall back to in-order exact matching. */
const LCS_MAX_CELLS = 4_000_000;

/**
 * For each unit of `after`, the index of the `before` unit it keeps, or -1 when new.
 * Longest common subsequence of units, so moved text counts as replaced.
 */
export function matchUnits(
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

const chars = (units: readonly string[]) =>
  units.reduce((sum, unit) => sum + unit.length, 0);

const sameUnits = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((unit, i) => unit === b[i]);

/**
 * Apply one revision: classify it against the current state, then move unit trust.
 * A revision that leaves the units unchanged (metadata-only, or a merge repeat) is a no-op.
 */
export function applyRevision(
  state: AtomTrust,
  revision: KnowledgeRevision,
  standard: RevisionStandard = REVISION_STANDARD_V1,
): AtomTrust {
  const after = contentUnits(revision.content);
  const last = state.revisions.at(-1);
  const existed = last !== undefined && last.class !== "remove";
  if (revision.content === null) {
    if (!existed) return state;
    return {
      ...state,
      units: [],
      trust: [],
      born: [],
      revisionsSurvived: [],
      deleted: new Set([
        ...state.deleted,
        ...state.units.filter((u) => !isStructuralUnit(u)),
      ]),
      revisions: [
        ...state.revisions,
        { at: revision.at, class: "remove", reasons: [], keptVettedShare: 0 },
      ],
    };
  }
  if (!existed) {
    return {
      ...state,
      units: after,
      trust: after.map(() => standard.floor),
      born: after.map(() => revision.at),
      revisionsSurvived: after.map(() => 0),
      reviewedOnce: state.reviewedOnce || revision.reviewed,
      revisions: [
        ...state.revisions,
        { at: revision.at, class: "create", reasons: [], keptVettedShare: 1 },
      ],
    };
  }
  if (sameUnits(state.units, after)) return state;

  const kept = matchUnits(state.units, after);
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
  const removed = state.units.filter(
    (u, i) => !keptBefore.has(i) && !isStructuralUnit(u),
  );
  const added = after.filter((_, j) => (kept[j] ?? -1) < 0);

  const reasons: ChurnReason[] = [];
  if (!revision.reviewed) reasons.push("unreviewed");
  const before = new Set(state.units);
  if (added.some((unit) => state.deleted.has(unit) && !before.has(unit)))
    reasons.push("oscillation");
  if (
    chars(after) >
      chars(state.units) * (1 + standard.growthTolerance) +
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
  const from = (j: number) => kept[j] ?? -1;
  const born = after.map((_, j) =>
    from(j) < 0 ? revision.at : (state.born[from(j)] ?? revision.at),
  );
  const revisionsSurvived = after.map((_, j) =>
    from(j) < 0 ? 0 : (state.revisionsSurvived[from(j)] ?? 0) + 1,
  );
  const churnPenalty =
    cls === "churn"
      ? Math.min(1, state.churnPenalty + standard.churnPenalty)
      : cls === "refinement"
        ? Math.max(0, state.churnPenalty - standard.churnRecovery)
        : state.churnPenalty;
  return {
    units: after,
    trust,
    born,
    revisionsSurvived,
    churnPenalty,
    reviewedOnce: state.reviewedOnce || revision.reviewed,
    deleted: new Set([...state.deleted, ...removed]),
    revisions: [
      ...state.revisions,
      { at: revision.at, class: cls, reasons, keptVettedShare },
    ],
  };
}

/** A validated use exposes every current unit; each gains `gain.use` toward 1. */
export function applyUse(
  state: AtomTrust,
  standard: RevisionStandard = REVISION_STANDARD_V1,
): AtomTrust {
  if (state.units.length === 0) return state;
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
    .sort(
      (a, b) =>
        a.at - b.at || (a.revision ? 0 : 1) - (b.revision ? 0 : 1),
    );
  let state = EMPTY_ATOM_TRUST;
  for (const e of events)
    state = e.revision
      ? applyRevision(state, e.revision, standard)
      : applyUse(state, standard);
  return state;
}

/**
 * Earned confidence, 0..ceiling: length-weighted mean unit trust, reduced by the churn
 * penalty, capped until the first independently reviewed revision.
 */
export function atomConfidence(
  state: AtomTrust,
  standard: RevisionStandard = REVISION_STANDARD_V1,
): number {
  if (state.units.length === 0) return 0;
  let weight = 0;
  let sum = 0;
  state.units.forEach((unit, i) => {
    weight += unit.length;
    sum += unit.length * (state.trust[i] ?? standard.floor);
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

export interface TrustSurvival {
  readonly atoms: number;
  readonly units: number;
  readonly survived: number;
  /** AUC of unit trust at `start` for surviving to `end`; null when one class is empty. */
  readonly auc: number | null;
  /** Same AUC for the naive controls trust must beat. */
  readonly controls: {
    /** Older units survive more. */
    readonly age: number | null;
    /** Units that survived more revisions of any class (no review gate) survive more. */
    readonly revisionsSurvived: number | null;
  };
  /** auc minus the best control; the honesty KPI. */
  readonly lift: number | null;
  /** 5th..95th percentile of lift over atom-bootstrap resamples; null with under 2 atoms. */
  readonly liftInterval: readonly [number, number] | null;
}

export interface TrustSurvivalOptions {
  readonly standard?: RevisionStandard;
  readonly resamples?: number;
  /** Fixed seed: the same history always yields the same interval. */
  readonly seed?: number;
}

interface ScoredUnit {
  readonly trust: number;
  readonly age: number;
  readonly revisionsSurvived: number;
  readonly survived: boolean;
}

function survivalAucs(atoms: readonly (readonly ScoredUnit[])[]) {
  const units = atoms.flat();
  const labels = units.map((u) => u.survived);
  const auc = rankAuc(
    units.map((u) => u.trust),
    labels,
  );
  const age = rankAuc(
    units.map((u) => u.age),
    labels,
  );
  const revisionsSurvived = rankAuc(
    units.map((u) => u.revisionsSurvived),
    labels,
  );
  const controls = [age, revisionsSurvived].filter(
    (v): v is number => v !== null,
  );
  const lift =
    auc === null || controls.length === 0 ? null : auc - Math.max(...controls);
  return { auc, age, revisionsSurvived, lift };
}

/** Mulberry32: tiny deterministic PRNG for the bootstrap. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const percentile = (sorted: readonly number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;

/**
 * Honesty: among atoms with a content revision in (start, end], does a unit's trust at
 * `start` predict that the unit is still present at `end`, better than unit age or an ungated
 * survived-revision count? Unrevised atoms are excluded (SURVIVAL_NEEDS_EXPOSURE). The
 * interval resamples atoms, not units, because units of one atom are not independent.
 */
export function trustSurvival(
  histories: Iterable<AtomHistory>,
  start: number,
  end: number,
  options: TrustSurvivalOptions = {},
): TrustSurvival {
  const standard = options.standard ?? REVISION_STANDARD_V1;
  const atoms: ScoredUnit[][] = [];
  for (const history of histories) {
    const at = replayAtom(history, start, standard);
    if (at.units.length === 0) continue;
    const later = replayAtom(history, end, standard);
    const exposed = later.revisions.some(
      (r) => r.at > start && r.at <= end && r.class !== "create",
    );
    if (!exposed) continue;
    const present = new Set(later.units);
    atoms.push(
      at.units.map((unit, i) => ({
        trust: at.trust[i] ?? standard.floor,
        age: start - (at.born[i] ?? start),
        revisionsSurvived: at.revisionsSurvived[i] ?? 0,
        survived: present.has(unit),
      })),
    );
  }
  const whole = survivalAucs(atoms);
  let liftInterval: readonly [number, number] | null = null;
  if (atoms.length >= 2 && whole.lift !== null) {
    const random = prng(options.seed ?? 1);
    const lifts: number[] = [];
    for (let b = 0; b < (options.resamples ?? 200); b++) {
      const sample = atoms.map(
        () => atoms[Math.floor(random() * atoms.length)] ?? [],
      );
      const { lift } = survivalAucs(sample);
      if (lift !== null) lifts.push(lift);
    }
    lifts.sort((a, b) => a - b);
    if (lifts.length > 0)
      liftInterval = [percentile(lifts, 0.05), percentile(lifts, 0.95)];
  }
  const units = atoms.flat();
  return {
    atoms: atoms.length,
    units: units.length,
    survived: units.filter((u) => u.survived).length,
    auc: whole.auc,
    controls: { age: whole.age, revisionsSurvived: whole.revisionsSurvived },
    lift: whole.lift,
    liftInterval,
  };
}
