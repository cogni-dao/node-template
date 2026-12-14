// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: paymentService.orgFunded
 * Purpose: A failed atomic org settlement remains retryable; a successful retry names the original funder.
 * Scope: Payment status public seam over fake ports.
 * Side-effects: none
 */
import type { PaymentAttempt } from "@cogni/node-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/shared/config/repoSpec.server", () => ({ getPaymentConfig: () => ({ revenueShare: 0 }) }));
const confirm = vi.fn();
vi.mock("@/features/payments/services/creditsConfirm", () => ({ confirmCreditsPayment: (...args: unknown[]) => confirm(...args) }));
import { getStatus } from "@/features/payments/services/paymentService";

const wallet = "0x070075F1389Ae1182aBac722B36CA12285d0c949";
const creator = "11111111-1111-4111-8111-111111111111";
const attempt: PaymentAttempt = { id: "attempt-1", billingAccountId: "ba-org", fromAddress: wallet, chainId: 11155111, txHash: "0xabc", token: "0xtoken", toAddress: "0xto", amountRaw: 5000000n, amountUsdCents: 500, status: "PENDING_UNVERIFIED", errorCode: null, createdByUserId: creator, expiresAt: null, submittedAt: new Date("2026-01-01T00:00:00Z"), lastVerifyAttemptAt: null, verifyAttemptCount: 0, createdAt: new Date(0) };

describe("org funding settlement", () => {
  beforeEach(() => confirm.mockReset());
  it("keeps a failed settlement pending, then credits once on retry with the attempt creator", async () => {
    let current = attempt;
    const user = { findById: async () => current };
    const service = { recordVerificationAttempt: async () => current, updateStatus: vi.fn(async (_id: string, _ba: string, status: PaymentAttempt["status"]) => { current = { ...current, status }; return current; }) };
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
    const read = () => getStatus(user as never, service as never, {} as never, {} as never, { verify: async () => ({ status: "VERIFIED", actualFrom: wallet }) } as never, { now: () => "2026-01-01T00:00:00Z" } as never, log as never, { attemptId: attempt.id, billingAccountId: attempt.billingAccountId, defaultVirtualKeyId: "vk" }, { treasurySettlement: undefined, financialLedger: undefined, log: log as never, orgFundingFallbackActorUserId: "other-admin" });
    confirm.mockRejectedValueOnce(new Error("event write failed")).mockResolvedValue({});
    expect((await read()).status).toBe("PENDING_UNVERIFIED");
    expect(service.updateStatus).not.toHaveBeenCalled();
    expect((await read()).status).toBe("CREDITED");
    expect(confirm).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ orgFundingActorUserId: creator, clientPaymentId: "11155111:0xabc" }));
    await read();
    expect(confirm).toHaveBeenCalledTimes(2);
  });
});
