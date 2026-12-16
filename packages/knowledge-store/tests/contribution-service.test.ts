// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/tests/contribution-service`
 * Purpose: Unit coverage for contribution service ownership gates and edit-batch forwarding.
 * Scope: Pure service tests with a fake contribution port. Does not call Doltgres or HTTP.
 * Invariants: APPEND_AUTHORITY_IS_THE_DOOR (bug.0019), CONTRIBUTION_OWNER_CAN_CLOSE.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-contribution-flow, packages/knowledge-store/src/service/contribution-service.ts
 * @internal
 */

import { describe, expect, it } from "vitest";

import type {
  ContributionCommitRecord,
  ContributionRecord,
  KnowledgeContributionEdit,
  Principal,
} from "../src/domain/contribution-schemas.js";
import { KnowledgeGateError, shapeGate } from "../src/domain/gates/index.js";
import { CitationTypeSchema, describeCitation } from "../src/domain/schemas.js";
import {
  type NodeAdminAuthority,
  NodeAdminRequiredError,
} from "../src/domain/node-admin.js";
import {
  ContributionForbiddenError,
  ContributionConflictError,
  ContributionStateError,
  type CreateEdoDecisionInput,
  type CreateEdoHypothesisInput,
  type CreateEdoOutcomeInput,
  type KnowledgeContributionPort
} from "../src/port/contribution.port.js";
import {
  type ContributionServiceDeps,
  createContributionService,
  defaultCanMergeKnowledge,
} from "../src/service/contribution-service.js";

const agent: Principal = {
  id: "agent-1",
  kind: "agent",
  name: "agent-one",
};

const adminUser: Principal = {
  id: "user-1",
  kind: "user",
  role: "admin",
};

const allowAdmin: NodeAdminAuthority = { check: async () => ({ ok: true }) };
const denyAdmin: NodeAdminAuthority = {
  check: async () => ({ ok: false, errorCode: "authz_denied" }),
};
// A node with no real authority passes this explicit fail-closed one (task.5508).
const noAdminAuthority: NodeAdminAuthority = {
  check: async () => ({
    ok: false,
    errorCode: "authz_unavailable",
    reason: "no_node_admin_authority",
  }),
};

function contribution(
  overrides: Partial<ContributionRecord> = {}
): ContributionRecord {
  return {
    contributionId: "contrib-agent-1-abc123",
    branch: "contrib/agent-1-abc123",
    baseCommit: "base123",
    headCommit: "abc123",
    commitCount: 1,
    state: "open",
    principalKind: "agent",
    principalId: "agent-1",
    message: "edit row",
    mergedCommit: null,
    closedReason: null,
    idempotencyKey: null,
    createdAt: "2026-05-19T00:00:00.000Z",
    resolvedAt: null,
    resolvedBy: null,
    ...overrides,
  };
}

class FakeContributionPort implements KnowledgeContributionPort {
  records: ContributionRecord[] = [];
  commits: ContributionCommitRecord[] = [];
  /**
   * Simulated "main branch" entry ids — the EDO atomic-batch port methods on
   * the real Doltgres adapter open a `contrib/*` branch and apply rows there;
   * main stays untouched. The fake records everything that lands on the
   * branch into `branchWrites[contributionId]` and DOES NOT touch
   * `mainEntryIds` until a hypothetical merge step. Tests assert the
   * EDO_BEARER_VIA_CONTRIB_BRANCH invariant by checking this list stays empty.
   */
  mainEntryIds = new Set<string>();
  branchWrites = new Map<
    string,
    Array<{ kind: "entry" | "citation"; id: string; branch: string }>
  >();
  lastCreate: Parameters<KnowledgeContributionPort["create"]>[0] | null = null;
  lastAppend: Parameters<KnowledgeContributionPort["appendCommit"]>[0] | null =
    null;
  lastClose: Parameters<KnowledgeContributionPort["close"]>[0] | null = null;
  lastEdoHypothesis: CreateEdoHypothesisInput | null = null;
  lastEdoDecision: CreateEdoDecisionInput | null = null;
  lastEdoOutcome: CreateEdoOutcomeInput | null = null;

  async create(
    input: Parameters<KnowledgeContributionPort["create"]>[0]
  ): Promise<ContributionRecord> {
    this.lastCreate = input;
    const record = contribution({
      principalKind: input.principal.kind,
      principalId: input.principal.id,
      commitCount: input.edits?.length ? 1 : 0,
    });
    this.records.push(record);
    return record;
  }

  private nextEdoContribution(principal: Principal): {
    contributionId: string;
    branch: string;
  } {
    const slug = (principal.name ?? principal.id).toLowerCase();
    const sid = String(this.records.length + 1).padStart(6, "0");
    return {
      contributionId: `contrib-${slug}-${sid}`,
      branch: `contrib/${slug}-${sid}`,
    };
  }

  async createEdoHypothesis(
    input: CreateEdoHypothesisInput
  ): Promise<ContributionRecord> {
    this.lastEdoHypothesis = input;
    const { contributionId, branch } = this.nextEdoContribution(
      input.principal
    );
    const writes: Array<{
      kind: "entry" | "citation";
      id: string;
      branch: string;
    }> = [{ kind: "entry", id: input.entry.id, branch }];
    for (const evidenceId of input.evidenceForIds ?? []) {
      writes.push({
        kind: "citation",
        id: `${input.entry.id}->${evidenceId}:evidence_for`,
        branch,
      });
    }
    this.branchWrites.set(contributionId, writes);
    const record = contribution({
      contributionId,
      branch,
      principalKind: input.principal.kind,
      principalId: input.principal.id,
      commitCount: 1,
      idempotencyKey: input.idempotencyKey ?? null,
      message: input.message,
    });
    this.records.push(record);
    return record;
  }

