// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/epoch-sign-data`
 * Purpose: ONE_SIGN_DATA_BODY (task.0142): the statement the sign-data route returns and the node AI signs. Refusals for an epoch that is
 *   missing, not in review or has no allocation algorithm; and a statement whose hash is the hash of the allocations it returns.
 * Scope: Real `buildEpochSignData` over a fake attribution store. No database.
 * Side-effects: none
 */

import { computeFinalClaimantAllocationSetHash } from "@cogni/attribution-ledger";
import { describe, expect, it } from "vitest";

import { buildEpochSignData } from "@/bootstrap/epoch-sign-data";

const IDENTITY = { nodeId: "node-1", scopeId: "scope-1", deploymentEnvironment: "candidate-a" as const, chainId: 8453 };

function fakeStore(epoch: Record<string, unknown> | null) {
  return {
    getEpoch: async () => epoch,
    getPoolComponentsForEpoch: async () => [{ amountCredits: 600n }, { amountCredits: 400n }],
    loadLockedClaimants: async () => [
      {
        id: "c1",
        nodeId: "node-1",
        epochId: 7n,
        receiptId: "r1",
        status: "locked",
        resolverRef: "test",
        algoRef: "test",
        inputsHash: "h",
        claimantKeys: ["user:alice"],
        createdAt: new Date(0),
        createdBy: null,
      },
    ],
    getSelectedReceiptsForAllocation: async () => [
      { receiptId: "r1", userId: "alice", source: "github", eventType: "pr_merged", included: true, weightOverrideMilli: null },
    ],
    getReviewSubjectOverridesForEpoch: async () => [],
  } as unknown as Parameters<typeof buildEpochSignData>[0];
}

const REVIEW_EPOCH = {
  id: 7n,
  status: "review",
  allocationAlgoRef: "weight-sum-v0",
  weightConfig: { "github:pr_merged": 1000 },
};

describe("buildEpochSignData", () => {
  it("refuses a missing epoch", async () => {
    expect(await buildEpochSignData(fakeStore(null), 7n, IDENTITY)).toEqual({ ok: false, code: "not_found" });
  });

  it("refuses an epoch that is not in review", async () => {
    expect(await buildEpochSignData(fakeStore({ ...REVIEW_EPOCH, status: "open" }), 7n, IDENTITY)).toEqual({
      ok: false,
      code: "not_in_review",
    });
  });

  it("refuses an epoch with no allocation algorithm", async () => {
    expect(await buildEpochSignData(fakeStore({ ...REVIEW_EPOCH, allocationAlgoRef: null }), 7n, IDENTITY)).toEqual({
      ok: false,
      code: "missing_algo_ref",
    });
  });

  it("builds this node's statement: the pool total, alice's allocation, and the hash of exactly those allocations", async () => {
    const result = await buildEpochSignData(fakeStore(REVIEW_EPOCH), 7n, IDENTITY);
    if (!result.ok) throw new Error(result.code);
    expect(result.claimantAllocations).toEqual([
      expect.objectContaining({ claimant: expect.objectContaining({ kind: "user", userId: "alice" }) }),
    ]);
    expect(result.finalAllocationSetHash).toBe(await computeFinalClaimantAllocationSetHash(result.claimantAllocations));
    expect(result.typedData.primaryType).toBe("AttributionStatement");
    expect(result.typedData.domain.chainId).toBe(8453);
    expect(result.typedData.message).toEqual({
      nodeId: "node-1",
      scopeId: "scope-1",
      epochId: "7",
      deploymentEnvironment: "candidate-a",
      finalAllocationSetHash: result.finalAllocationSetHash,
      poolTotalCredits: "1000",
    });
  });
});
