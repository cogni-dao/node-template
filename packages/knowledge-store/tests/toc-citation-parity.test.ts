// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/tests/toc-citation-parity`
 * Purpose: Unit coverage for Markdown ToC link extraction, undirected Dolt citation parity checks,
 *   uncommitted batch overlay, `ContributionService` parity enforcement/diffing, and chunked Doltgres `readParityContext`.
 * Scope: Uses in-memory fixtures and fake `postgres.Sql` / `KnowledgeContributionPort`; no real DB.
 * Invariants: ZERO_CODE_LINK_FALSE_POSITIVES, CROSS_HUB_SAFE, UNDIRECTED_NON_TRACKS, BOUNDED_REPORT.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-citation-read-design
 * @internal
 */

import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import { DoltgresKnowledgeContributionAdapter } from "../src/adapters/doltgres/contribution-adapter.js";
import {
  TOC_PARITY_MAX_ISSUES,
  type TocCitationParityReport,
} from "../src/contracts.js";
import type {
  ContributionDiffEntry,
  ContributionRecord,
  Principal,
} from "../src/domain/contribution-schemas.js";
import { KnowledgeGateError } from "../src/domain/gates/index.js";
import {
  applyContributionEditsOverlay,
  checkContributionBatchTocParity,
  checkTocCitationParity,
  extractMarkdownKnowledgeLinks,
  TOC_PARITY_QUERY_CHUNK_SIZE,
  toTocParityGateErrors,
} from "../src/domain/toc-citation-parity.js";
import {
  ContributionStateError,
  type KnowledgeContributionPort,
  type ParityContext,
  type ReadParityContextInput,
} from "../src/port/contribution.port.js";
import { createContributionService } from "../src/service/contribution-service.js";

const AGENT: Principal = {
  kind: "agent",
  id: "agent-parity",
  name: "parity-tester",
};

function makeRecord(
  over: Partial<ContributionRecord> = {},
): ContributionRecord {
  return {
    contributionId: "contrib-agent-parity-001",
    branch: "contrib/agent-parity-001",
    baseCommit: "basehash1",
    headCommit: "headhash2",
    commitCount: 1,
    state: "open",
    principalKind: "agent",
    principalId: "agent-parity",
    authSource: "bearer",
    message: "parity edit",
    mergedCommit: null,
    closedReason: null,
    idempotencyKey: null,
    createdAt: "2026-12-16T00:00:00.000Z",
    resolvedAt: null,
    resolvedBy: null,
    ...over,
  };
}