  async createEdoDecision(
    input: CreateEdoDecisionInput
  ): Promise<ContributionRecord> {
    this.lastEdoDecision = input;
    const { contributionId, branch } = this.nextEdoContribution(
      input.principal
    );
    this.branchWrites.set(contributionId, [
      { kind: "entry", id: input.entry.id, branch },
      {
        kind: "citation",
        id: `${input.entry.id}->${input.derivesFromHypothesisId}:derives_from`,
        branch,
      },
    ]);
    const record = contribution({
      contributionId,
      branch,
      principalKind: input.principal.kind,
      principalId: input.principal.id,
      commitCount: 1,
      idempotencyKey: input.idempotencyKey ?? null,
      message: input.message,
    });
    this.records.push(record);
    return record;
  }

  async createEdoOutcome(
    input: CreateEdoOutcomeInput
  ): Promise<ContributionRecord> {
    this.lastEdoOutcome = input;
    const { contributionId, branch } = this.nextEdoContribution(
      input.principal
    );
    this.branchWrites.set(contributionId, [
      { kind: "entry", id: input.entry.id, branch },
      {
        kind: "citation",
        id: `${input.entry.id}->${input.hypothesisId}:${input.edge}`,
        branch,
      },
    ]);
    const record = contribution({
      contributionId,
      branch,
      principalKind: input.principal.kind,
      principalId: input.principal.id,
      commitCount: 1,
      idempotencyKey: input.idempotencyKey ?? null,
      message: input.message,
    });
    this.records.push(record);
    return record;
  }

  async findOpenForPrincipal(
    principalId: string
  ): Promise<ContributionRecord | null> {
    return (
      this.records.find(
        (r) => r.state === "open" && r.principalId === principalId
      ) ?? null
    );
  }

  private appendEdoToExisting(
    contributionId: string,
    writes: Array<{ kind: "entry" | "citation"; id: string }>
  ): ContributionRecord {
    const idx = this.records.findIndex(
      (r) => r.contributionId === contributionId
    );
    if (idx < 0) {
      throw new Error(`contribution ${contributionId} not found`);
    }
    const rec = this.records[idx];
    if (!rec) {
      throw new Error(`contribution ${contributionId} not found`);
    }
    if (rec.state !== "open") {
      throw new Error(`contribution ${contributionId} is ${rec.state}`);
    }
    const branch = rec.branch;
    const existing = this.branchWrites.get(contributionId) ?? [];
    this.branchWrites.set(contributionId, [
      ...existing,
      ...writes.map((w) => ({ ...w, branch })),
    ]);
    const updated: ContributionRecord = {
      ...rec,
      commitCount: rec.commitCount + 1,
      headCommit: `append-${rec.commitCount + 1}`,
    };
    this.records[idx] = updated;
    return updated;
  }

  async appendEdoHypothesis(
    input: CreateEdoHypothesisInput & { contributionId: string }
  ): Promise<ContributionRecord> {
    this.lastEdoHypothesis = input;
    const writes: Array<{ kind: "entry" | "citation"; id: string }> = [
      { kind: "entry", id: input.entry.id },
    ];
    for (const evidenceId of input.evidenceForIds ?? []) {
      writes.push({
        kind: "citation",
        id: `${input.entry.id}->${evidenceId}:evidence_for`,
      });
    }
    return this.appendEdoToExisting(input.contributionId, writes);
  }

  async appendEdoDecision(
    input: CreateEdoDecisionInput & { contributionId: string }
  ): Promise<ContributionRecord> {
    this.lastEdoDecision = input;
    return this.appendEdoToExisting(input.contributionId, [
      { kind: "entry", id: input.entry.id },
      {
        kind: "citation",
        id: `${input.entry.id}->${input.derivesFromHypothesisId}:derives_from`,
      },
    ]);
  }

  async appendEdoOutcome(
    input: CreateEdoOutcomeInput & { contributionId: string }
  ): Promise<ContributionRecord> {
    this.lastEdoOutcome = input;
    return this.appendEdoToExisting(input.contributionId, [
      { kind: "entry", id: input.entry.id },
      {
        kind: "citation",
        id: `${input.entry.id}->${input.hypothesisId}:${input.edge}`,
      },
    ]);
  }

  async appendCommit(
    input: Parameters<KnowledgeContributionPort["appendCommit"]>[0]
  ): Promise<ContributionCommitRecord> {
    this.lastAppend = input;
    const commit: ContributionCommitRecord = {
      contributionId: input.contributionId,
      seq: 2,
      commitHash: "append123",
      principalKind: input.principal.kind,
      principalId: input.principal.id,
      authSource: input.principal.kind === "agent" ? "bearer" : "session",
      message: input.message,
      editCount: input.edits.length,
      sourceRef: `contribution:${input.contributionId}:2`,
      createdAt: "2026-05-19T00:00:00.000Z",
    };
    this.commits.push(commit);
    return commit;
  }

  async list(input: {
    state: ContributionRecord["state"] | "all";
    principalId?: string;
    limit: number;
  }): Promise<ContributionRecord[]> {
    return this.records
      .filter((record) => input.state === "all" || record.state === input.state)
      .filter(
        (record) =>
          !input.principalId || record.principalId === input.principalId
      )
      .slice(0, input.limit);
  }

