// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/work-item-merge-readiness.route`
 * Purpose: Contract tests for GET /api/v1/work/items/[id]/merge-readiness through the real
 *   `wrapRouteHandlerWithLogging` + `createAgentToolAuthority.authorizeRoute` seam, plus parity
 *   between `_pre-train-seam.ts` and `packages/work-items/src/merge-readiness.ts`.
 * Scope: No DB or network I/O; only SQL tag, session lookup, and store ports are stubbed.
 * Invariants: 401 unauth, 403 policy_denied without `work_item:read`, 200 with `work_item:read`,
 *   400 invalid params, 404 missing item, 503 missing artifacts store, 200 ok/unmet, seam parity.
 * Side-effects: none
 */

import { CORE_TOOL_BUNDLE } from "@cogni/ai-tools";
import type { SessionUser } from "@cogni/node-shared";
import type { ScorecardRow, WorkItemArtifact } from "@cogni/work-items";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  type AgentAuthoritySql,
  createAgentToolAuthority,
} from "@/bootstrap/agent-authority";

const fake = vi.hoisted(() => ({
  sessionUser: null as SessionUser | null,
  container: undefined as unknown,
  roles: new Set<string>(),
}));

vi.mock("@/app/_lib/auth/session", () => ({
  getSessionUser: async () => fake.sessionUser,
}));
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => fake.container,
}));

import { evaluateMergeReadiness } from "../../../../../packages/work-items/src/merge-readiness";
import {
  evaluateMergeReadinessFallback,
  hasPackageMergeReadiness,
  MERGE_READINESS_CONTRACT_VERSION,
  MergeReadinessReceiptSchema,
} from "@/app/api/v1/work/items/[id]/merge-readiness/_pre-train-seam";
import { GET } from "@/app/api/v1/work/items/[id]/merge-readiness/route";

const NODE_ID = "b927a9dd-6132-4fc9-a51e-e3cee2568e3c";
const PR_URL = "https://github.com/cogni-dao/node-template/pull/806";
const HEAD_SHA = "a".repeat(40);
const CONTRIB_HEAD = "c".repeat(40);
const AGENT_ID = "merge-gate-svc";

const FULL_SCORES = {
  goal: { v: 3 },
  time: { v: 3 },
  unblocks: { v: 2 },
  ease: { v: 3 },
  confidence: { v: 3 },
  agent: { v: 3 },
};

const PASS_ROW: ScorecardRow = {
  tweak: "Receipt reports ok",
  human: "🟢",
  ai: "🟢",
  loki: "🟢",
  trace: "—",
  overall: "🟢 PASS",
};

const NA_ROW: ScorecardRow = {
  tweak: "No UI surface",
  human: "—",
  ai: "—",
  loki: "—",
  trace: "—",
  overall: "⚪ N/A",
};

function makeSql(): AgentAuthoritySql {
  const tag = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    if (text.includes("FROM agent_roles")) {
      return fake.roles.has(`${values[0]}|${values[1]}`) ? [{ ok: 1 }] : [];
    }
    return [];
  }) as unknown as AgentAuthoritySql;
  (tag as unknown as { begin: unknown }).begin = async (fn: (t: unknown) => Promise<unknown>) =>
    fn(tag);
  return tag;
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() };
const getItem = vi.fn();
const listArtifacts = vi.fn();
const latestArtifacts = vi.fn();
const getHistoryPage = vi.fn();
const getKnowledge = vi.fn();

const passingItem = {
  id: "task.0300",
  status: "needs_merge" as const,
  revision: 5,
  pr: PR_URL,
  externalRefs: [],
  labels: ["goal:prod-deploys-land"],
  scores: FULL_SCORES,
  moves: [{ metricId: "deploy-first-try-7d", direction: "up", baselineObservationId: "obs-1" }],
  specRefs: ["knowledge:work-merge-readiness-gate"],
};