describe("extractMarkdownKnowledgeLinks", () => {
  it("extracts same-hub links, classifies cross-hub URLs, strips query/hash, and skips images/code/subroutes", () => {
    const md = [
      "| Entry | Role |",
      "| --- | --- |",
      "| [Alpha](/knowledge/alpha-one?tab=graph#heading) | primary |",
      "",
      "Also [Beta](https://hub.example.org/knowledge/beta-two#sec),",
      "[Self](/knowledge/self-doc),",
      "[Cross](https://other.example.org/knowledge/external-atom),",
      "![Img](/knowledge/image-skip),",
      "[Inbox](/knowledge/inbox), [Domains](/knowledge/domains), [Index](/knowledge/index).",
      "",
      "Inline code `/knowledge/fake-inline` and ``[NotLink](/knowledge/fake-inline-2)``.",
      "",
      "```md",
      "[FencedBacktick](/knowledge/fake-fence-1)",
      "```",
      "",
      "~~~",
      "[FencedTilde](/knowledge/fake-fence-2)",
      "~~~",
    ].join("\n");

    const res = extractMarkdownKnowledgeLinks(md, {
      hubOrigin: "https://hub.example.org",
      selfId: "self-doc",
    });

    expect(res.hasTable).toBe(true);
    expect(res.sameHub).toEqual([
      { targetId: "alpha-one", kind: "same_hub", inTable: true },
      {
        targetId: "beta-two",
        kind: "same_hub",
        inTable: false,
        origin: "https://hub.example.org",
      },
    ]);
    expect(res.crossHub).toEqual([
      {
        targetId: "external-atom",
        kind: "cross_hub",
        inTable: false,
        origin: "https://other.example.org",
      },
    ]);
  });

  it("handles nested/unbalanced brackets, adversarial whitespace/slashes, and bracket floods linearly", () => {
    const start = performance.now();
    const nested = extractMarkdownKnowledgeLinks(
      "[unclosed [Real](/knowledge/real-one) and [outer [inner]](/knowledge/outer-ok) and ![nested [inner]](/knowledge/skip-img)",
    );
    expect(nested.sameHub).toEqual([
      { targetId: "outer-ok", kind: "same_hub", inTable: false },
      { targetId: "real-one", kind: "same_hub", inTable: false },
    ]);

    const t1 = extractMarkdownKnowledgeLinks(`--- |${" ".repeat(40_000)}x`);
    expect(t1.hasTable).toBe(false);
    const t2 = extractMarkdownKnowledgeLinks(`[U](a${"/".repeat(40_000)}b)`);
    expect(t2.sameHub).toEqual([]);
    const t3 = extractMarkdownKnowledgeLinks(`${"[".repeat(40_000)}] ](/knowledge/ok)`);
    expect(t3.sameHub).toEqual([
      { targetId: "ok", kind: "same_hub", inTable: false },
    ]);
    const nestedParen = extractMarkdownKnowledgeLinks("[a](( [b](/knowledge/nested-ok)");
    expect(nestedParen.sameHub).toEqual([
      { targetId: "nested-ok", kind: "same_hub", inTable: false },
    ]);
    const t4 = extractMarkdownKnowledgeLinks(`${"[".repeat(40_000)}](https://not-knowledge.example/x)`);
    expect(t4.sameHub).toEqual([]);
    const t5 = extractMarkdownKnowledgeLinks(`${"[a](".repeat(20_000)})`);
    expect(t5.sameHub).toEqual([]);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("checkTocCitationParity", () => {
  it("skips html visuals, accepts undirected non-tracks edges, and rejects tracks-only edges", () => {
    const report = checkTocCitationParity({
      entries: [
        {
          id: "html-visual",
          entryType: "html",
          content: "<a href='/knowledge/missing-x'></a>[broken](/knowledge/missing-x)",
        },
        {
          id: "doc-a",
          entryType: "finding",
          content:
            "| Atom |\n| --- |\n| [B](/knowledge/doc-b) |\n| [C](/knowledge/doc-c) |\n| [D](/knowledge/doc-d) |",
          beforeContent: "[B](/knowledge/doc-b)",
        },
      ],
      knownEntryIds: new Set(["doc-a", "doc-b", "doc-c"]),
      baseKnownEntryIds: new Set(["doc-a", "doc-b", "doc-c"]),
      citations: [
        // Undirected reverse edge satisfies doc-a -> doc-b
        { citingId: "doc-b", citedId: "doc-a", citationType: "extends" },
        // `tracks` must NOT satisfy knowledge ToC parity
        { citingId: "doc-a", citedId: "doc-c", citationType: "tracks" },
      ],
      baseCitations: [
        { citingId: "doc-b", citedId: "doc-a", citationType: "extends" },
      ],
    });

    expect(report.checkedEntries).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.missingCitations).toBe(1);
    expect(report.missingTargets).toBe(1);
    expect(report.issues).toEqual([
      expect.objectContaining({
        entryId: "doc-a",
        targetId: "doc-c",
        code: "missing_citation",
        inTable: true,
        introducedByDiff: true,
      }),
      expect.objectContaining({
        entryId: "doc-a",
        targetId: "doc-d",
        code: "missing_target",
        inTable: true,
        introducedByDiff: true,
      }),
    ]);
  });

  it("distinguishes pre-existing errors from introducedByDiff=true and handles unlinked_citation warnings", () => {
    const report = checkTocCitationParity({
      entries: [
        {
          id: "toc-hub",
          entryType: "finding",
          content:
            "| Atom |\n| --- |\n| [Old Broken](/knowledge/old-broken) |\n| [New Broken](/knowledge/new-broken) |",
          beforeContent: "[Old Broken](/knowledge/old-broken)",
        },
      ],
      knownEntryIds: new Set(["toc-hub", "old-broken", "new-broken", "extra-cited", "hyp-1"]),
      baseKnownEntryIds: new Set(["toc-hub", "old-broken", "new-broken"]),
      citations: [
        { citingId: "toc-hub", citedId: "extra-cited", citationType: "supports" },
        { citingId: "toc-hub", citedId: "hyp-1", citationType: "derives_from" },
        { citingId: "toc-hub", citedId: "task.99", citationType: "tracks" },
      ],
      baseCitations: [],
      reportUnlinkedCitations: true,
    });

    expect(report.missingCitations).toBe(2);
    expect(report.unlinkedCitations).toBe(1);
    const byTarget = new Map(report.issues.map((i) => [i.targetId, i]));
    expect(byTarget.get("old-broken")?.introducedByDiff).toBe(false);
    expect(byTarget.get("new-broken")?.introducedByDiff).toBe(true);
    expect(byTarget.get("extra-cited")).toMatchObject({
      code: "unlinked_citation",
      severity: "warning",
    });
    expect(byTarget.has("hyp-1")).toBe(false);
    expect(byTarget.has("task.99")).toBe(false);
  });

  it("caps returned issues at TOC_PARITY_MAX_ISSUES (200) with truncated=true and exact counts", () => {
    const total = TOC_PARITY_MAX_ISSUES + 5;
    const links = Array.from(
      { length: total },
      (_, idx) => `[Item ${idx}](/knowledge/t-${idx})`,
    ).join(" ");
    const known = new Set(Array.from({ length: total }, (_, idx) => `t-${idx}`));
    known.add("big-toc");

    const report = checkTocCitationParity({
      entries: [{ id: "big-toc", entryType: "finding", content: links }],
      knownEntryIds: known,
      citations: [],
    });

    expect(report.ok).toBe(false);
    expect(report.sameHubLinks).toBe(total);
    expect(report.missingCitations).toBe(total);
    expect(report.truncated).toBe(true);
    expect(report.issues).toHaveLength(TOC_PARITY_MAX_ISSUES);
  });
});

describe("applyContributionEditsOverlay & toTocParityGateErrors", () => {
  it("passes insert+cite in one uncommitted batch and fails without cite", () => {
    const baseKnownEntryIds = new Set(["existing-atom"]);
    const baseCitations = [];

    const passing = checkContributionBatchTocParity({
      edits: [
        {
          op: "insert",
          entry: {
            id: "new-atom",
            domain: "meta",
            title: "New atom linking existing",
            content: "Builds on [Existing](/knowledge/existing-atom).",
          },
        },
        {
          op: "cite",
          citingId: "new-atom",
          citedId: "existing-atom",
          citationType: "extends",
        },
      ],
      baseKnownEntryIds,
      baseCitations,
    });
    expect(passing.ok).toBe(true);
    expect(toTocParityGateErrors(passing)).toEqual([]);

    const failing = checkContributionBatchTocParity({
      edits: [
        {
          op: "insert",
          entry: {
            id: "new-atom",
            domain: "meta",
            title: "New atom missing cite",
            content: "Builds on [Existing](/knowledge/existing-atom).",
          },
        },
      ],
      baseKnownEntryIds,
      baseCitations,
    });
    expect(failing.ok).toBe(false);
    expect(toTocParityGateErrors(failing)).toEqual([
      {
        gate: "toc_parity",
        field: "content",
        code: "missing_citation",
        message: expect.stringContaining("existing-atom"),
      },
    ]);
  });

  it("catches uncite breaking an untouched entry and patch switching html -> finding", () => {
    const baseEntriesById = new Map([
      [
        "untouched-toc",
        {
          id: "untouched-toc",
          entryType: "finding",
          content: "Tracks [Target](/knowledge/target-atom).",
        },
      ],
      [
        "visual-entry",
        {
          id: "visual-entry",
          entryType: "html",
          content: "[Hidden in HTML](/knowledge/target-atom)",
        },
      ],
    ]);

    const overlayReport = checkContributionBatchTocParity({
      edits: [
        {
          op: "uncite",
          citingId: "untouched-toc",
          citedId: "target-atom",
          citationType: "supports",
        },
        {
          op: "patch",
          targetRowId: "visual-entry",
          entry: { entryType: "finding" },
        },
      ],
      baseKnownEntryIds: new Set(["untouched-toc", "visual-entry", "target-atom"]),
      baseCitations: [
        {
          citingId: "untouched-toc",
          citedId: "target-atom",
          citationType: "supports",
        },
      ],
      baseEntriesById,
    });

    expect(overlayReport.ok).toBe(false);
    expect(overlayReport.missingCitations).toBe(2);
    expect(overlayReport.issues.every((i) => i.introducedByDiff === true)).toBe(true);
    const gateErrs = toTocParityGateErrors(overlayReport);
    expect(gateErrs).toHaveLength(2);
    expect(gateErrs.every((e) => e.gate === "toc_parity")).toBe(true);

    // `op: "update"` converting `html` -> `finding` must also expose `introducedByDiff: true`.
    const updateHtmlReport = checkContributionBatchTocParity({
      edits: [
        {
          op: "update",
          targetRowId: "visual-entry",
          entry: {
            id: "visual-entry",
            domain: "meta",
            title: "Converted finding",
            entryType: "finding",
            content: "[Exposed via update](/knowledge/target-atom)",
          },
        },
      ],
      baseKnownEntryIds: new Set(["visual-entry", "target-atom"]),
      baseCitations: [],
      baseEntriesById,
    });
    expect(updateHtmlReport.ok).toBe(false);
    expect(updateHtmlReport.issues[0]?.introducedByDiff).toBe(true);
    expect(toTocParityGateErrors(updateHtmlReport)).toHaveLength(1);

    const directOverlay = applyContributionEditsOverlay({
      edits: [{ op: "delete", targetRowId: "target-atom" }],
      baseKnownEntryIds: new Set(["target-atom"]),
      baseCitations: [],
    });
    expect(directOverlay.afterKnownEntryIds.has("target-atom")).toBe(false);
  });
});

describe("ContributionService parity enforcement and diffParity", () => {
  function makePort(over: Partial<KnowledgeContributionPort> = {}): {
    port: KnowledgeContributionPort;
    readParitySpy: ReturnType<typeof vi.fn>;
  } {
    const rec = makeRecord();
    const readParitySpy = vi.fn(
      async (input: ReadParityContextInput): Promise<ParityContext> => ({
        knownEntryIds: new Set(input.targetIds.filter((id) => id === "target-1")),
        citations: [],
        entriesById: new Map(),
      }),
    );

    const port = {
      listOpenForPrincipalCount: async () => 0,
      findByIdempotencyKey: async () => null,
      create: async () => rec,
      createEdoHypothesis: async () => rec,
      createEdoDecision: async () => rec,
      createEdoOutcome: async () => rec,
      findOpenForPrincipal: async () => null,
      appendEdoHypothesis: async () => rec,
      appendEdoDecision: async () => rec,
      appendEdoOutcome: async () => rec,
      appendCommit: async () => ({
        contributionId: rec.contributionId,
        seq: 2,
        commitHash: "commit2",
        principalKind: "agent",
        principalId: AGENT.id,
        authSource: "bearer",
        message: "append",
        editCount: 1,
        sourceRef: "contribution:1:2",
        createdAt: "2026-12-16T00:00:00.000Z",
      }),
      list: async () => [rec],
      getById: async () => rec,
      diff: async () => [],
      diffCitations: async () => [],
      touchedIds: async () => ({
        headCommit: rec.headCommit,
        knowledgeIds: [],
        citations: [],
      }),
      readParityContext: readParitySpy,
      listCommits: async () => [],
      merge: async () => ({ commitHash: "mergehash" }),
      close: async () => undefined,
      ...over,
    } as unknown as KnowledgeContributionPort;

    return { port, readParitySpy };
  }

  const baseBody = {
    message: "Add entry referencing target",
    edits: [
      {
        op: "insert" as const,
        entry: {
          id: "entry-new",
          domain: "meta",
          title: "Entry referencing target one",
          content:
            "This body is long enough to satisfy content checks and links [Target](/knowledge/target-1).",
        },
      },
    ],
  };

  it("allows missing parity on create when enforceTocParity is unset/false", async () => {
    const { port, readParitySpy } = makePort();
    const svc = createContributionService({
      port,
      canMergeKnowledge: () => true,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: { isNodeAdmin: async () => true },
    });

    await expect(
      svc.create({ principal: AGENT, body: baseBody }),
    ).resolves.toMatchObject({ contributionId: "contrib-agent-parity-001" });
    expect(readParitySpy).not.toHaveBeenCalled();
  });

  it("enforces ToC parity on create and appendCommit when enforceTocParity=true", async () => {
    const { port } = makePort();
    const svc = createContributionService({
      port,
      canMergeKnowledge: () => true,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: { isNodeAdmin: async () => true },
      enforceTocParity: true,
    });

    const createErr = await svc
      .create({ principal: AGENT, body: baseBody })
      .catch((e: unknown) => e);
    expect(createErr).toBeInstanceOf(KnowledgeGateError);
    expect((createErr as KnowledgeGateError).errors).toEqual([
      expect.objectContaining({ gate: "toc_parity", code: "missing_citation" }),
    ]);

    const appendErr = await svc
      .appendCommit({
        principal: AGENT,
        contributionId: "contrib-agent-parity-001",
        body: {
          message: "append broken parity",
          edits: baseBody.edits,
        },
      })
      .catch((e: unknown) => e);
    expect(appendErr).toBeInstanceOf(KnowledgeGateError);

    await expect(
      svc.create({
        principal: AGENT,
        body: {
          message: "paired write + cite",
          edits: [
            ...baseBody.edits,
            {
              op: "cite",
              citingId: "entry-new",
              citedId: "target-1",
              citationType: "supports",
            },
          ],
        },
      }),
    ).resolves.toMatchObject({ contributionId: "contrib-agent-parity-001" });
  });

  it("diffParity catches untouched entry broken by uncite and handles html -> finding transition", async () => {
    const entries: ContributionDiffEntry[] = [
      {
        rowId: "html-converted",
        changeType: "modified",
        before: { entryType: "html", content: "See [A](/knowledge/missing-a)" },
        after: { entryType: "finding", content: "See [A](/knowledge/missing-a)" },
      },
    ];
    const citations = [
      {
        changeType: "removed" as const,
        citingId: "untouched-doc",
        citedId: "target-atom",
        citationType: "supports",
      },
    ];

    const readParitySpy = vi.fn(
      async (input: ReadParityContextInput): Promise<ParityContext> => {
        if (input.ref === "headhash2") {
          return {
            knownEntryIds: new Set(["html-converted", "untouched-doc", "target-atom"]),
            citations: [],
            entriesById: input.includeContentsForIds?.includes("untouched-doc")
              ? new Map([
                  [
                    "untouched-doc",
                    {
                      id: "untouched-doc",
                      entryType: "finding",
                      content: "Depends on [Target](/knowledge/target-atom) and [Extra](/knowledge/extra-atom).",
                    },
                  ],
                ])
              : new Map(),
          };
        }
        return {
          knownEntryIds: new Set([
            "html-converted",
            "untouched-doc",
            "target-atom",
            "extra-atom",
          ]),
          citations: [
            {
              citingId: "untouched-doc",
              citedId: "target-atom",
              citationType: "supports",
            },
          ],
          entriesById: new Map(),
        };
      },
    );

    const { port } = makePort({ readParityContext: readParitySpy });
    const svc = createContributionService({
      port,
      canMergeKnowledge: () => true,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: { isNodeAdmin: async () => true },
    });

    const report: TocCitationParityReport = await svc.diffParity(
      "contrib-agent-parity-001",
      { entries, citations },
    );

    expect(report.ok).toBe(false);
    expect(report.issues).toEqual([
      expect.objectContaining({
        entryId: "html-converted",
        targetId: "missing-a",
        code: "missing_target",
        introducedByDiff: true,
      }),
      expect.objectContaining({
        entryId: "untouched-doc",
        targetId: "extra-atom",
        code: "missing_target",
      }),
      expect.objectContaining({
        entryId: "untouched-doc",
        targetId: "target-atom",
        code: "missing_citation",
        introducedByDiff: true,
      }),
    ]);

    // Fallback when port omits readParityContext
    const { port: fallbackPort } = makePort({ readParityContext: undefined });
    const fallbackSvc = createContributionService({
      port: fallbackPort,
      canMergeKnowledge: () => true,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: { isNodeAdmin: async () => true },
    });
    const fallbackReport = await fallbackSvc.diffParity(
      "contrib-agent-parity-001",
      {
        entries: [
          {
            rowId: "added-doc",
            changeType: "added",
            before: null,
            after: { entryType: "finding", content: "Links [Z](/knowledge/z-atom)." },
          },
        ],
        citations: [],
      },
    );
    expect(fallbackReport.ok).toBe(false);
    expect(fallbackReport.missingCitations).toBe(1);
  });
});

describe("DoltgresKnowledgeContributionAdapter.readParityContext", () => {
  it("chunks >200 IDs cleanly with zero LIMIT and maps GCd commit failures to ContributionStateError", async () => {
    const queries: string[] = [];
    const total = TOC_PARITY_QUERY_CHUNK_SIZE + 50;
    const allIds = Array.from({ length: total }, (_, i) => `id-${i}`);

    const sql = {
      unsafe: async (query: string) => {
        queries.push(query);
        if (query.includes("FROM knowledge AS OF") && query.includes("entry_type, content")) {
          return [{ id: "id-0", entry_type: "finding", content: "body-0" }];
        }
        if (query.includes("FROM knowledge AS OF") && query.includes("'id-205'")) {
          return [{ id: "id-205" }];
        }
        if (query.includes("FROM citations AS OF")) {
          return [
            {
              citing_id: "id-0",
              cited_id: "id-205",
              citation_type: "supports",
            },
          ];
        }
        return [];
      },
    } as unknown as Sql;

    const adapter = new DoltgresKnowledgeContributionAdapter({
      sql,
      branchSql: { unsafe: sql.unsafe.bind(sql) } as unknown as Sql,
    });

    const ctx = await adapter.readParityContext({
      ref: "headcommit123",
      entryIds: allIds,
      targetIds: allIds,
      includeContentsForIds: allIds.slice(0, 2),
    });

    expect(ctx.knownEntryIds.has("id-0")).toBe(true);
    expect(ctx.knownEntryIds.has("id-205")).toBe(true);
    expect(ctx.entriesById?.get("id-0")?.content).toBe("body-0");
    expect(ctx.citations).toEqual([
      { citingId: "id-0", citedId: "id-205", citationType: "supports" },
    ]);
    // 1 chunk for contentIds (2), 2 chunks for existenceOnlyIds (248 -> 200+48), 2 chunks for citations edgeIds (250 -> 200+50).
    const parityQueries = queries.filter(
      (q) => q.includes("FROM knowledge AS OF") || q.includes("FROM citations AS OF"),
    );
    expect(parityQueries).toHaveLength(5);
    expect(parityQueries.some((q) => /\bLIMIT\b/i.test(q))).toBe(false);

    // GC'd commit probe: missing commit in dolt.commits -> ContributionStateError
    const gcSql = {
      unsafe: async (query: string) => {
        if (query.includes("FROM knowledge AS OF")) {
          throw new Error("commit not found");
        }
        if (query.includes("FROM dolt.commits")) {
          return [];
        }
        return [];
      },
    } as unknown as Sql;
    const gcAdapter = new DoltgresKnowledgeContributionAdapter({
      sql: gcSql,
      branchSql: { unsafe: gcSql.unsafe.bind(gcSql) } as unknown as Sql,
    });

    await expect(
      gcAdapter.readParityContext({
        ref: "gc-missing-commit",
        entryIds: [],
        targetIds: ["a"],
      }),
    ).rejects.toBeInstanceOf(ContributionStateError);
  });
});
