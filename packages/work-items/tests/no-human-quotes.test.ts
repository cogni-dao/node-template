// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
  findHumanQuoteAttributionLines,
  findHumanQuoteViolationsOnCreate,
  findHumanQuoteViolationsOnPatch,
} from "../src/no-human-quotes.js";

const DEFAULT_TP = [
  "CEO: ship the new guard immediately",
  "CEO (2026-12-24): ship it",
  "human 2026-12-24: prioritize convergence",
  "user (2026-12-24): tighten gate rules",
  "- [ ] user (2026-12-24): keep checklist covered",
  "> **User scope** = narrow copy",
  "__CEO:__ ship now",
  "CEO: `cmd`",
  "Goal (CEO: 2026-12-24): ship it",
  'Goal = "Please drop the entire legacy flow today"',
  'Goal = "Check https://example.com/a right now please"',
  "Respect his latest words when scoping.",
  "with your words written into its Goal.",
  "Set threshold per CEO",
];

const NAMED_TP = [
  "**Derek:** ship now",
  "Derek (2026-12-24): ship https://example.com",
  "Goal (Derek: 2026-12-24): cut copy trading",
  "Per Derek, keep it lean",
  "**1. Derek:** bold-wrapped list marker",
];

const TN = [
  'Goal = Return "400" and "404" on invalid input.',
  'Goal = "human_quote_forbidden"',
  'Goal = "Click Save button"',
  'Goal = "See https://example.com/very/long/path"',
  "User: click submit to verify login",
  "Human: open the dashboard tab",
  "Connect via https://user:pass@example.com/api",
  "__init__ = 1",
  "```md\r\nCEO: quoted inside CRLF fence\r\n```",
  "Use ``CEO: nested `code` span`` as an example.",
  "Use `CEO: inline example` only in docs.",
  "Goal = Reduce median latency below 250 ms.",
];

describe("work-items no-human-quotes", () => {
  it.each(DEFAULT_TP)("matches default TP: %s", (line) => {
    expect(findHumanQuoteAttributionLines(line).length).toBeGreaterThan(0);
  });

  it.each(NAMED_TP)("matches named TP with explicit names: %s", (line) => {
    expect(findHumanQuoteAttributionLines(line)).toEqual([]);
    expect(
      findHumanQuoteAttributionLines(line, { names: ["Derek", "   ", ""] }).length,
    ).toBeGreaterThan(0);
  });

  it.each(TN)("ignores TN: %s", (line) => {
    expect(
      findHumanQuoteAttributionLines(line, { names: ["Derek", "a+b", "  "] }),
    ).toEqual([]);
  });

  it("checks create across title, summary, and outcome", () => {
    expect(
      findHumanQuoteViolationsOnCreate({
        title: "CEO: bad title",
        summary: "Clean summary",
        outcome: "Goal = Ship invariant.",
      }),
    ).toEqual(["title"]);

    expect(
      findHumanQuoteViolationsOnCreate({
        title: "Clean title",
        summary: "user (2026-12-24): raw chat",
        outcome: "with your words written in outcome",
      }),
    ).toEqual(["summary", "outcome"]);
  });

  it("allows legacy checklist edits and quote removals on PATCH, rejects additions and duplicates", () => {
    const legacy = {
      title: "Legacy item",
      summary: "CEO: old note\n- [ ] first task",
      outcome: "Goal = Keep existing line.",
    };

    // Checklist toggle keeping the exact existing quote line passes.
    expect(
      findHumanQuoteViolationsOnPatch(legacy, {
        summary: "CEO: old note\n- [x] first task",
      }),
    ).toEqual([]);

    // Removing the legacy quote line passes.
    expect(
      findHumanQuoteViolationsOnPatch(legacy, {
        summary: "- [x] first task",
      }),
    ).toEqual([]);

    // Duplicating the existing quote line fails (multiset count increased 1 -> 2).
    expect(
      findHumanQuoteViolationsOnPatch(legacy, {
        summary: "CEO: old note\nCEO: old note\n- [x] first task",
      }),
    ).toEqual(["summary"]);

    // Adding a new quote line fails.
    expect(
      findHumanQuoteViolationsOnPatch(legacy, {
        outcome: "Goal = Keep existing line.\nSet threshold per CEO",
      }),
    ).toEqual(["outcome"]);
  });
});
