// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import {
  createNoHumanQuotesGate,
  findHumanQuoteAttributionLines,
  HUMAN_QUOTE_FORBIDDEN_CODE,
  noHumanQuotesGate,
  V0_CONTRIBUTION_EDIT_GATES,
  V0_DETERMINISTIC_GATES,
} from "../../src/domain/gates/index.js";
import { KnowledgeGateError } from "../../src/domain/gates/types.js";
import { createEdoCapability } from "../../src/edo-capability.js";
import { createContributionService } from "../../src/service/contribution-service.js";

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

describe("noHumanQuotesGate", () => {
  it("exposes V0_CONTRIBUTION_EDIT_GATES without provenanceGate", () => {
    expect(V0_CONTRIBUTION_EDIT_GATES.map((g) => g.name)).toEqual([
      "shape",
      "no_human_quotes",
    ]);
    expect(V0_DETERMINISTIC_GATES.map((g) => g.name)).toEqual([
      "shape",
      "provenance",
      "no_human_quotes",
    ]);
  });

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

  it("escapes regex metacharacters in names", () => {
    expect(
      findHumanQuoteAttributionLines("A+B: ship now", { names: ["A+B"] }).length,
    ).toBe(1);
    expect(
      findHumanQuoteAttributionLines("AAAB: ship now", { names: ["A+B"] }),
    ).toEqual([]);
  });

  it("rejects title, useWhen, and content with human_quote_forbidden and skips html", async () => {
    const bad = await noHumanQuotesGate.check(
      {
        id: "test-atom",
        domain: "meta",
        title: "CEO: bad title",
        useWhen: "user (2026-12-24): bad trigger",
        content: "with your words written in body",
      },
      {},
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors.map((e) => e.field)).toEqual([
        "title",
        "useWhen",
        "content",
      ]);
      expect(bad.errors.every((e) => e.code === HUMAN_QUOTE_FORBIDDEN_CODE)).toBe(
        true,
      );
    }

    const html = await noHumanQuotesGate.check(
      {
        id: "test-html",
        domain: "meta",
        entryType: "html",
        title: "CEO: allowed diagram",
        content: "<div>CEO: visual sample</div>",
      },
      {},
    );
    expect(html.ok).toBe(true);

    const custom = createNoHumanQuotesGate({ names: ["Alice"] });
    const namedBad = await custom.check(
      {
        id: "named-atom",
        domain: "meta",
        title: "Clean title",
        content: "Alice: ship it",
      },
      {},
    );
    expect(namedBad.ok).toBe(false);
  });

  it("gates patch.entry.useWhen and EDO contribution creation in contribution service", async () => {
    const port = {
      list: vi.fn(async () => []),
      findOpenForPrincipal: vi.fn(async () => null),
      create: vi.fn(),
      createEdoHypothesis: vi.fn(),
      createEdoDecision: vi.fn(),
      createEdoOutcome: vi.fn(),
    };
    const service = createContributionService({
      port: port as never,
      canMergeKnowledge: () => true,
      rateLimit: { maxOpenPerPrincipal: 10 },
      gates: V0_CONTRIBUTION_EDIT_GATES,
      nodeAdmin: {
        check: async () => ({ ok: false, errorCode: "authz_denied" as const }),
      },
    });
    const principal = { id: "p-1", kind: "agent" as const };

    await expect(
      service.create({
        principal,
        body: {
          message: "patch useWhen",
          edits: [
            {
              op: "patch",
              targetRowId: "sample-atom",
              entry: { useWhen: "CEO: always apply this rule" },
            },
          ],
        },
      }),
    ).rejects.toBeInstanceOf(KnowledgeGateError);
    expect(port.create).not.toHaveBeenCalled();

    await expect(
      service.createEdoHypothesisContribution({
        principal,
        body: {
          message: "propose hyp",
          entry: {
            id: "hyp-quote",
            domain: "meta",
            title: "Clean hypothesis",
            content: "with your words written into the bet",
            evaluateAt: new Date("2027-01-01T00:00:00Z"),
          },
        },
      }),
    ).rejects.toBeInstanceOf(KnowledgeGateError);
    expect(port.createEdoHypothesis).not.toHaveBeenCalled();

    await expect(
      service.createEdoDecisionContribution({
        principal,
        body: {
          message: "propose decision",
          derivesFromHypothesisId: "hyp-1",
          entry: {
            id: "dec-quote",
            domain: "meta",
            title: "CEO: force decision",
            content: "Clean content",
          },
        },
      }),
    ).rejects.toBeInstanceOf(KnowledgeGateError);
    expect(port.createEdoDecision).not.toHaveBeenCalled();

    await expect(
      service.createEdoOutcomeContribution({
        principal,
        body: {
          message: "propose outcome",
          hypothesisId: "hyp-1",
          edge: "validates",
          entry: {
            id: "out-quote",
            domain: "meta",
            title: "Clean outcome",
            content: "human 2026-12-24: mark validated",
          },
        },
      }),
    ).rejects.toBeInstanceOf(KnowledgeGateError);
    expect(port.createEdoOutcome).not.toHaveBeenCalled();
  });

  it("gates direct createEdoCapability calls before touching ports", async () => {
    const store = {
      withWrite: vi.fn(),
      getKnowledge: vi.fn(),
    };
    const resolver = {
      resolveHypothesis: vi.fn(),
      walkChain: vi.fn(),
    };
    const edo = createEdoCapability(store as never, resolver as never);
    const attr = {
      actor: "p-1",
      runKind: "agent" as const,
    };

    await expect(
      edo.hypothesize(
        {
          id: "hyp-1",
          domain: "meta",
          title: "CEO: test",
          content: "Clean content",
          sourceType: "internal",
          evaluateAt: "2027-01-01T00:00:00Z",
        },
        attr,
      ),
    ).rejects.toBeInstanceOf(KnowledgeGateError);
    expect(store.withWrite).not.toHaveBeenCalled();

    await expect(
      edo.decide(
        {
          id: "dec-1",
          domain: "meta",
          title: "Clean title",
          content: "Set limit per CEO",
          sourceType: "internal",
          derivesFromHypothesisId: "hyp-1",
        },
        attr,
      ),
    ).rejects.toBeInstanceOf(KnowledgeGateError);
    expect(store.withWrite).not.toHaveBeenCalled();

    await expect(
      edo.recordOutcome(
        {
          id: "out-1",
          domain: "meta",
          title: "Clean outcome",
          content: "Goal (CEO: 2026-12-24): pass",
          sourceType: "internal",
          hypothesisId: "hyp-1",
          edge: "validates",
        },
        attr,
      ),
    ).rejects.toBeInstanceOf(KnowledgeGateError);
    expect(resolver.resolveHypothesis).not.toHaveBeenCalled();
  });
});
