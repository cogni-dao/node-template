// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
  type AdminEpochDto,
  type FinishEpochSelection,
  isEligibleForFinishEpochWork,
} from "../src/read/finish-work";

const WALLET = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";

function baseEpoch(over?: Partial<AdminEpochDto>): AdminEpochDto {
  return {
    id: "1",
    status: "open",
    periodStart: "2026-11-01T00:00:00.000Z",
    periodEnd: "2026-11-08T00:00:00.000Z",
    weightConfig: {},
    poolTotalCredits: "100",
    approvers: [WALLET],
    ...over,
  };
}

describe("isEligibleForFinishEpochWork (task.0244 canSignEpochs split)", () => {
  it("allows open_review and pinned finalize for canSignEpochs without isNodeAdmin, while keeping publish root-only", () => {
    const openSel: FinishEpochSelection = { kind: "open_review", epoch: baseEpoch(), lifecycle: null };
    const finSel: FinishEpochSelection = { kind: "finalize", epoch: baseEpoch({ status: "review" }), lifecycle: null };
    const pubSel: FinishEpochSelection = {
      kind: "publish",
      epoch: baseEpoch({ status: "finalized" }),
      lifecycle: { epochId: "1", liabilityCount: 1, settledLiabilityCount: 1, publishedLiabilityCount: 0 },
    };

    expect(isEligibleForFinishEpochWork({ selection: openSel, walletAddress: WALLET, isNodeAdmin: false, canSignEpochs: true })).toBe(true);
    expect(isEligibleForFinishEpochWork({ selection: finSel, walletAddress: WALLET.toUpperCase(), isNodeAdmin: false, canSignEpochs: true })).toBe(true);
    expect(isEligibleForFinishEpochWork({ selection: finSel, walletAddress: OTHER, isNodeAdmin: false, canSignEpochs: true })).toBe(false);
    expect(isEligibleForFinishEpochWork({ selection: pubSel, walletAddress: WALLET, isNodeAdmin: false, canSignEpochs: true })).toBe(false);
    expect(isEligibleForFinishEpochWork({ selection: pubSel, walletAddress: WALLET, isNodeAdmin: true, canSignEpochs: true })).toBe(true);
  });
});