  async getById(contributionId: string): Promise<ContributionRecord | null> {
    return (
      this.records.find((record) => record.contributionId === contributionId) ??
      null
    );
  }

  async diff() {
    return [];
  }

  citationDiff: Awaited<ReturnType<KnowledgeContributionPort["diffCitations"]>> =
    [];
  async diffCitations() {
    return this.citationDiff;
  }

  touched: Awaited<ReturnType<KnowledgeContributionPort["touchedIds"]>> = {
    headCommit: "head123",
    knowledgeIds: [],
    citations: [],
  };

  async touchedIds() {
    return this.touched;
  }

  async listCommits(): Promise<ContributionCommitRecord[]> {
    return this.commits;
  }

  lastMerge: Parameters<KnowledgeContributionPort["merge"]>[0] | null = null;

  async merge(
    input: Parameters<KnowledgeContributionPort["merge"]>[0]
  ): Promise<{ commitHash: string }> {
    this.lastMerge = input;
    return { commitHash: "merge123" };
  }

  async close(
    input: Parameters<KnowledgeContributionPort["close"]>[0]
  ): Promise<void> {
    this.lastClose = input;
  }
}

describe("createContributionService", () => {
  it("returns the port's citation edges for review (CITATION_DIFF_FOR_REVIEW)", async () => {
    const port = new FakeContributionPort();
    port.citationDiff = [
      {
        changeType: "added",
        citingId: "a-entry",
        citedId: "b-entry",
        citationType: "supports",
        context: null,
        label: "supports",
        tone: "positive",
      },
    ];
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });

    await expect(service.diffCitations("contrib-1")).resolves.toEqual(
      port.citationDiff
    );
  });

  it("runs configured gates on create insert/update edits and rejects bad slugs", async () => {
    const port = new FakeContributionPort();
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
      gates: [shapeGate],
    });
    const edit: KnowledgeContributionEdit = {
      op: "insert",
      entry: {
        id: "BAD--double-dash",
        domain: "meta",
        title: "Should reject before reaching port",
        content: "x",
      },
    };
    await expect(
      service.create({
        principal: agent,
        body: { message: "gate test", edits: [edit] },
      })
    ).rejects.toBeInstanceOf(KnowledgeGateError);
    expect(port.lastCreate).toBeNull();
  });

  it("lets an admin session merge an agent-authored contribution (cross-principal is allowed, bug.5120)", async () => {
    // The merge gate keys on the ACTING principal being a cookie-session user,
    // never on matching the branch author. An admin merging an agent's branch
    // is the normal inbox flow — it must not be the silent-failure cause.
    const port = new FakeContributionPort();
    port.records = [
      contribution({ principalKind: "agent", principalId: "agent-1" }),
    ];
    const service = createContributionService({
      port,
      canMergeKnowledge: defaultCanMergeKnowledge,
      rateLimit: { maxOpenPerPrincipal: 5 },
      gates: [shapeGate],
      nodeAdmin: allowAdmin,
    });

    const result = await service.merge({
      principal: adminUser,
      contributionId: "contrib-agent-1-abc123",
    });

    expect(result.commitHash).toBe("merge123");
    expect(port.lastMerge?.contributionId).toBe("contrib-agent-1-abc123");
    expect(port.lastMerge?.principal).toEqual(adminUser);
  });

  it("forbids a bearer/agent principal from merging (no silent no-op)", async () => {
    const port = new FakeContributionPort();
    port.records = [contribution()];
    const service = createContributionService({
      port,
      canMergeKnowledge: defaultCanMergeKnowledge,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
      gates: [shapeGate],
    });

    await expect(
      service.merge({
        principal: agent,
        contributionId: "contrib-agent-1-abc123",
      })
    ).rejects.toBeInstanceOf(ContributionForbiddenError);
    expect(port.lastMerge).toBeNull();
  });

  it("passes sanitized (trimmed) entries through to the port on append", async () => {
    const port = new FakeContributionPort();
    port.records = [contribution()];
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
      gates: [shapeGate],
    });
    const edit: KnowledgeContributionEdit = {
      op: "insert",
      entry: {
        id: "valid-slug",
        domain: "meta",
        title: "  Whitespace trimmed  ",
        content: "x",
      },
    };
    await service.appendCommit({
      principal: agent,
      contributionId: "contrib-agent-1-abc123",
      body: { message: "sanitize test", edits: [edit] },
    });
    const forwarded = port.lastAppend?.edits[0];
    expect(forwarded?.op).toBe("insert");
    if (forwarded?.op === "insert") {
      expect(forwarded.entry.title).toBe("Whitespace trimmed");
    }
  });

  it("forwards delete edits without running gates against them", async () => {
    const port = new FakeContributionPort();
    port.records = [contribution()];
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
      gates: [shapeGate],
    });
    const edit: KnowledgeContributionEdit = {
      op: "delete",
      targetRowId: "operator:knowledge:stale",
      reason: "superseded",
    };
    await service.appendCommit({
      principal: agent,
      contributionId: "contrib-agent-1-abc123",
      body: { message: "delete test", edits: [edit] },
    });
    expect(port.lastAppend?.edits).toEqual([edit]);
  });

  it("forwards typed edits on create so adapters can apply branch-local changes", async () => {
    const port = new FakeContributionPort();
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });
    const edit: KnowledgeContributionEdit = {
      op: "update",
      targetRowId: "operator:knowledge:home-page",
      entry: {
        domain: "meta",
        title: "Knowledge home page",
        content: "<html><body>updated</body></html>",
        tags: ["html"],
      },
    };

    await service.create({
      principal: agent,
      body: { message: "edit existing artifact", edits: [edit] },
    });

    expect(port.lastCreate?.edits?.[0]).toEqual(edit);
  });

  it("allows a bearer principal to append commits to its own open contribution", async () => {
    const port = new FakeContributionPort();
    port.records = [contribution()];
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });
    const edit: KnowledgeContributionEdit = {
      op: "delete",
      targetRowId: "operator:knowledge:stale",
      reason: "superseded by contribution branch revision",
    };

    await service.appendCommit({
      principal: agent,
      contributionId: "contrib-agent-1-abc123",
      body: { message: "delete stale row", edits: [edit] },
    });

    expect(port.lastAppend?.contributionId).toBe("contrib-agent-1-abc123");
    expect(port.lastAppend?.edits).toEqual([edit]);
  });

  it("appends to a contribution another principal opened (identity churn is not a lockout; bug.0019)", async () => {
    const port = new FakeContributionPort();
    // Opened under an old principal of the same actor; the caller is a new one.
    port.records = [contribution({ principalId: "agent-old" })];
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });
    const edit: KnowledgeContributionEdit = {
      op: "delete",
      targetRowId: "operator:knowledge:stale",
      reason: "carry on from the old principal's inbox",
    };

    await service.appendCommit({
      principal: agent,
      contributionId: "contrib-agent-1-abc123",
      body: { message: "continue", edits: [edit] },
    });

    expect(port.lastAppend?.principal).toEqual(agent);
    expect(port.lastAppend?.edits).toEqual([edit]);
  });

  it("still refuses to append to a contribution that is not open", async () => {
    const port = new FakeContributionPort();
    port.records = [contribution({ state: "merged" })];
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });

    await expect(
      service.appendCommit({
        principal: agent,
        contributionId: "contrib-agent-1-abc123",
        body: {
          message: "too late",
          edits: [{ op: "delete", targetRowId: "operator:knowledge:stale", reason: "too late" }],
        },
      })
    ).rejects.toBeInstanceOf(ContributionStateError);
    expect(port.lastAppend).toBeNull();
  });

  it("allows a bearer principal to close its own open contribution", async () => {
    const port = new FakeContributionPort();
    port.records = [contribution()];
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });

    await service.close({
      principal: agent,
      contributionId: "contrib-agent-1-abc123",
      reason: "superseded by a better edit",
    });

    expect(port.lastClose?.contributionId).toBe("contrib-agent-1-abc123");
    expect(port.lastClose?.principal).toEqual(agent);
  });

  it("a session and a bearer on the same user id own the same inbox", async () => {
    const port = new FakeContributionPort();
    port.records = [contribution({ principalKind: "agent", principalId: "user-7" })];
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });
    await service.close({
      principal: { id: "user-7", kind: "user" },
      contributionId: "contrib-agent-1-abc123",
      reason: "mine, by session",
    });
    expect(port.lastClose?.reason).toBe("mine, by session");
  });

  it("rejects bearer close for another principal's contribution", async () => {
    const port = new FakeContributionPort();
    port.records = [contribution({ principalId: "agent-2" })];
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });

    await expect(
      service.close({
        principal: agent,
        contributionId: "contrib-agent-1-abc123",
        reason: "not mine",
      })
    ).rejects.toBeInstanceOf(ContributionForbiddenError);
    expect(port.lastClose).toBeNull();
  });

  it("fires pushMainOnMerge after a successful merge, returning the port's commit hash unchanged", async () => {
    const port = new FakeContributionPort();
    let pushCalls = 0;
    const service = createContributionService({
      port,
      canMergeKnowledge: () => true,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: allowAdmin,
      pushMainOnMerge: async () => {
        pushCalls++;
      },
    });

    const result = await service.merge({
      principal: { id: "user-1", kind: "user", name: "user-one" },
      contributionId: "contrib-agent-1-abc123",
    });

    expect(result.commitHash).toBe("merge123");
    // Fire-and-forget — yield once so the microtask runs.
    await Promise.resolve();
    expect(pushCalls).toBe(1);
  });

  it("routes bearer EDO hypothesize through the contrib-branch port method (W2 — does not write to main)", async () => {
    const port = new FakeContributionPort();
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });

    const record = await service.createEdoHypothesisContribution({
      principal: agent,
      body: {
        message: "file hypothesis on contrib branch",
        entry: {
          id: "h-test-1",
          domain: "meta",
          title: "test hypothesis",
          content: "the loop closes",
          evaluateAt: new Date("2026-06-01T00:00:00Z"),
        },
        evidenceForIds: ["evt-1", "evt-2"],
      },
    });

    // Record lands as 'open' on a contrib/* branch.
    expect(record.state).toBe("open");
    expect(record.branch.startsWith("contrib/")).toBe(true);
    expect(port.lastEdoHypothesis?.entry.id).toBe("h-test-1");
    expect(port.lastEdoHypothesis?.evidenceForIds).toEqual(["evt-1", "evt-2"]);
    // EDO_BEARER_VIA_CONTRIB_BRANCH: writes live on the branch, NOT on main.
    expect(port.mainEntryIds.size).toBe(0);
    const writes = port.branchWrites.get(record.contributionId) ?? [];
    expect(writes.length).toBe(3); // entry + 2 evidence_for citations
    expect(writes.every((w) => w.branch === record.branch)).toBe(true);
  });

  it("routes bearer EDO decide + recordOutcome through contrib-branch port methods", async () => {
    const port = new FakeContributionPort();
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });

    const decision = await service.createEdoDecisionContribution({
      principal: agent,
      body: {
        message: "act on hypothesis",
        entry: {
          id: "d-test-1",
          domain: "meta",
          title: "test decision",
          content: "we picked X",
        },
        derivesFromHypothesisId: "h-test-1",
      },
    });
    expect(decision.branch.startsWith("contrib/")).toBe(true);
    expect(port.lastEdoDecision?.derivesFromHypothesisId).toBe("h-test-1");

    const outcome = await service.createEdoOutcomeContribution({
      principal: agent,
      body: {
        message: "record observed result",
        entry: {
          id: "o-test-1",
          domain: "meta",
          title: "test outcome",
          content: "X worked",
        },
        hypothesisId: "h-test-1",
        edge: "validates",
      },
    });
    expect(outcome.branch.startsWith("contrib/")).toBe(true);
    expect(port.lastEdoOutcome?.edge).toBe("validates");

    // Main untouched across all three EDO bearer writes.
    expect(port.mainEntryIds.size).toBe(0);
  });

  it("EDO calls compound onto one open contribution per principal (W2.5)", async () => {
    // COMPOUNDING_VIA_ONE_OPEN_CONTRIBUTION_PER_PRINCIPAL: when a principal
    // already has an open contribution, subsequent EDO writes append to its
    // branch instead of opening a new one. A hypothesize -> decide ->
    // record-outcome chain by the same agent compounds onto ONE branch with
    // 3 commits — one human merge gates the whole loop.
    const port = new FakeContributionPort();
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });

    const h = await service.createEdoHypothesisContribution({
      principal: agent,
      body: {
        message: "file hypothesis",
        entry: {
          id: "h-chain",
          domain: "meta",
          title: "compound chain root",
          content: "...",
          evaluateAt: new Date("2026-06-01T00:00:00Z"),
        },
      },
    });
    expect(h.commitCount).toBe(1);

    const d = await service.createEdoDecisionContribution({
      principal: agent,
      body: {
        message: "act on hypothesis",
        entry: {
          id: "d-chain",
          domain: "meta",
          title: "compound decision",
          content: "we picked X",
        },
        derivesFromHypothesisId: "h-chain",
      },
    });
    // Same contribution + same branch as the hypothesis — NOT a new contrib.
    expect(d.contributionId).toBe(h.contributionId);
    expect(d.branch).toBe(h.branch);
    expect(d.commitCount).toBe(2);

    const o = await service.createEdoOutcomeContribution({
      principal: agent,
      body: {
        message: "record observed result",
        entry: {
          id: "o-chain",
          domain: "meta",
          title: "compound outcome",
          content: "X worked",
        },
        hypothesisId: "h-chain",
        edge: "validates",
      },
    });
    expect(o.contributionId).toBe(h.contributionId);
    expect(o.commitCount).toBe(3);

    // ONE contribution holds the full chain.
    expect(port.records.length).toBe(1);
    // Branch carries all three entries + their citations.
    const writes = port.branchWrites.get(h.contributionId) ?? [];
    expect(writes.length).toBe(5); // 3 entries + derives_from + validates
    expect(writes.every((w) => w.branch === h.branch)).toBe(true);
    // Main still untouched (W2 invariant preserved through compounding).
    expect(port.mainEntryIds.size).toBe(0);
  });

  it("EDO open-quota gates NEW contributions but does not block compounding", async () => {
    // Quota only applies when there is NO existing open contribution to
    // append onto. Once compounding kicks in, the chain shares one slot.
    const port = new FakeContributionPort();
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 1 },
      nodeAdmin: noAdminAuthority,
    });

    // First hypothesize opens a contribution (no quota hit — count was 0).
    const first = await service.createEdoHypothesisContribution({
      principal: agent,
      body: {
        message: "first",
        entry: {
          id: "h-q-1",
          domain: "meta",
          title: "first",
          content: "...",
          evaluateAt: new Date("2026-06-01T00:00:00Z"),
        },
      },
    });
    expect(first.commitCount).toBe(1);

    // Second hypothesize for the SAME principal compounds — quota irrelevant.
    const second = await service.createEdoHypothesisContribution({
      principal: agent,
      body: {
        message: "second compounds",
        entry: {
          id: "h-q-2",
          domain: "meta",
          title: "second",
          content: "...",
          evaluateAt: new Date("2026-06-02T00:00:00Z"),
        },
      },
    });
    expect(second.contributionId).toBe(first.contributionId);
    expect(second.commitCount).toBe(2);
    expect(port.records.length).toBe(1);
  });

  it("EDO contribution methods replay on idempotency key", async () => {
    const port = new FakeContributionPort();
    const service = createContributionService({
      port,
      canMergeKnowledge: () => false,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: noAdminAuthority,
    });
    const first = await service.createEdoHypothesisContribution({
      principal: agent,
      body: {
        message: "first",
        idempotencyKey: "idem-1",
        entry: {
          id: "h-idem",
          domain: "meta",
          title: "h",
          content: "c",
          evaluateAt: new Date("2026-06-01T00:00:00Z"),
        },
      },
    });
    const second = await service.createEdoHypothesisContribution({
      principal: agent,
      body: {
        message: "second (replay)",
        idempotencyKey: "idem-1",
        entry: {
          id: "h-idem",
          domain: "meta",
          title: "h",
          content: "c",
          evaluateAt: new Date("2026-06-01T00:00:00Z"),
        },
      },
    });
    expect(second.contributionId).toBe(first.contributionId);
    // Only the first call hit the port.
    expect(port.records.length).toBe(1);
  });

  it("does not block or fail the merge when pushMainOnMerge throws (fire-and-forget contract)", async () => {
    const port = new FakeContributionPort();
    // The caller-supplied hook MUST own its own error handling. Production
    // DI wraps with .catch(log.warn) in container.ts — we mirror that here
    // so the unhandled-rejection contract is honoured at the test boundary,
    // not at the service.
    let pushFailures = 0;
    const service = createContributionService({
      port,
      canMergeKnowledge: () => true,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin: allowAdmin,
      pushMainOnMerge: async () => {
        try {
          throw new Error("dolthub unreachable");
        } catch {
          pushFailures++;
        }
      },
    });

    const result = await service.merge({
      principal: { id: "user-1", kind: "user", name: "user-one" },
      contributionId: "contrib-agent-1-abc123",
    });

    expect(result.commitHash).toBe("merge123");
    await Promise.resolve();
    expect(pushFailures).toBe(1);
  });

  describe("merge gate (MERGE_IS_NODE_ADMIN, MERGE_GATE_ON_RAW_DIFF)", () => {
    const make = (
      touched: FakeContributionPort["touched"],
      nodeAdmin: NodeAdminAuthority = noAdminAuthority
    ) => {
      const port = new FakeContributionPort();
      port.records = [contribution()];
      port.touched = touched;
      const service = createContributionService({
        port,
        canMergeKnowledge: defaultCanMergeKnowledge,
        rateLimit: { maxOpenPerPrincipal: 5 },
        gates: [shapeGate],
        nodeAdmin,
      });
      return { port, service };
    };
    const allow: NodeAdminAuthority = { check: async () => ({ ok: true }) };
    const deny: NodeAdminAuthority = {
      check: async () => ({ ok: false, errorCode: "authz_denied" }),
    };
    const goalRow = { headCommit: "h1", knowledgeIds: ["goal-x"], citations: [] };

    it("returns an authorized terminal goal receipt after authority loss and branch reaping", async () => {
      const { port, service } = make(goalRow);
      port.records = [
        contribution({ state: "merged", mergedCommit: "durable-merge" })
      ];
      port.touchedIds = async () => {
        throw new Error("reaped branch must not be inspected");
      };
      let acknowledgements = 0;
      port.merge = async (input) => {
        acknowledgements++;
        port.lastMerge = input;
        return { commitHash: "durable-merge" };
      };
      await expect(
        service.merge({
          principal: adminUser,
          contributionId: "contrib-agent-1-abc123"
        })
      ).resolves.toEqual({ commitHash: "durable-merge" });
      expect(acknowledgements).toBe(1);
      expect(port.lastMerge?.expectedHeadCommit).toBeUndefined();

      await expect(
        service.merge({
          principal: agent,
          contributionId: "contrib-agent-1-abc123"
        })
      ).rejects.toBeInstanceOf(ContributionForbiddenError);
      expect(acknowledgements).toBe(1);
    });

    it("refuses missing authorization diff evidence instead of treating it as ordinary knowledge", async () => {
      for (const touched of [
        { ...goalRow, headCommit: "" },
        { ...goalRow, knowledgeIds: undefined },
        { ...goalRow, citations: undefined },
        { ...goalRow, knowledgeIds: [""] }
      ]) {
        const { port, service } = make(
          touched as FakeContributionPort["touched"],
          allow
        );
        await expect(
          service.merge({
            principal: adminUser,
            contributionId: "contrib-agent-1-abc123"
          })
        ).rejects.toBeInstanceOf(ContributionConflictError);
        expect(port.lastMerge).toBeNull();
      }
    });

    it("a non-admin merge touching a goal row is refused 403 before the port merges", async () => {
      const { port, service } = make(goalRow, deny);
      const err = await service
        .merge({ principal: adminUser, contributionId: "contrib-agent-1-abc123" })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NodeAdminRequiredError);
      expect((err as NodeAdminRequiredError).status).toBe(403);
      expect(port.lastMerge).toBeNull();
    });

    it("fails closed 503 when the node wired no authority", async () => {
      const { port, service } = make(goalRow);
      const err = await service
        .merge({ principal: adminUser, contributionId: "contrib-agent-1-abc123" })
        .catch((e: unknown) => e);
      expect((err as NodeAdminRequiredError).status).toBe(503);
      expect(port.lastMerge).toBeNull();
    });

    it("a non-goal merge needs the authority too (bug.0044)", async () => {
      const note = { headCommit: "h0", knowledgeIds: ["note-1"], citations: [] };
      const denied = make(note, deny);
      await expect(
        denied.service.merge({ principal: adminUser, contributionId: "contrib-agent-1-abc123" })
      ).rejects.toBeInstanceOf(NodeAdminRequiredError);
      expect(denied.port.lastMerge).toBeNull();
      const allowed = make(note, allow);
      await allowed.service.merge({ principal: adminUser, contributionId: "contrib-agent-1-abc123" });
      expect(allowed.port.lastMerge?.expectedHeadCommit).toBe("h0");
    });

    it("an admin merge passes and pins the gated head (MERGE_EXPECTED_HEAD)", async () => {
      const { port, service } = make(goalRow, allow);
      await service.merge({
        principal: adminUser,
        contributionId: "contrib-agent-1-abc123",
        actor: { userId: "user-1", walletAddress: "0xabc" },
      });
      expect(port.lastMerge?.expectedHeadCommit).toBe("h1");
    });

    it("pins the head read before the authority check, so a head that moves during it is not merged blind", async () => {
      const { port, service } = make(
        { headCommit: "h1", knowledgeIds: ["note-1"], citations: [] },
        {
          check: async () => {
            port.touched = { headCommit: "h2", knowledgeIds: ["note-1"], citations: [] };
            return { ok: true };
          },
        }
      );
      await service.merge({ principal: adminUser, contributionId: "contrib-agent-1-abc123" });
      expect(port.lastMerge?.expectedHeadCommit).toBe("h1");
    });

    it("gates a supersedes edge onto a goal; an admin merges a bet extending one", async () => {
      const retire = make(
        {
          headCommit: "h2",
          knowledgeIds: [],
          citations: [{ citingId: "x", citedId: "goal-old", citationType: "supersedes" }],
        },
        deny
      );
      await expect(
        retire.service.merge({ principal: adminUser, contributionId: "contrib-agent-1-abc123" })
      ).rejects.toBeInstanceOf(NodeAdminRequiredError);
      const bet = make(
        {
          headCommit: "h3",
          knowledgeIds: ["bet-1"],
          citations: [{ citingId: "bet-1", citedId: "goal-a", citationType: "extends" }],
        },
        allow
      );
      await bet.service.merge({ principal: adminUser, contributionId: "contrib-agent-1-abc123" });
      expect(bet.port.lastMerge?.expectedHeadCommit).toBe("h3");
    });
  });
});