const passingArtifacts: WorkItemArtifact[] = [
  {
    id: "art-1",
    itemId: "task.0300",
    seq: 1,
    itemRevision: 1,
    kind: "triage",
    subject: "work:task.0300",
    verdict: "design",
    author: "triage-bot",
    createdAt: "2026-12-24T10:00:00.000Z",
  },
  {
    id: "art-2",
    itemId: "task.0300",
    seq: 2,
    itemRevision: 2,
    kind: "design_review",
    subject: `knowledge:contrib-design@${CONTRIB_HEAD}`,
    verdict: "approve",
    author: "design-rev",
    createdAt: "2026-12-24T10:05:00.000Z",
  },
  {
    id: "art-3",
    itemId: "task.0300",
    seq: 3,
    itemRevision: 3,
    kind: "implementation_review",
    subject: `${PR_URL}@${HEAD_SHA}`,
    verdict: "approve",
    author: "impl-rev",
    createdAt: "2026-12-24T10:10:00.000Z",
  },
  {
    id: "art-4",
    itemId: "task.0300",
    seq: 4,
    itemRevision: 4,
    kind: "validation",
    subject: `${PR_URL}@${HEAD_SHA}`,
    verdict: "pass",
    rows: [PASS_ROW],
    author: "validator",
    createdAt: "2026-12-24T10:15:00.000Z",
  },
];

function makeReq(query = `prUrl=${encodeURIComponent(PR_URL)}&headSha=${HEAD_SHA}`): NextRequest {
  return new NextRequest(
    `https://node-template-test.cognidao.org/api/v1/work/items/task.0300/merge-readiness${query ? `?${query}` : ""}`
  );
}

const params = (id = "task.0300") => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  log.child.mockReturnValue(log);
  fake.roles = new Set([`${AGENT_ID}|work_item:read`]);
  fake.sessionUser = {
    id: AGENT_ID,
    walletAddress: null,
    displayName: null,
    avatarColor: null,
    via: "bearer",
  };
  getItem.mockResolvedValue(passingItem);
  listArtifacts.mockResolvedValue(passingArtifacts);
  latestArtifacts.mockResolvedValue(passingArtifacts);
  getHistoryPage.mockResolvedValue({
    entries: [
      {
        actor: "later-editor",
        actorKind: "internal",
        diff: { status: { before: "needs_validation", after: "needs_merge", truncated: false } },
      },
      {
        actor: "submitter-author",
        actorKind: "internal",
        run: { id: "run-42", kind: "agent" },
        diff: {
          status: {
            before: "needs_implement",
            after: "needs_implementation_review",
            truncated: false,
          },
        },
      },
    ],
    nextCursor: null,
  });
  getKnowledge.mockResolvedValue({ id: "work-merge-readiness-gate" });
  fake.container = {
    nodeId: NODE_ID,
    log,
    config: { unhandledErrorPolicy: "respond_500" },
    clock: { now: () => "2026-12-24T12:00:00.000Z" },
    agentAuthority: createAgentToolAuthority({
      sql: makeSql(),
      nodeAdmin: { check: async () => ({ ok: false, errorCode: "authz_denied" }) },
      log: log as never,
      toolBundle: CORE_TOOL_BUNDLE as never,
    }),
    doltgresWorkItems: { get: getItem, historyPage: getHistoryPage },
    workItemArtifacts: { artifacts: { list: listArtifacts, latest: latestArtifacts } },
    knowledgeStorePort: { getKnowledge },
  };
});

