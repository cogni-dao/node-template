// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/epoch-sign-data`
 * Purpose: The one build of an epoch's EIP-712 statement, shared by the sign-data route (a human signs in the browser) and the node AI's
 *   `node__epoch_sign` tool (task.0142). Mirrors the finalize activity so the signed `finalAllocationSetHash` is the one finalize recomputes.
 * Scope: Reads the epoch, its pool, locked claimants, selections and overrides. No auth (callers gate first), no writes.
 * Invariants:
 *   - ONE_SIGN_DATA_BODY: the route and the tool call this function; neither rebuilds the typed data.
 *   - REVIEW_ONLY: only an epoch in `review` with an allocation algorithm is signable.
 * Side-effects: IO (attribution store reads)
 * Links: app/src/app/api/v1/attribution/epochs/[id]/sign-data/route.ts, https://node-template.cognidao.org/knowledge/node-ai-wallet
 * @internal
 */

import {
  type AttributionStore,
  applyReceiptWeightOverrides,
  buildEIP712TypedData,
  computeFinalClaimantAllocationSetHash,
  computeReceiptWeights,
  type EIP712DeploymentEnvironment,
  type EIP712TypedData,
  explodeToClaimants,
  type FinalClaimantAllocation,
  toReviewSubjectOverrides,
} from "@cogni/attribution-ledger";

export type EpochSignDataResult =
  | {
      readonly ok: true;
      readonly typedData: EIP712TypedData;
      readonly finalAllocationSetHash: string;
      readonly claimantAllocations: readonly FinalClaimantAllocation[];
    }
  | { readonly ok: false; readonly code: "not_found" | "not_in_review" | "missing_algo_ref" };

type SignDataStore = Pick<
  AttributionStore,
  | "getEpoch"
  | "getPoolComponentsForEpoch"
  | "loadLockedClaimants"
  | "getSelectedReceiptsForAllocation"
  | "getReviewSubjectOverridesForEpoch"
>;

export async function buildEpochSignData(
  store: SignDataStore,
  epochId: bigint,
  identity: {
    readonly nodeId: string;
    readonly scopeId: string;
    readonly deploymentEnvironment: EIP712DeploymentEnvironment;
    readonly chainId: number;
  }
): Promise<EpochSignDataResult> {
  const epoch = await store.getEpoch(epochId);
  if (!epoch) return { ok: false, code: "not_found" };
  if (epoch.status !== "review") return { ok: false, code: "not_in_review" };
  if (!epoch.allocationAlgoRef) return { ok: false, code: "missing_algo_ref" };

  const poolComponents = await store.getPoolComponentsForEpoch(epochId);
  const poolTotal = poolComponents.reduce((sum, c) => sum + c.amountCredits, 0n);

  // Locked claimants + receipt weights + overrides → final claimant allocations (as the finalize activity does).
  const [lockedClaimants, selections, overrideRecords] = await Promise.all([
    store.loadLockedClaimants(epochId),
    store.getSelectedReceiptsForAllocation(epochId),
    store.getReviewSubjectOverridesForEpoch(epochId),
  ]);
  const rawWeights = computeReceiptWeights(epoch.allocationAlgoRef, selections, epoch.weightConfig);
  const overrides = toReviewSubjectOverrides(overrideRecords);
  const receiptWeights = applyReceiptWeightOverrides(rawWeights, overrides);
  const claimantAllocations = explodeToClaimants(receiptWeights, lockedClaimants, overrides);
  const finalAllocationSetHash = await computeFinalClaimantAllocationSetHash(claimantAllocations);

  const typedData = buildEIP712TypedData({
    nodeId: identity.nodeId,
    scopeId: identity.scopeId,
    epochId: epochId.toString(),
    deploymentEnvironment: identity.deploymentEnvironment,
    finalAllocationSetHash,
    poolTotalCredits: poolTotal.toString(),
    chainId: identity.chainId,
  });
  return { ok: true, typedData, finalAllocationSetHash, claimantAllocations };
}
