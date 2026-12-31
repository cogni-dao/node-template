// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/work-items/tests/merge-readiness`
 * Purpose: Unit tests for work-item merge-readiness evaluation, deterministic digest, and HTTP handler.
 * Scope: Pure unit tests over in-memory fake stores. No DB or network I/O.
 * Invariants: Verifies PR #806/#809 failure shape, happy path, stale SHAs, request_changes override, seq ordering,
 *   allRowsNa, secondary PR externalRefs, shared design inheritance, legacy implement triage, and digest parity with node:crypto.
 * Side-effects: none
 */

import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { ARTIFACTS_LIST_MAX, type ScorecardRow, type WorkItemArtifact } from "../src/artifacts.js";
import {
  computeReadinessDigest,
  evaluateMergeReadiness,
  handleWorkItemMergeReadiness,
  MAX_ARTIFACT_REF_PAGES,
  MAX_SPEC_REF_LOOKUPS,
  MERGE_READINESS_CONTRACT_VERSION,
  type MergeReadinessItem,
  MergeReadinessReceiptSchema,
} from "../src/merge-readiness.js";

const NODE_ID = "b927a9dd-6132-4fc9-a51e-e3cee2568e3c";
const PR_URL = "https://github.com/cogni-dao/node-template/pull/806";
const OTHER_PR_URL = "https://github.com/cogni-dao/node-template/pull/809";
const HEAD_SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const CONTRIB_HEAD = "c".repeat(40);

const FULL_SCORES = {
  goal: { v: 3 },
  time: { v: 3 },
  unblocks: { v: 2 },
  ease: { v: 3 },
  confidence: { v: 3 },
  agent: { v: 3 },
};

const PASS_ROW: ScorecardRow = {
  tweak: "Merge-readiness receipt returns ok: true",
  human: "🟢",
  ai: "🟢",
  loki: "🟢",
  trace: "—",
  overall: "🟢 PASS",
};

const NA_ROW: ScorecardRow = {
  tweak: "Package-only change, no live UI route",
  human: "—",
  ai: "—",
  loki: "—",
  trace: "—",
  overall: "⚪ N/A",
};

const FAIL_ROW: ScorecardRow = {
  tweak: "Broken gate",
  human: "🔴",
  ai: "—",
  loki: "—",
  trace: "—",
  overall: "🔴 FAIL",
};

function makeItem(overrides: Partial<MergeReadinessItem> = {}): MergeReadinessItem {
  return {
    id: "task.0300",
    status: "needs_merge",
    revision: 7,
    pr: PR_URL,
    externalRefs: [],
    labels: ["goal:prod-deploys-land"],
    scores: FULL_SCORES,
    moves: [{ metricId: "deploy-first-try-7d", direction: "up", baselineObservationId: "obs-1" }],
    specRefs: ["knowledge:work-merge-readiness-gate"],
    ...overrides,
  };
}

function makeArtifact(overrides: Partial<WorkItemArtifact> = {}): WorkItemArtifact {
  return {
    id: "art-1",
    itemId: "task.0300",
    seq: 1,
    itemRevision: 1,
    kind: "triage",
    subject: "work:task.0300",
    verdict: "design",
    author: "agent-triage",
    createdAt: "2026-12-24T12:00:00.000Z",
    ...overrides,
  };
}

function passingArtifacts(itemId = "task.0300", prUrl = PR_URL, headSha = HEAD_SHA): WorkItemArtifact[] {
  return [
    makeArtifact({ id: "art-1", itemId, seq: 1, kind: "triage", subject: `work:${itemId}`, verdict: "design" }),
    makeArtifact({
      id: "art-2",
      itemId,
      seq: 2,
      kind: "design_review",
      subject: `knowledge:contrib-design@${CONTRIB_HEAD}`,
      verdict: "approve",
      author: "reviewer-design",
    }),
    makeArtifact({
      id: "art-3",
      itemId,
      seq: 3,
      kind: "implementation_review",
      subject: `${prUrl}@${headSha}`,
      verdict: "approve",
      author: "reviewer-impl",
    }),
    makeArtifact({
      id: "art-4",
      itemId,
      seq: 4,
      kind: "validation",
      subject: `${prUrl}@${headSha}`,
      verdict: "pass",
      rows: [PASS_ROW],
      author: "validator-1",
    }),
  ];
}

