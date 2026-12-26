// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Module: `@cogni-dao/knowledge-base/tests/cognition-bundle`
 * Purpose: Pin the shared session bundle composer byte for byte, prove it holds
 *   no directive of its own, and prove the subpath loads without Drizzle.
 * Scope: Pure subpath import against committed fixtures; no database, env or network.
 * Invariants: NO_COGNITION_IN_PACKAGE; goldens other than `no-old-text` were
 *   captured from the pre-extraction app composer.
 * Side-effects: none
 * Links: task.0222; https://node-template.cognidao.org/knowledge/cognition-bundle-composer
 * @internal
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
vi.mock("drizzle-orm", () => {
  throw new Error("the composer must not import schema runtime");
});
import {
  type RenderBundleInput,
  renderBundleMarkdown,
} from "../src/cognition-bundle.js";
import {
  BASE_INPUT,
  GOALS_UNAVAILABLE,
  LEGACY_DIRECTIVES,
  LEGACY_TOOLING_INVARIANTS,
  LEGACY_WATCH_GATE,
} from "./fixtures/cognition-bundle-inputs.js";

const golden = (name: string): string =>
  readFileSync(
    new URL(`./fixtures/cognition-bundle.${name}.golden.txt`, import.meta.url),
    "utf8"
  );

// Cast: the fixture inputs are `as const` literals; the render input is mutable.
const base = BASE_INPUT as unknown as RenderBundleInput;
const withOldText: RenderBundleInput = {
  ...base,
  toolingInvariants: LEGACY_TOOLING_INVARIANTS,
  watchGate: LEGACY_WATCH_GATE,
  legacyDirectives: LEGACY_DIRECTIVES,
};

describe("renderBundleMarkdown byte goldens", () => {
  it("all old text: matches the old composer's bytes", () => {
    expect(renderBundleMarkdown(withOldText)).toBe(golden("all-old-text"));
  });

  it("no orientation: matches the old composer's bytes", () => {
    expect(renderBundleMarkdown({ ...withOldText, orientation: null })).toBe(
      golden("no-orientation")
    );
  });

  it("goals unavailable: matches the old composer's bytes", () => {
    expect(
      renderBundleMarkdown({
        ...withOldText,
        goals: GOALS_UNAVAILABLE,
      })
    ).toBe(golden("goals-unavailable"));
  });

  // The old composer cannot render without its rule text, so this golden is
  // hand-written from the design's rendering rules (cognition-bundle-composer):
  // no invariants heading or list, no watch-gate section, no directive sentence.
  it("no old text: matches the hand-written golden", () => {
    expect(renderBundleMarkdown(base)).toBe(golden("no-old-text"));
  });

  it("treats [] and empty strings the same as absent inputs", () => {
    expect(
      renderBundleMarkdown({
        ...base,
        toolingInvariants: [],
        watchGate: "",
        legacyDirectives: {
          credentials: "",
          orientationSeed: "",
          domainRefine: "",
          queueAdopt: "",
        },
      })
    ).toBe(golden("no-old-text"));
  });

  it("keeps the goals KPI read on the lean history=none URL", () => {
    expect(renderBundleMarkdown(base)).toContain(
      "`GET https://fixture-node.cognidao.org/api/v1/metrics/goals?history=none`"
    );
  });

  it("counts skills and governing rows separately when governingIndex is provided", () => {
    expect(
      renderBundleMarkdown({
        ...base,
        governingIndex: [
          { id: "s1", domain: "meta", entryType: "skill", useWhen: "a" },
          { id: "g1", domain: "meta", entryType: "guide", useWhen: "b" },
        ],
      })
    ).toContain("· 1 skill · 2 governing · 3 domains ·");

    expect(
      renderBundleMarkdown({
        ...base,
        governingIndex: [
          { id: "s1", domain: "meta", entryType: "skill", useWhen: "a" },
          { id: "s2", domain: "meta", entryType: "skill", useWhen: "b" },
        ],
      })
    ).toContain("· 2 skills · 3 domains ·");

    expect(
      renderBundleMarkdown({
        ...base,
        governingIndex: [],
      })
    ).toContain("· 0 skills · 3 domains ·");
  });

  it("falls back to skillsIndex.length when governingIndex is absent", () => {
    const withoutGoverning: RenderBundleInput = { ...base };
    delete withoutGoverning.governingIndex;
    expect(renderBundleMarkdown(withoutGoverning)).toContain(
      "· 2 skills · 3 domains ·"
    );
  });
});

describe("NO_COGNITION_IN_PACKAGE", () => {
  const legacyText = [
    ...LEGACY_TOOLING_INVARIANTS,
    "<watch-gate",
    ...Object.values(LEGACY_DIRECTIVES),
  ];

  it("a render with no inputs holds no invariant, watch gate or directive", () => {
    for (const input of [base, { ...base, orientation: null }]) {
      const markdown = renderBundleMarkdown(input);
      for (const text of legacyText) expect(markdown).not.toContain(text);
      expect(markdown).not.toContain("## Tooling invariants");
      expect(markdown).not.toContain("## Watch an async gate");
    }
  });

  it("an unseeded orientation line adds nothing after the fact", () => {
    expect(renderBundleMarkdown({ ...base, orientation: null })).toContain(
      "\n_No `fixture-node-agent-orientation` entry yet._\n"
    );
  });

  it("the candidate line stays after the goals section without invariants", () => {
    const markdown = renderBundleMarkdown(base);
    expect(markdown.indexOf("## Goals")).toBeLessThan(
      markdown.indexOf("_Your candidate")
    );
  });

  it("never lists the governing index", () => {
    const markdown = renderBundleMarkdown(base);
    expect(markdown).not.toContain("## Governing index");
    expect(markdown).not.toContain("launch a node");
  });
});

describe("subpath load", () => {
  it("renders with drizzle-orm mocked to throw", () => {
    expect(renderBundleMarkdown(base)).toContain("# fixture-node");
  });
});