describe("node-admin gate on merge and close (bug.0044)", () => {
  const human: Principal = { id: "user-2", kind: "user", role: "admin" };
  const make = (
    nodeAdmin: NodeAdminAuthority = noAdminAuthority,
    records = [contribution()]
  ) => {
    const port = new FakeContributionPort();
    port.records = records;
    const service = createContributionService({
      port,
      canMergeKnowledge: defaultCanMergeKnowledge,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin,
    });
    return { port, service };
  };
  const id = "contrib-agent-1-abc123";

  it("refuses a non-admin human merge with 403 before the port merges", async () => {
    const { port, service } = make(denyAdmin);
    const err = await service
      .merge({ principal: human, contributionId: id })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NodeAdminRequiredError);
    expect((err as NodeAdminRequiredError).status).toBe(403);
    expect(port.lastMerge).toBeNull();
  });

  it("lets a node-admin merge, checking the caller's actor", async () => {
    const actors: unknown[] = [];
    const { port, service } = make({
      check: async (actor) => {
        actors.push(actor);
        return { ok: true };
      },
    });
    await service.merge({
      principal: human,
      contributionId: id,
      actor: { userId: "user-2", walletAddress: "0xabc" },
    });
    expect(actors).toEqual([{ userId: "user-2", walletAddress: "0xabc" }]);
    expect(port.lastMerge?.contributionId).toBe(id);
  });

  it("returns a terminal receipt without consulting the authority", async () => {
    const { port, service } = make(denyAdmin, [
      contribution({ state: "merged", mergedCommit: "durable" }),
    ]);
    await expect(
      service.merge({ principal: human, contributionId: id })
    ).resolves.toEqual({ commitHash: "merge123" });
    expect(port.lastMerge?.contributionId).toBe(id);
  });

  it("fails merge closed 503 when the node wired no authority", async () => {
    const { port, service } = make();
    const err = await service
      .merge({ principal: human, contributionId: id })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NodeAdminRequiredError);
    expect((err as NodeAdminRequiredError).status).toBe(503);
    expect(port.lastMerge).toBeNull();
  });

  it("still fails closed 503 for an untyped JS caller that omits nodeAdmin", async () => {
    const port = new FakeContributionPort();
    port.records = [contribution()];
    const service = createContributionService({
      port,
      canMergeKnowledge: defaultCanMergeKnowledge,
      rateLimit: { maxOpenPerPrincipal: 5 },
    } as unknown as ContributionServiceDeps);
    const err = await service
      .merge({ principal: human, contributionId: id })
      .catch((e: unknown) => e);
    expect((err as NodeAdminRequiredError).status).toBe(503);
    expect(port.lastMerge).toBeNull();
  });

  it("lets the owner close its own contribution without the authority", async () => {
    const { port, service } = make(denyAdmin, [
      contribution({ principalId: "user-2", principalKind: "user" }),
    ]);
    await service.close({ principal: human, contributionId: id, reason: "mine" });
    expect(port.lastClose?.contributionId).toBe(id);
  });

  it("refuses a non-admin human closing another's contribution with 403", async () => {
    const { port, service } = make(denyAdmin);
    const err = await service
      .close({ principal: human, contributionId: id, reason: "not mine" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NodeAdminRequiredError);
    expect((err as NodeAdminRequiredError).status).toBe(403);
    expect(port.lastClose).toBeNull();
  });

  it("lets a node-admin close another's contribution", async () => {
    const { port, service } = make(allowAdmin);
    await service.close({
      principal: human,
      contributionId: id,
      reason: "reviewed",
      actor: { userId: "user-2", walletAddress: "0xabc" },
    });
    expect(port.lastClose?.contributionId).toBe(id);
  });

  it("fails close of another's contribution closed 503 when no authority is wired", async () => {
    const { port, service } = make();
    const err = await service
      .close({ principal: human, contributionId: id, reason: "x" })
      .catch((e: unknown) => e);
    expect((err as NodeAdminRequiredError).status).toBe(503);
    expect(port.lastClose).toBeNull();
  });
});

