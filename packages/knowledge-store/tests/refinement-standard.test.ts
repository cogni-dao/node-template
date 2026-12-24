// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/tests/refinement-standard`
 * Purpose: Guards revision-class@1: trust units, each revision class, unit trust, earned
 *   confidence and the two KPI reductions (with controls).
 * Scope: Pure policy; no database.
 * Invariants: TRUST_LIVES_IN_TEXT, NO_TIME_NO_LINKS, CHURN_EARNS_NOTHING,
 *   RESTRUCTURE_RESETS_REPLACED, SURVIVAL_NEEDS_EXPOSURE, TRUST_BEATS_CONTROLS.
 * Side-effects: none
 * Links: packages/knowledge-store/src/domain/refinement-standard.ts
 * @internal
 */

import { describe, expect, it } from "vitest";

import {
  type AtomHistory,
  atomConfidence,
  contentUnits,
  type KnowledgeRevision,
  matchUnits,
  rankAuc,
  REVISION_STANDARD_V1 as STD,
  refinementShare,
  replayAtom,
  trustSurvival,
} from "../src/domain/refinement-standard.js";

const DAY = 86_400_000;
const body = (...lines: string[]) => lines.join("\n");
const rev = (
  day: number,
  content: string | null,
  opts: Partial<KnowledgeRevision> = {},
): KnowledgeRevision => ({
  at: day * DAY,
  content,
  reviewed: true,
  addsCitation: false,
  ...opts,
});
const replay = (revisions: KnowledgeRevision[], uses: number[] = []) =>
  replayAtom({ revisions, uses: uses.map((d) => ({ at: d * DAY })) });
const classes = (revisions: KnowledgeRevision[]) =>
  replay(revisions).revisions.map((r) => r.class);

const BASE = body("alpha rule", "beta guard", "gamma recovery", "delta evidence");