function canonicalSort(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : canonicalSort(v)));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) out[key] = canonicalSort(entry);
  }
  return out;
}

describe("evaluateMergeReadiness", () => {
  it("passes on happy path primary PR at needs_merge and parses against receipt schema", () => {
    const receipt = evaluateMergeReadiness({
      item: makeItem(),
      artifacts: passingArtifacts(),
      facts: {
        nodeId: NODE_ID,
        prUrl: `${PR_URL}/`,
        headSha: HEAD_SHA.toUpperCase(),
        workAuthor: { actor: "author-1", actorKind: "internal", runId: "run-1", runKind: "agent" },
      },
    });

    expect(MergeReadinessReceiptSchema.parse(receipt)).toEqual(receipt);
    expect(receipt.contractVersion).toBe(MERGE_READINESS_CONTRACT_VERSION);
    expect(receipt.ok).toBe(true);
    expect(receipt.missing).toEqual([]);
    expect(receipt.prUrl).toBe(PR_URL);
    expect(receipt.headSha).toBe(HEAD_SHA);
    expect(receipt.workAuthor).toEqual({
      actor: "author-1",
      actorKind: "internal",
      runId: "run-1",
      runKind: "agent",
    });
    expect(receipt.evaluation.movesCount).toBe(1);
    expect(typeof receipt.evaluation.rankScore).toBe("number");
    expect(receipt.artifacts.validation?.passGrade).toBe(true);
    expect(receipt.artifacts.validation?.allRowsNa).toBe(false);
    expect(receipt.readinessDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("matches node:crypto SHA-256 over canonical JSON (including multibyte emoji)", () => {
    const receipt = evaluateMergeReadiness({
      item: makeItem(),
      artifacts: [
        ...passingArtifacts().slice(0, 3),
        makeArtifact({
          id: "art-4",
          seq: 4,
          kind: "validation",
          subject: `${PR_URL}@${HEAD_SHA}`,
          verdict: "pass",
          rows: [NA_ROW],
        }),
      ],
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });

    const { readinessDigest, ...withoutDigest } = receipt;
    const expected = createHash("sha256")
      .update(JSON.stringify(canonicalSort(withoutDigest)), "utf8")
      .digest("hex");
    expect(readinessDigest).toBe(expected);
  });

  it("reports PR #806/#809 scenario: needs_design_review missing design_review, implementation_review, and validation", () => {
    const receipt = evaluateMergeReadiness({
      item: makeItem({ status: "needs_design_review" }),
      artifacts: [makeArtifact({ id: "art-1", seq: 1, kind: "triage", verdict: "design" })],
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });

    expect(receipt.ok).toBe(false);
    const codes = receipt.missing.map((m) => m.code);
    expect(codes).toContain("status_not_ready");
    expect(codes).toContain("design_review_missing");
    expect(codes).toContain("implementation_review_missing");
    expect(codes).toContain("validation_missing");
    expect(codes).not.toContain("pr_not_linked");
    expect(codes).not.toContain("triage_missing");
  });

  it("reports pr_not_linked without misleading status_not_ready, plus incomplete triage details", () => {
    const receipt = evaluateMergeReadiness({
      item: makeItem({
        status: "needs_implement",
        pr: OTHER_PR_URL,
        scores: { goal: { v: 3 } },
        labels: [],
        moves: [],
        specRefs: [],
      }),
      artifacts: [],
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });

    expect(receipt.ok).toBe(false);
    const codes = receipt.missing.map((m) => m.code);
    expect(codes).not.toContain("status_not_ready");
    expect(codes).toEqual(
      expect.arrayContaining([
        "pr_not_linked",
        "triage_missing",
        "scores_incomplete",
        "goal_label_missing",
        "moves_or_gap_missing",
        "design_link_missing",
        "design_review_missing",
        "implementation_review_missing",
        "validation_missing",
      ])
    );
  });

  it("ignores triage note from a wrong subject when checking moves_or_gap and computes rankScore when omitted", () => {
    const artifacts = passingArtifacts();
    artifacts[0] = makeArtifact({
      id: "art-1",
      seq: 1,
      kind: "triage",
      subject: "work:other.item",
      verdict: "design",
      note: "Wrong item note must not satisfy moves_or_gap.",
    });
    const receipt = evaluateMergeReadiness({
      item: makeItem({ moves: [], rankScore: undefined }),
      artifacts,
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });

    expect(receipt.ok).toBe(false);
    expect(receipt.missing.map((m) => m.code)).toEqual(
      expect.arrayContaining(["triage_missing", "moves_or_gap_missing"])
    );
    expect(typeof receipt.evaluation.rankScore).toBe("number");
  });

  it("preserves explicit rankScore: null and honors facts.rankPolicy when omitted", () => {
    const customPolicy = {
      id: "goal-double",
      version: 1,
      requiredAxes: ["goal"],
      expr: {
        kind: "op" as const,
        op: "*" as const,
        left: { kind: "axis" as const, name: "goal" },
        right: { kind: "const" as const, value: 2 },
      },
    };
    const explicitNull = evaluateMergeReadiness({
      item: makeItem({ rankScore: null }),
      artifacts: passingArtifacts(),
      facts: {
        nodeId: NODE_ID,
        prUrl: PR_URL,
        headSha: HEAD_SHA,
        rankPolicy: customPolicy,
      },
    });
    expect(explicitNull.evaluation.rankScore).toBeNull();

    const customComputed = evaluateMergeReadiness({
      item: makeItem({ scores: { goal: { v: 4 } }, rankScore: undefined }),
      artifacts: passingArtifacts(),
      facts: {
        nodeId: NODE_ID,
        prUrl: PR_URL,
        headSha: HEAD_SHA,
        rankPolicy: customPolicy,
      },
    });
    expect(customComputed.evaluation.rankScore).toBe(8);
    expect(customComputed.missing.map((m) => m.code)).not.toContain(
      "scores_incomplete"
    );

    const missingCustomAxis = evaluateMergeReadiness({
      item: makeItem({ scores: { time: { v: 3 } }, rankScore: undefined }),
      artifacts: passingArtifacts(),
      facts: {
        nodeId: NODE_ID,
        prUrl: PR_URL,
        headSha: HEAD_SHA,
        rankPolicy: customPolicy,
      },
    });
    expect(missingCustomAxis.missing.map((m) => m.code)).toContain(
      "scores_incomplete"
    );
  });

  it("accepts a triage note as satisfying moves_or_gap when moves is empty", () => {
    const artifacts = passingArtifacts();
    artifacts[0] = makeArtifact({
      id: "art-1",
      seq: 1,
      kind: "triage",
      subject: "work:task.0300",
      verdict: "design",
      note: "No live KPI binding yet for this schema migration.",
    });
    const receipt = evaluateMergeReadiness({
      item: makeItem({ moves: [] }),
      artifacts,
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });

    expect(receipt.ok).toBe(true);
    expect(receipt.evaluation.movesCount).toBe(0);
  });

  it("refuses stale SHAs on implementation_review and validation", () => {
    const artifacts = passingArtifacts("task.0300", PR_URL, OLD_SHA);
    const receipt = evaluateMergeReadiness({
      item: makeItem(),
      artifacts,
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });

    expect(receipt.ok).toBe(false);
    const codes = receipt.missing.map((m) => m.code);
    expect(codes).toContain("implementation_review_stale_sha");
    expect(codes).toContain("validation_stale_sha");
  });

  it("lets a later request_changes override an earlier approve on the same PR", () => {
    const artifacts = [
      ...passingArtifacts(),
      makeArtifact({
        id: "art-5",
        seq: 5,
        kind: "implementation_review",
        subject: `${PR_URL}@${HEAD_SHA}`,
        verdict: "request_changes",
        author: "reviewer-2",
      }),
    ];
    const receipt = evaluateMergeReadiness({
      item: makeItem(),
      artifacts,
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });

    expect(receipt.ok).toBe(false);
    expect(receipt.missing.map((m) => m.code)).toContain("implementation_review_not_approved");
    expect(receipt.artifacts.implementation_review?.verdict).toBe("request_changes");
  });

  it("ignores reviews targeting a different PR URL on a multi-PR item", () => {
    const artifacts = passingArtifacts("task.0300", PR_URL, HEAD_SHA);
    artifacts.push(
      makeArtifact({
        id: "art-5",
        seq: 5,
        kind: "implementation_review",
        subject: `${OTHER_PR_URL}@${HEAD_SHA}`,
        verdict: "request_changes",
      })
    );
    const receipt = evaluateMergeReadiness({
      item: makeItem(),
      artifacts,
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });

    expect(receipt.ok).toBe(true);
    expect(receipt.artifacts.implementation_review?.verdict).toBe("approve");
  });

  it("refuses validation when seq <= approving implementation_review seq", () => {
    const artifacts = [
      makeArtifact({ id: "art-1", seq: 1, kind: "triage", verdict: "design" }),
      makeArtifact({
        id: "art-2",
        seq: 2,
        kind: "design_review",
        subject: `knowledge:contrib-design@${CONTRIB_HEAD}`,
        verdict: "approve",
      }),
      makeArtifact({
        id: "art-3",
        seq: 3,
        kind: "validation",
        subject: `${PR_URL}@${HEAD_SHA}`,
        verdict: "pass",
        rows: [PASS_ROW],
      }),
      makeArtifact({
        id: "art-4",
        seq: 4,
        kind: "implementation_review",
        subject: `${PR_URL}@${HEAD_SHA}`,
        verdict: "approve",
      }),
    ];
    const receipt = evaluateMergeReadiness({
      item: makeItem(),
      artifacts,
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });

    expect(receipt.ok).toBe(false);
    expect(receipt.missing.map((m) => m.code)).toContain("validation_predates_review");
  });

  it("computes allRowsNa accurately and refuses non-PASS-grade validation", () => {
    const allNaArtifacts = passingArtifacts();
    allNaArtifacts[3] = makeArtifact({
      id: "art-4",
      seq: 4,
      kind: "validation",
      subject: `${PR_URL}@${HEAD_SHA}`,
      verdict: "pass",
      rows: [NA_ROW, NA_ROW],
    });
    const allNaReceipt = evaluateMergeReadiness({
      item: makeItem(),
      artifacts: allNaArtifacts,
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });
    expect(allNaReceipt.ok).toBe(true);
    expect(allNaReceipt.artifacts.validation?.allRowsNa).toBe(true);

    const mixedArtifacts = passingArtifacts();
    mixedArtifacts[3] = makeArtifact({
      id: "art-4",
      seq: 4,
      kind: "validation",
      subject: `${PR_URL}@${HEAD_SHA}`,
      verdict: "pass",
      rows: [NA_ROW, PASS_ROW],
    });
    const mixedReceipt = evaluateMergeReadiness({
      item: makeItem(),
      artifacts: mixedArtifacts,
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });
    expect(mixedReceipt.artifacts.validation?.allRowsNa).toBe(false);

    const failArtifacts = passingArtifacts();
    failArtifacts[3] = makeArtifact({
      id: "art-4",
      seq: 4,
      kind: "validation",
      subject: `${PR_URL}@${HEAD_SHA}`,
      verdict: "pass",
      rows: [FAIL_ROW],
    });
    const failReceipt = evaluateMergeReadiness({
      item: makeItem(),
      artifacts: failArtifacts,
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });
    expect(failReceipt.ok).toBe(false);
    expect(failReceipt.artifacts.validation?.passGrade).toBe(false);
    expect(failReceipt.missing.map((m) => m.code)).toContain("validation_not_pass_grade");
  });

  it("allows secondary PR via externalRefs at needs_implement+ and refuses done/cancelled/earlier", () => {
    const item = makeItem({
      status: "needs_implement",
      pr: OTHER_PR_URL,
      externalRefs: [{ system: "github", kind: "pr", url: PR_URL }],
    });
    const okReceipt = evaluateMergeReadiness({
      item,
      artifacts: passingArtifacts(),
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });
    expect(okReceipt.ok).toBe(true);

    const doneReceipt = evaluateMergeReadiness({
      item: { ...item, status: "done" },
      artifacts: passingArtifacts(),
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });
    expect(doneReceipt.missing.map((m) => m.code)).toContain("status_not_ready");

    const designReceipt = evaluateMergeReadiness({
      item: { ...item, status: "needs_design_review" },
      artifacts: passingArtifacts(),
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });
    expect(designReceipt.missing.map((m) => m.code)).toContain("status_not_ready");
  });

  it("supports shared design inheritance from parentId only when specRefs atom exists on main and parent approved", () => {
    const childArtifacts = passingArtifacts().filter((a) => a.kind !== "design_review");
    const parentDesignReview = makeArtifact({
      id: "parent-dr-1",
      itemId: "story.0100",
      seq: 9,
      kind: "design_review",
      subject: `knowledge:contrib-shared@${CONTRIB_HEAD}`,
      verdict: "approve",
      author: "parent-reviewer",
    });

    const inherited = evaluateMergeReadiness({
      item: makeItem({ parentId: "story.0100" }),
      artifacts: childArtifacts,
      facts: {
        nodeId: NODE_ID,
        prUrl: PR_URL,
        headSha: HEAD_SHA,
        sharedDesign: {
          specAtomExistsOnMain: true,
          parentArtifacts: [parentDesignReview],
        },
      },
    });
    expect(inherited.ok).toBe(true);
    expect(inherited.artifacts.design_review?.id).toBe("parent-dr-1");
    expect(inherited.artifacts.design_review?.inheritedFromItemId).toBe("story.0100");

    const atomMissingOnMain = evaluateMergeReadiness({
      item: makeItem({ parentId: "story.0100" }),
      artifacts: childArtifacts,
      facts: {
        nodeId: NODE_ID,
        prUrl: PR_URL,
        headSha: HEAD_SHA,
        sharedDesign: {
          specAtomExistsOnMain: false,
          parentArtifacts: [parentDesignReview],
        },
      },
    });
    expect(atomMissingOnMain.ok).toBe(false);
    expect(atomMissingOnMain.missing.map((m) => m.code)).toContain("design_review_missing");

    const parentNotApproved = evaluateMergeReadiness({
      item: makeItem({ parentId: "story.0100" }),
      artifacts: childArtifacts,
      facts: {
        nodeId: NODE_ID,
        prUrl: PR_URL,
        headSha: HEAD_SHA,
        sharedDesign: {
          specAtomExistsOnMain: true,
          parentArtifacts: [{ ...parentDesignReview, verdict: "request_changes" }],
        },
      },
    });
    expect(parentNotApproved.ok).toBe(false);
    expect(parentNotApproved.missing.map((m) => m.code)).toContain("design_review_missing");

    const childRejected = evaluateMergeReadiness({
      item: makeItem({ parentId: "story.0100" }),
      artifacts: [
        ...childArtifacts,
        makeArtifact({
          id: "child-dr-1",
          itemId: "task.0300",
          seq: 10,
          kind: "design_review",
          subject: `knowledge:contrib-shared@${CONTRIB_HEAD}`,
          verdict: "request_changes",
        }),
      ],
      facts: {
        nodeId: NODE_ID,
        prUrl: PR_URL,
        headSha: HEAD_SHA,
        sharedDesign: {
          specAtomExistsOnMain: true,
          parentArtifacts: [parentDesignReview],
        },
      },
    });
    expect(childRejected.ok).toBe(false);
    expect(childRejected.missing.map((m) => m.code)).toContain("design_review_missing");
    expect(childRejected.artifacts.design_review?.inheritedFromItemId).toBeUndefined();
  });

  it("grandfathers legacy triage verdict 'implement' without design_link or design_review", () => {
    const artifacts = passingArtifacts().filter((a) => a.kind !== "design_review");
    artifacts[0] = makeArtifact({ id: "art-1", seq: 1, kind: "triage", verdict: "implement" });
    const receipt = evaluateMergeReadiness({
      item: makeItem({ specRefs: [] }),
      artifacts,
      facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
    });

    expect(receipt.ok).toBe(true);
    expect(receipt.missing).toEqual([]);
  });

  it("produces deterministic readinessDigest sensitive to verdict, author, and headSha", () => {
    const base = evaluateMergeReadiness({
      item: makeItem(),
      artifacts: passingArtifacts(),
      facts: {
        nodeId: NODE_ID,
        prUrl: PR_URL,
        headSha: HEAD_SHA,
        workAuthor: { actor: "author-a" },
      },
    });
    const repeat = evaluateMergeReadiness({
      item: makeItem(),
      artifacts: [...passingArtifacts()].reverse(),
      facts: {
        nodeId: NODE_ID,
        prUrl: PR_URL,
        headSha: HEAD_SHA,
        workAuthor: { actor: "author-a" },
      },
    });
    expect(repeat.readinessDigest).toBe(base.readinessDigest);

    const diffSha = evaluateMergeReadiness({
      item: makeItem(),
      artifacts: passingArtifacts(),
      facts: {
        nodeId: NODE_ID,
        prUrl: PR_URL,
        headSha: OLD_SHA,
        workAuthor: { actor: "author-a" },
      },
    });
    expect(diffSha.readinessDigest).not.toBe(base.readinessDigest);

    const diffAuthor = evaluateMergeReadiness({
      item: makeItem(),
      artifacts: passingArtifacts(),
      facts: {
        nodeId: NODE_ID,
        prUrl: PR_URL,
        headSha: HEAD_SHA,
        workAuthor: { actor: "author-b" },
      },
    });
    expect(diffAuthor.readinessDigest).not.toBe(base.readinessDigest);

    const { readinessDigest: _ignored, ...baseWithoutDigest } = base;
    const diffVerdictDigest = computeReadinessDigest({
      ...baseWithoutDigest,
      artifacts: {
        ...baseWithoutDigest.artifacts,
        implementation_review: {
          ...baseWithoutDigest.artifacts.implementation_review!,
          verdict: "request_changes",
        },
      },
    });
    expect(diffVerdictDigest).not.toBe(base.readinessDigest);
  });
});

describe("handleWorkItemMergeReadiness", () => {
  it("returns 400 invalid_input on malformed prUrl or headSha", async () => {
    const result = await handleWorkItemMergeReadiness(
      {
        nodeId: NODE_ID,
        items: { get: vi.fn() },
        artifacts: { list: vi.fn() },
      },
      "task.0300",
      { prUrl: "https://example.com/not-a-pr", headSha: "short" }
    );
    expect(result.status).toBe(400);
    expect(result.log.errorCode).toBe("invalid_input");
  });

  it("returns 404 when work item does not exist", async () => {
    const result = await handleWorkItemMergeReadiness(
      {
        nodeId: NODE_ID,
        items: { get: vi.fn().mockResolvedValue(null) },
        artifacts: { list: vi.fn() },
      },
      "task.9999",
      { prUrl: PR_URL, headSha: HEAD_SHA }
    );
    expect(result.status).toBe(404);
    expect(result.log.errorCode).toBe("not_found");
  });

  it("returns 503 when item or artifact store throws", async () => {
    const result = await handleWorkItemMergeReadiness(
      {
        nodeId: NODE_ID,
        items: { get: vi.fn().mockRejectedValue(new Error("db down")) },
        artifacts: { list: vi.fn() },
      },
      "task.0300",
      { prUrl: PR_URL, headSha: HEAD_SHA }
    );
    expect(result.status).toBe(503);
    expect(result.log.errorCode).toBe("merge_readiness_unavailable");
  });

  it("loads parent artifacts via shared design inheritance and degrades resolveWorkAuthor errors gracefully", async () => {
    const childArtifacts = passingArtifacts().filter((a) => a.kind !== "design_review");
    const parentArtifacts = [
      makeArtifact({
        id: "parent-dr",
        itemId: "story.0100",
        seq: 1,
        kind: "design_review",
        subject: `knowledge:contrib-shared@${CONTRIB_HEAD}`,
        verdict: "approve",
      }),
    ];
    const listMock = vi
      .fn()
      .mockResolvedValueOnce(childArtifacts)
      .mockResolvedValueOnce(parentArtifacts);
    const knowledgeExists = vi.fn().mockResolvedValue(true);

    const result = await handleWorkItemMergeReadiness(
      {
        nodeId: NODE_ID,
        items: { get: vi.fn().mockResolvedValue(makeItem({ parentId: "story.0100" })) },
        artifacts: { list: listMock },
        knowledgeExists,
        resolveWorkAuthor: vi.fn().mockRejectedValue(new Error("history offline")),
      },
      "task.0300",
      { prUrl: PR_URL, headSha: HEAD_SHA }
    );

    expect(result.status).toBe(200);
    expect(result.log.ok).toBe(true);
    expect(result.log.workAuthorDegraded).toBe(true);
    expect(knowledgeExists).toHaveBeenCalledWith("work-merge-readiness-gate");
    const body = MergeReadinessReceiptSchema.parse(result.body);
    expect(body.ok).toBe(true);
    expect(body.workAuthor).toBeNull();
    expect(body.artifacts.design_review?.inheritedFromItemId).toBe("story.0100");
  });

  it("B2: keeps triage/design_review from latest() and finds older PR-scoped review/validation via refs() + get() when >50 artifacts exist", async () => {
    const noiseNewest50 = Array.from({ length: ARTIFACTS_LIST_MAX }, (_, idx) =>
      makeArtifact({
        id: `noise-${ARTIFACTS_LIST_MAX - idx}`,
        seq: 100 - idx,
        kind: "implementation_review",
        subject: `${OTHER_PR_URL}@${OLD_SHA}`,
        verdict: "approve",
      })
    );
    const triage = makeArtifact({
      id: "art-1",
      seq: 1,
      kind: "triage",
      subject: "work:task.0300",
      verdict: "design",
    });
    const designReview = makeArtifact({
      id: "art-2",
      seq: 2,
      kind: "design_review",
      subject: `knowledge:contrib-design@${CONTRIB_HEAD}`,
      verdict: "approve",
    });
    const implReviewFull = makeArtifact({
      id: "art-3",
      seq: 3,
      kind: "implementation_review",
      subject: `${PR_URL}@${HEAD_SHA}`,
      verdict: "approve",
    });
    const validationFull = makeArtifact({
      id: "art-4",
      seq: 4,
      kind: "validation",
      subject: `${PR_URL}@${HEAD_SHA}`,
      verdict: "pass",
      rows: [PASS_ROW],
    });
    const { rows: _omitRows, ...validationRef } = validationFull;
    const refs = vi.fn().mockResolvedValue([validationRef, implReviewFull]);
    const get = vi.fn().mockImplementation(async (_itemId: string, artifactId: string) => {
      if (artifactId === "art-3") return implReviewFull;
      if (artifactId === "art-4") return validationFull;
      return null;
    });

    const result = await handleWorkItemMergeReadiness(
      {
        nodeId: NODE_ID,
        items: { get: vi.fn().mockResolvedValue(makeItem()) },
        artifacts: {
          list: vi.fn().mockResolvedValue(noiseNewest50),
          latest: vi.fn().mockResolvedValue([noiseNewest50[0]!, designReview, triage]),
          refs,
          get,
        },
      },
      "task.0300",
      { prUrl: PR_URL, headSha: HEAD_SHA }
    );

    expect(result.status).toBe(200);
    expect(refs).toHaveBeenCalledWith("task.0300", { before: 51, limit: ARTIFACTS_LIST_MAX });
    expect(get).toHaveBeenCalledWith("task.0300", "art-3");
    expect(get).toHaveBeenCalledWith("task.0300", "art-4");
    const body = MergeReadinessReceiptSchema.parse(result.body);
    expect(body.ok).toBe(true);
    expect(body.artifacts.triage?.id).toBe("art-1");
    expect(body.artifacts.design_review?.id).toBe("art-2");
    expect(body.artifacts.implementation_review?.id).toBe("art-3");
    expect(body.artifacts.validation?.passGrade).toBe(true);
  });

  it("B2: fails closed with 503 artifacts_truncated when >50 artifacts cannot be paged or exceed MAX_ARTIFACT_REF_PAGES", async () => {
    const noisePage = (startSeq: number) =>
      Array.from({ length: ARTIFACTS_LIST_MAX }, (_, idx) =>
        makeArtifact({
          id: `noise-${startSeq - idx}`,
          seq: startSeq - idx,
          kind: "implementation_review",
          subject: `${OTHER_PR_URL}@${OLD_SHA}`,
          verdict: "approve",
        })
      );

    const noPagingResult = await handleWorkItemMergeReadiness(
      {
        nodeId: NODE_ID,
        items: { get: vi.fn().mockResolvedValue(makeItem()) },
        artifacts: {
          list: vi.fn().mockResolvedValue(noisePage(100)),
          latest: vi.fn().mockResolvedValue([noisePage(100)[0]!]),
        },
      },
      "task.0300",
      { prUrl: PR_URL, headSha: HEAD_SHA }
    );
    expect(noPagingResult.status).toBe(503);
    expect(noPagingResult.log.errorCode).toBe("artifacts_truncated");

    const refs = vi.fn().mockImplementation(async (_id: string, opts: { before: number }) =>
      noisePage(opts.before - 1)
    );
    const cappedResult = await handleWorkItemMergeReadiness(
      {
        nodeId: NODE_ID,
        items: { get: vi.fn().mockResolvedValue(makeItem()) },
        artifacts: {
          list: vi.fn().mockResolvedValue(noisePage(1000)),
          latest: vi.fn().mockResolvedValue([noisePage(1000)[0]!]),
          refs,
          get: vi.fn(),
        },
      },
      "task.0300",
      { prUrl: PR_URL, headSha: HEAD_SHA }
    );
    expect(cappedResult.status).toBe(503);
    expect(cappedResult.log.errorCode).toBe("artifacts_truncated");
    expect(refs).toHaveBeenCalledTimes(MAX_ARTIFACT_REF_PAGES);
  });

  it("B2 & #6: uses latest(parentId) for shared design inheritance and caps knowledgeExists lookups", async () => {
    const childArtifacts = passingArtifacts().filter((a) => a.kind !== "design_review");
    const parentDesignReview = makeArtifact({
      id: "parent-dr",
      itemId: "story.0100",
      seq: 1,
      kind: "design_review",
      subject: `knowledge:contrib-shared@${CONTRIB_HEAD}`,
      verdict: "approve",
    });
    const latestMock = vi.fn().mockImplementation(async (id: string) =>
      id === "story.0100" ? [parentDesignReview] : childArtifacts
    );
    const knowledgeExists = vi.fn().mockResolvedValue(false);
    const manyRefs = Array.from({ length: MAX_SPEC_REF_LOOKUPS + 5 }, (_, i) => `knowledge:atom-${i}`);

    const cappedLookups = await handleWorkItemMergeReadiness(
      {
        nodeId: NODE_ID,
        items: { get: vi.fn().mockResolvedValue(makeItem({ parentId: "story.0100", specRefs: manyRefs })) },
        artifacts: { list: vi.fn().mockResolvedValue(childArtifacts), latest: latestMock },
        knowledgeExists,
      },
      "task.0300",
      { prUrl: PR_URL, headSha: HEAD_SHA }
    );
    expect(cappedLookups.status).toBe(200);
    expect(knowledgeExists).toHaveBeenCalledTimes(MAX_SPEC_REF_LOOKUPS);

    const parentViaLatest = await handleWorkItemMergeReadiness(
      {
        nodeId: NODE_ID,
        items: { get: vi.fn().mockResolvedValue(makeItem({ parentId: "story.0100" })) },
        artifacts: { list: vi.fn().mockResolvedValue(childArtifacts), latest: latestMock },
        knowledgeExists: vi.fn().mockResolvedValue(true),
      },
      "task.0300",
      { prUrl: PR_URL, headSha: HEAD_SHA }
    );
    expect(parentViaLatest.status).toBe(200);
    expect(latestMock).toHaveBeenCalledWith("story.0100");
    expect(MergeReadinessReceiptSchema.parse(parentViaLatest.body).ok).toBe(true);
  });
});