describe("scoped knowledge:merge role via checkScoped (task.0244)", () => {
  const reviewer: Principal = { id: "reviewer-ai", kind: "agent" };
  const make = (over?: {
    principalId?: string;
    state?: "open" | "closed" | "merged";
    commits?: string[];
    touched?: FakeContributionPort["touched"];
  }) => {
    const events: unknown[] = [];
    const port = new FakeContributionPort();
    port.records = [
      contribution({
        principalId: over?.principalId ?? "author-ai",
        state: over?.state ?? "open",
      }),
    ];
    port.commits = (over?.commits ?? ["author-ai"]).map((pid, idx) => ({
      contributionId: "contrib-agent-1-abc123",
      seq: idx + 1,
      commitHash: `c${idx + 1}`,
      principalKind: "agent",
      principalId: pid,
      authSource: "bearer",
      message: "edit",
      editCount: 1,
      sourceRef: `contribution:contrib-agent-1-abc123:${idx + 1}`,
      createdAt: "2026-12-01T00:00:00.000Z",
    }));
    port.touched = over?.touched ?? {
      headCommit: "h-note",
      knowledgeIds: ["note-1"],
      entryTypes: ["pattern"],
      citations: [],
    };
    const nodeAdmin: NodeAdminAuthority = {
      check: async () => ({ ok: false, errorCode: "authz_denied" }),
      checkScoped: async (actor) =>
        actor.act === "knowledge:merge" && actor.userId === "reviewer-ai"
          ? { ok: true, basis: "role" }
          : { ok: false, errorCode: "authz_denied" },
    };
    const service = createContributionService({
      port,
      canMergeKnowledge: () => true,
      rateLimit: { maxOpenPerPrincipal: 5 },
      nodeAdmin,
      onAdminDecision: (e) => events.push(e),
    });
    return { port, service, events };
  };
  const id = "contrib-agent-1-abc123";

  it("allows role holder to merge and close another principal's clean non-goal inbox and emits basis/act logs", async () => {
    const m = make();
    await m.service.merge({ principal: reviewer, contributionId: id, actor: { userId: "reviewer-ai" } });
    expect(m.port.lastMerge?.expectedHeadCommit).toBe("h-note");
    expect(m.events[0]).toMatchObject({ decision: "allow", basis: "role", act: "knowledge:merge" });

    const c = make();
    await c.service.close({ principal: reviewer, contributionId: id, reason: "stale", actor: { userId: "reviewer-ai" } });
    expect(c.port.lastClose?.contributionId).toBe(id);
    expect(c.events[0]).toMatchObject({ decision: "allow", basis: "role", act: "knowledge:merge" });
  });

  it("refuses 403 authz_denied when role holder merges own inbox, own commit in another's inbox, goal-* id, or entryType='goal'", async () => {
    for (const cfg of [
      { principalId: "reviewer-ai" },
      { commits: ["author-ai", "reviewer-ai"] },
      { touched: { headCommit: "h1", knowledgeIds: ["goal-1"], entryTypes: ["goal"], citations: [] } },
      { touched: { headCommit: "h1", knowledgeIds: ["plain-id"], entryTypes: ["goal"], citations: [] } },
    ]) {
      const m = make(cfg);
      const err = await m.service.merge({ principal: reviewer, contributionId: id }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NodeAdminRequiredError);
      expect((err as NodeAdminRequiredError).status).toBe(403);
      expect((err as NodeAdminRequiredError).errorCode).toBe("authz_denied");
      expect(m.port.lastMerge).toBeNull();
    }
  });

  it("refuses 403 authz_denied on non-owner close for own commit or goal touch, while preserving owner close and terminal close readback", async () => {
    for (const cfg of [
      { commits: ["author-ai", "reviewer-ai"] },
      { touched: { headCommit: "h1", knowledgeIds: ["plain-id"], entryTypes: ["goal"], citations: [] } },
    ]) {
      const c = make(cfg);
      const err = await c.service.close({ principal: reviewer, contributionId: id, reason: "no" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NodeAdminRequiredError);
      expect((err as NodeAdminRequiredError).errorCode).toBe("authz_denied");
      expect(c.port.lastClose).toBeNull();
    }

    // Owner closing own goal inbox draft stays allowed per CONTRIBUTION_OWNER_CAN_CLOSE.
    const own = make({
      principalId: "reviewer-ai",
      touched: { headCommit: "h1", knowledgeIds: ["goal-1"], entryTypes: ["goal"], citations: [] },
    });
    await own.service.close({ principal: reviewer, contributionId: id, reason: "withdrawn" });
    expect(own.port.lastClose?.contributionId).toBe(id);

    // Terminal closed inbox delegates straight to port without running touchedIds or admin checks.
    const term = make({ state: "closed" });
    term.port.touchedIds = async () => {
      throw new Error("terminal state must not inspect diff");
    };
    await term.service.close({ principal: reviewer, contributionId: id, reason: "repeat" });
    expect(term.port.lastClose?.contributionId).toBe(id);
  });
});

describe("CITATION_TYPE_DEFINITIONS", () => {
  it("defines both reading directions for every citation type", () => {
    for (const type of CitationTypeSchema.options) {
      const out = describeCitation(type, "out");
      const inc = describeCitation(type, "in");
      expect(out.label.length).toBeGreaterThan(0);
      expect(inc.label).not.toBe(out.label);
    }
    expect(describeCitation("supports", "in")).toEqual({
      label: "supported by",
      tone: "positive",
    });
    expect(describeCitation("unknown_type", "in")).toEqual({
      label: "unknown_type",
      tone: "muted",
    });
  });
});