describe("revision-class@1", () => {
  it("starts new text at the floor; an unreviewed atom stays capped", () => {
    const state = replay([rev(0, BASE, { reviewed: false })]);
    expect(state.trust).toEqual([0.1, 0.1, 0.1, 0.1]);
    expect(atomConfidence(state)).toBeCloseTo(0.1);
  });

  it("time alone never raises trust", () => {
    const early = replay([rev(0, BASE)]);
    const late = replayAtom({ revisions: [rev(0, BASE)], uses: [] }, 400 * DAY);
    expect(late.trust).toEqual(early.trust);
  });

  it("a reviewed small edit is refinement and raises kept lines", () => {
    const edited = body("alpha rule", "beta guard, tightened", "gamma recovery", "delta evidence");
    const state = replay([rev(0, BASE), rev(20, edited)]);
    expect(state.revisions.at(-1)?.class).toBe("refinement");
    expect(state.trust[0]).toBeCloseTo(0.1 + 0.9 * STD.gain.refinement);
    expect(state.trust[1]).toBe(STD.floor);
  });

  it("an unreviewed edit is churn: kept lines gain nothing, penalty rises", () => {
    const edited = body("alpha rule", "beta guard!", "gamma recovery", "delta evidence");
    const state = replay([rev(0, BASE), rev(20, edited, { reviewed: false })]);
    expect(state.revisions.at(-1)).toMatchObject({ class: "churn", reasons: ["unreviewed"] });
    expect(state.trust[0]).toBe(STD.floor);
    expect(state.churnPenalty).toBeCloseTo(STD.churnPenalty);
  });

  it("re-adding deleted text is oscillation churn", () => {
    const without = body("alpha rule", "beta guard", "gamma recovery");
    const state = replay([rev(0, BASE), rev(20, without), rev(40, BASE)]);
    expect(state.revisions.at(-1)?.class).toBe("churn");
    expect(state.revisions.at(-1)?.reasons).toContain("oscillation");
  });

  it("growth with no new citation is bloat; with a citation it refines", () => {
    const grown = body(BASE, "epsilon ".repeat(40));
    expect(classes([rev(0, BASE), rev(20, grown)]).at(-1)).toBe("churn");
    expect(classes([rev(0, BASE), rev(20, grown, { addsCitation: true })]).at(-1)).toBe(
      "refinement",
    );
  });

  it("a reviewed rewrite of vetted text is restructure and resets the replaced lines", () => {
    const vetted = body("alpha rule", "beta guard", "gamma recovery", "delta evidence!");
    const rewrite = body("alpha rule", "new one", "new two", "new three");
    const state = replay([rev(0, BASE), rev(20, vetted), rev(40, rewrite)]);
    expect(state.revisions.at(-1)?.class).toBe("restructure");
    expect(state.trust[0]).toBeGreaterThan(state.trust[1] ?? 1);
    expect(state.trust.slice(1)).toEqual([0.1, 0.1, 0.1]);
  });

  it("a validated use raises every current line; refinement + uses earn confidence", () => {
    const edited = body("alpha rule", "beta guard", "gamma recovery", "delta evidence.");
    const used = replay([rev(0, BASE), rev(20, edited)], [30, 40, 50]);
    const unused = replay([rev(0, BASE), rev(20, edited)]);
    expect(atomConfidence(used)).toBeGreaterThan(atomConfidence(unused));
    expect(atomConfidence(used)).toBeLessThan(STD.ceiling);
  });

  it("a merge repeat with identical lines changes nothing", () => {
    const state = replay([rev(0, BASE), rev(1, BASE, { reviewed: false })]);
    expect(state.revisions).toHaveLength(1);
  });

  it("units are sentences and table cells; separators drop", () => {
    expect(
      contentUnits("## Rules\nKeep one topic. Link every owner.\n| a | b |\n|---|:-:|\n| yes | x \\| y |"),
    ).toEqual(["## Rules", "Keep one topic.", "Link every owner.", "a", "b", "yes", "x \\| y"]);
  });

  it("editing one sentence leaves its paragraph neighbours trusted", () => {
    const para = "Alpha rule holds. Beta guard holds. Gamma recovery holds. Omega owner holds.";
    const vetted = `${para}\nDelta evidence holds.`;
    const edited = `Alpha rule holds. Beta guard tightened. Gamma recovery holds. Omega owner holds.\nDelta evidence holds.`;
    const state = replay([rev(0, para), rev(10, vetted), rev(20, edited)]);
    expect(state.revisions.at(-1)?.class).toBe("refinement");
    expect(state.trust[0]).toBeGreaterThan(STD.floor);
    expect(state.trust[1]).toBe(STD.floor);
  });

  it("re-adding a heading or separator is not oscillation", () => {
    const withHeading = body("## Rules", "alpha rule", "beta guard", "gamma recovery");
    const without = body("alpha rule", "beta guard", "gamma recovery");
    const state = replay([rev(0, withHeading), rev(10, without), rev(20, withHeading)]);
    expect(state.revisions.at(-1)?.class).toBe("refinement");
  });

  it("matchUnits keeps the longest common subsequence", () => {
    expect([...matchUnits(["a", "b", "c"], ["a", "x", "c"])]).toEqual([0, -1, 2]);
  });

  it("rankAuc handles ties and degenerate labels", () => {
    expect(rankAuc([0.1, 0.9], [false, true])).toBe(1);
    expect(rankAuc([0.5, 0.5], [false, true])).toBe(0.5);
    expect(rankAuc([0.1, 0.2], [true, true])).toBeNull();
  });

  it("refinement share counts classes inside the window", () => {
    const edited = body("alpha rule", "beta guard", "gamma recovery", "delta evidence.");
    const state = replay([rev(0, BASE), rev(20, edited), rev(30, BASE, { reviewed: false })]);
    expect(refinementShare([state], 10 * DAY, 40 * DAY)).toEqual({
      refinement: 1,
      restructure: 0,
      churn: 1,
      share: 0.5,
    });
  });

  it("trust survival scores only atoms revised in the window", () => {
    const vetted = body("alpha rule", "beta guard", "gamma recovery", "delta evidence!");
    const revised: AtomHistory = {
      revisions: [
        rev(0, BASE),
        rev(10, vetted),
        rev(12, body("alpha rule", "beta guard", "gamma recovery", "delta evidence!", "fresh")),
        rev(30, body("alpha rule", "beta guard", "gamma recovery", "delta evidence!"), {
          addsCitation: true,
        }),
      ],
      uses: [],
    };
    const dormant: AtomHistory = { revisions: [rev(0, BASE)], uses: [] };
    const result = trustSurvival([revised, dormant], 20 * DAY, 50 * DAY);
    expect(result.atoms).toBe(1);
    expect(result.units).toBe(5);
    expect(result.survived).toBe(4);
    expect(result.auc).toBe(1);
    expect(result.liftInterval).toBeNull();
  });

  it("trust survival reports lift over age and ungated-count controls", () => {
    // Unreviewed churn ages a unit and counts as a survived revision, but earns no trust.
    const churned: AtomHistory = {
      revisions: [
        rev(0, body("old churned claim", "steady base line")),
        rev(5, body("old churned claim", "steady base line", "noise one here"), { reviewed: false }),
        rev(6, body("old churned claim", "steady base line", "noise two here"), { reviewed: false }),
        rev(30, body("steady base line", "replacement claim")),
      ],
      uses: [],
    };
    const refined: AtomHistory = {
      revisions: [
        rev(0, body("first draft claim", "kept core rule")),
        rev(15, body("refined claim here", "kept core rule")),
        rev(30, body("kept core rule", "another new claim")),
      ],
      uses: [],
    };
    const result = trustSurvival([churned, refined], 20 * DAY, 40 * DAY, { resamples: 50 });
    expect(result.atoms).toBe(2);
    expect(result.auc).not.toBeNull();
    expect(result.controls.age).not.toBeNull();
    expect(result.controls.revisionsSurvived).not.toBeNull();
    const best = Math.max(result.controls.age ?? 0, result.controls.revisionsSurvived ?? 0);
    expect(result.lift).toBeCloseTo((result.auc ?? 0) - best);
    expect(result.liftInterval).not.toBeNull();
    const [low, high] = result.liftInterval ?? [1, 0];
    expect(low).toBeLessThanOrEqual(high);
    expect(trustSurvival([churned, refined], 20 * DAY, 40 * DAY, { resamples: 50 })).toEqual(result);
  });
});
