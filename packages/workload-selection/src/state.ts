// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/workload-selection/state`
 * Purpose: Pure fence and shape rules for the operator's workload selection answer.
 * Scope: No IO, no timers. The client in client.ts owns reads.
 * Invariants:
 *   - FENCE: an answer applies only when its seq is strictly higher than the held seq.
 *   - INITIAL_UNKNOWN: the held seq starts at -1 with known=false, so the first valid answer (even seq 0) applies once.
 *   - SELECTED_IS_DERIVED: selected is computed from selectedAttemptId and the own attempt id; the operator's `selected` field is never trusted.
 *   - SHAPE_BEFORE_APPLY: an answer for another attempt, or with a malformed seq or selection, is refused.
 * Side-effects: none
 * @public
 */

export interface SelectionState {
  /** -1 until the first valid answer. The operator seq is ms-clock sized (about 1.8e12), safe in a JS number. */
  readonly seq: number;
  readonly selectedAttemptId: string | null;
  /** False until one answer has applied. */
  readonly known: boolean;
}

export const INITIAL_SELECTION_STATE: SelectionState = Object.freeze({
  seq: -1,
  selectedAttemptId: null,
  known: false,
});

/** A shape-checked answer. `operatorSelected` is the operator's own boolean, kept only to log a mismatch. */
export interface SelectionAnswer {
  readonly seq: number;
  readonly selectedAttemptId: string | null;
  readonly operatorSelected: boolean | undefined;
}

export type ParseResult =
  | { readonly ok: true; readonly answer: SelectionAnswer }
  | { readonly ok: false };

export function parseAnswer(body: unknown, attemptId: string): ParseResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false };
  }
  const o = body as Record<string, unknown>;
  if (o.attemptId !== attemptId) return { ok: false };
  const seq = o.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
    return { ok: false };
  }
  const selected = o.selectedAttemptId;
  if (selected !== null && typeof selected !== "string") return { ok: false };
  return {
    ok: true,
    answer: {
      seq,
      selectedAttemptId: selected,
      operatorSelected: typeof o.selected === "boolean" ? o.selected : undefined,
    },
  };
}

export interface ApplyResult {
  readonly applied: boolean;
  readonly next: SelectionState;
}

/** Apply only a strictly higher seq. A refused answer returns the held state object unchanged. */
export function applyAnswer(
  held: SelectionState,
  answer: SelectionAnswer,
): ApplyResult {
  if (answer.seq <= held.seq) return { applied: false, next: held };
  return {
    applied: true,
    next: {
      seq: answer.seq,
      selectedAttemptId: answer.selectedAttemptId,
      known: true,
    },
  };
}

export function isSelected(state: SelectionState, attemptId: string): boolean {
  return state.known && state.selectedAttemptId === attemptId;
}
