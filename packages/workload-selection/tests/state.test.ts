// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { describe, expect, it } from "vitest";
import {
  applyAnswer,
  INITIAL_SELECTION_STATE,
  isSelected,
  parseAnswer,
  type SelectionAnswer,
  type SelectionState,
} from "../src/index.ts";

const SELF = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const body = (over: Record<string, unknown> = {}) => ({
  nodeId: "b927a9dd-6132-4fc9-a51e-e3cee2568e3c",
  env: "candidate-a",
  workload: "canary",
  attemptId: SELF,
  seq: 5,
  selectedAttemptId: SELF,
  selected: true,
  ...over,
});

const ans = (seq: number, selectedAttemptId: string | null): SelectionAnswer => ({
  seq,
  selectedAttemptId,
  operatorSelected: undefined,
});

describe("applyAnswer", () => {
  it("applies seq 0 / null once from INITIAL, then refuses the same answer", () => {
    const first = applyAnswer(INITIAL_SELECTION_STATE, ans(0, null));
    expect(first.applied).toBe(true);
    expect(first.next).toEqual({ seq: 0, selectedAttemptId: null, known: true });
    const second = applyAnswer(first.next, ans(0, null));
    expect(second.applied).toBe(false);
    expect(second.next).toBe(first.next);
  });

  it("applies seq 0 naming self from INITIAL", () => {
    const r = applyAnswer(INITIAL_SELECTION_STATE, ans(0, SELF));
    expect(r.applied).toBe(true);
    expect(isSelected(r.next, SELF)).toBe(true);
  });

  it("refuses equal and lower seq, applies a higher one", () => {
    const held: SelectionState = { seq: 100, selectedAttemptId: SELF, known: true };
    expect(applyAnswer(held, ans(100, OTHER)).applied).toBe(false);
    expect(applyAnswer(held, ans(99, OTHER)).applied).toBe(false);
    const up = applyAnswer(held, ans(101, OTHER));
    expect(up.applied).toBe(true);
    expect(up.next.selectedAttemptId).toBe(OTHER);
  });

  it("a deselect at a higher seq applies after a select", () => {
    const sel = applyAnswer(INITIAL_SELECTION_STATE, ans(1_800_000_000_001, SELF)).next;
    expect(isSelected(sel, SELF)).toBe(true);
    const desel = applyAnswer(sel, ans(1_800_000_000_002, OTHER));
    expect(desel.applied).toBe(true);
    expect(isSelected(desel.next, SELF)).toBe(false);
  });

  it("a lower seq naming self never reselects", () => {
    const held: SelectionState = { seq: 10, selectedAttemptId: OTHER, known: true };
    const r = applyAnswer(held, ans(9, SELF));
    expect(r.applied).toBe(false);
    expect(isSelected(r.next, SELF)).toBe(false);
  });
});

describe("isSelected", () => {
  it("is false until known, even if the id matches", () => {
    expect(isSelected({ seq: -1, selectedAttemptId: SELF, known: false }, SELF)).toBe(false);
  });
});

describe("parseAnswer", () => {
  it("accepts a valid answer and derives nothing from the operator flag", () => {
    const r = parseAnswer(body({ selectedAttemptId: OTHER, selected: true }), SELF);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.answer.selectedAttemptId).toBe(OTHER);
      expect(r.answer.operatorSelected).toBe(true);
      expect(isSelected(applyAnswer(INITIAL_SELECTION_STATE, r.answer).next, SELF)).toBe(false);
    }
  });

  it("accepts a null selection and a missing selected flag", () => {
    const { selected: _drop, ...rest } = body({ selectedAttemptId: null });
    const r = parseAnswer(rest, SELF);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.answer.operatorSelected).toBeUndefined();
  });

  it("refuses an answer for a foreign attempt id", () => {
    expect(parseAnswer(body({ attemptId: OTHER }), SELF).ok).toBe(false);
  });

  it.each([
    ["negative", -1],
    ["fractional", 1.5],
    ["string", "7"],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
    ["null", null],
    ["missing", undefined],
  ])("refuses a %s seq", (_name, seq) => {
    expect(parseAnswer(body({ seq }), SELF).ok).toBe(false);
  });

  it.each([
    ["number", 3],
    ["object", {}],
    ["boolean", false],
    ["missing", undefined],
  ])("refuses a %s selectedAttemptId", (_name, v) => {
    expect(parseAnswer(body({ selectedAttemptId: v }), SELF).ok).toBe(false);
  });

  it.each([null, undefined, "x", 5, []])("refuses a non-object body %j", (b) => {
    expect(parseAnswer(b, SELF).ok).toBe(false);
  });
});