describe("GET /api/v1/work/items/[id]/merge-readiness", () => {
  it("returns 401 when unauthenticated", async () => {
    fake.sessionUser = null;
    const res = await GET(makeReq(), params());
    expect(res.status).toBe(401);
    expect(getItem).not.toHaveBeenCalled();
  });

  it("returns 403 policy_denied for bearer without work_item:read grant", async () => {
    fake.roles.clear();
    const res = await GET(makeReq(), params());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "policy_denied", code: "policy_denied" });
    expect(getItem).not.toHaveBeenCalled();
  });

  it("returns 400 invalid_input for bad prUrl or headSha", async () => {
    const res = await GET(makeReq("prUrl=https://example.com/bad&headSha=xyz"), params());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errorCode: "invalid_input" });
    expect(getItem).not.toHaveBeenCalled();
  });

  it("returns 404 when work item is not found", async () => {
    getItem.mockResolvedValue(null);
    const res = await GET(makeReq(), params("task.9999"));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ errorCode: "not_found" });
  });

  it("returns 503 when artifact store is unconfigured", async () => {
    (fake.container as { workItemArtifacts: unknown }).workItemArtifacts = undefined;
    const res = await GET(makeReq(), params());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ errorCode: "merge_readiness_unavailable" });
  });

  it("returns 200 ok: true with work_item:read grant and resolves workAuthor from needs_implement -> needs_implementation_review across pages", async () => {
    getHistoryPage
      .mockResolvedValueOnce({
        entries: [
          {
            actor: "later-editor",
            actorKind: "internal",
            diff: { status: { before: "needs_validation", after: "needs_merge", truncated: false } },
          },
        ],
        nextCursor: "commit-page-1",
      })
      .mockResolvedValueOnce({
        entries: [
          {
            actor: "submitter-author",
            actorKind: "internal",
            run: { id: "run-42", kind: "agent" },
            diff: {
              status: {
                before: "needs_implement",
                after: "needs_implementation_review",
                truncated: false,
              },
            },
          },
          {
            actor: "creator-not-author",
            actorKind: "human",
            diff: { status: { before: null, after: "needs_triage", truncated: false } },
          },
        ],
        nextCursor: null,
      });

    const res = await GET(makeReq(), params());
    expect(res.status).toBe(200);
    expect(getHistoryPage).toHaveBeenCalledTimes(2);
    const body = MergeReadinessReceiptSchema.parse(await res.json());
    expect(body.contractVersion).toBe(MERGE_READINESS_CONTRACT_VERSION);
    expect(body.ok).toBe(true);
    expect(body.missing).toEqual([]);
    expect(body.workAuthor).toEqual({
      actor: "submitter-author",
      actorKind: "internal",
      runId: "run-42",
      runKind: "agent",
    });
  });

  it("B1: returns workAuthor: null with workAuthorDegraded when historyPage hits page cap, and null without degradation when complete history lacks transition", async () => {
    let pageNum = 0;
    getHistoryPage.mockImplementation(async () => ({
      entries: [
        {
          actor: `editor-${pageNum}`,
          actorKind: "internal",
          diff: { labels: { before: [], after: [`l-${pageNum}`], truncated: false } },
        },
      ],
      nextCursor: `cursor-${++pageNum}`,
    }));

    const cappedRes = await GET(makeReq(), params());
    expect(cappedRes.status).toBe(200);
    expect(getHistoryPage).toHaveBeenCalledTimes(10);
    const cappedBody = MergeReadinessReceiptSchema.parse(await cappedRes.json());
    expect(cappedBody.workAuthor).toBeNull();
    expect(
      log.info.mock.calls.some(
        ([entry]) =>
          (entry as Record<string, unknown>)?.event === "work.items.merge_readiness_read" &&
          (entry as Record<string, unknown>)?.workAuthorDegraded === true
      )
    ).toBe(true);

    log.info.mockClear();
    getHistoryPage.mockReset();
    getHistoryPage.mockResolvedValue({
      entries: [
        {
          actor: "creator-only",
          actorKind: "human",
          diff: { status: { before: null, after: "needs_triage", truncated: false } },
        },
      ],
      nextCursor: null,
    });
    const completeRes = await GET(makeReq(), params());
    const completeBody = MergeReadinessReceiptSchema.parse(await completeRes.json());
    expect(completeBody.workAuthor).toBeNull();
    expect(
      log.info.mock.calls.some(
        ([entry]) =>
          (entry as Record<string, unknown>)?.event === "work.items.merge_readiness_read" &&
          (entry as Record<string, unknown>)?.workAuthorDegraded === true
      )
    ).toBe(false);
  });

  it("returns 200 ok: false with missing codes when PR is at needs_design_review", async () => {
    getItem.mockResolvedValue({ ...passingItem, status: "needs_design_review" });
    listArtifacts.mockResolvedValue([passingArtifacts[0]!]);
    latestArtifacts.mockResolvedValue([passingArtifacts[0]!]);
    const res = await GET(makeReq(), params());
    expect(res.status).toBe(200);
    const body = MergeReadinessReceiptSchema.parse(await res.json());
    expect(body.ok).toBe(false);
    expect(body.missing.map((m) => m.code)).toEqual([
      "status_not_ready",
      "design_review_missing",
      "implementation_review_missing",
      "validation_missing",
    ]);
  });

  it("pre-train seam matches packages/work-items/src/merge-readiness.ts byte-for-byte across all core branches", () => {
    // When this flips true after adopting work-items-v0.36.0, delete _pre-train-seam.ts.
    expect(hasPackageMergeReadiness()).toBe(false);

    const otherPr = "https://github.com/cogni-dao/node-template/pull/809";
    const oldSha = "b".repeat(40);
    const scenarios = [
      // Primary PR happy path
      {
        item: passingItem,
        artifacts: passingArtifacts,
        facts: {
          nodeId: NODE_ID,
          prUrl: PR_URL,
          headSha: HEAD_SHA,
          workAuthor: { actor: "author-1", actorKind: "internal" },
        },
      },
      // PR #806/#809 missing triage fields & reviews
      {
        item: { ...passingItem, status: "needs_design_review" as const, labels: [], moves: [] },
        artifacts: [passingArtifacts[0]!],
        facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
      },
      // Unlinked PR (no misleading status_not_ready)
      {
        item: { ...passingItem, status: "needs_implement" as const, pr: otherPr },
        artifacts: passingArtifacts,
        facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
      },
      // Secondary PR via externalRefs at needs_implement
      {
        item: {
          ...passingItem,
          status: "needs_implement" as const,
          pr: otherPr,
          externalRefs: [{ system: "github", kind: "pr", url: PR_URL }],
        },
        artifacts: passingArtifacts,
        facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
      },
      // request_changes overrides earlier approve
      {
        item: passingItem,
        artifacts: [
          ...passingArtifacts,
          { ...passingArtifacts[2]!, id: "art-5", seq: 5, verdict: "request_changes" },
        ],
        facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
      },
      // Stale SHA on review and validation
      {
        item: passingItem,
        artifacts: [
          passingArtifacts[0]!,
          passingArtifacts[1]!,
          { ...passingArtifacts[2]!, subject: `${PR_URL}@${oldSha}` },
          { ...passingArtifacts[3]!, subject: `${PR_URL}@${oldSha}` },
        ],
        facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
      },
      // validation_predates_review (seq <= review.seq)
      {
        item: passingItem,
        artifacts: [
          passingArtifacts[0]!,
          passingArtifacts[1]!,
          { ...passingArtifacts[3]!, seq: 3 },
          { ...passingArtifacts[2]!, seq: 4 },
        ],
        facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
      },
      // Legacy triage verdict 'implement'
      {
        item: { ...passingItem, specRefs: [], rankScore: null },
        artifacts: [
          { ...passingArtifacts[0]!, verdict: "implement" },
          passingArtifacts[2]!,
          passingArtifacts[3]!,
        ],
        facts: { nodeId: NODE_ID, prUrl: PR_URL, headSha: HEAD_SHA },
      },
      // Shared design inheritance + all N/A validation row
      {
        item: { ...passingItem, parentId: "story.0100" },
        artifacts: [
          passingArtifacts[0]!,
          passingArtifacts[2]!,
          { ...passingArtifacts[3]!, rows: [NA_ROW] },
        ],
        facts: {
          nodeId: NODE_ID,
          prUrl: PR_URL,
          headSha: HEAD_SHA,
          sharedDesign: {
            specAtomExistsOnMain: true,
            parentArtifacts: [{ ...passingArtifacts[1]!, itemId: "story.0100" }],
          },
        },
      },
    ];

    for (const scenario of scenarios) {
      expect(evaluateMergeReadinessFallback(scenario)).toEqual(evaluateMergeReadiness(scenario));
    }
  });
});
