// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/payments/services/paymentService` (submitTxHash state guard)
 * Purpose: Proves submitTxHash enforces the payment state machine before it binds a txHash.
 * Scope: Feature-layer orchestration with mocked ports; does not test adapters, HTTP or on-chain verification.
 * Invariants: A terminal attempt never takes a new txHash; the same hash stays idempotent; CREATED_INTENT still binds.
 * Side-effects: none
 * Links: packages/node-core/src/core/payments/rules.ts (isValidTransition)
 * @public
 */

import { isInvalidStateTransitionError, type PaymentAttempt } from "@cogni/node-core";
import {
  createCreditedAttempt,
  createFailedAttempt,
  createIntentAttempt,
  createRejectedAttempt,
  FakeClock,
} from "@tests/_fakes";
import { describe, expect, it, vi } from "vitest";
import { submitTxHash } from "@/features/payments/services/paymentService";
import type {
  AccountService,
  OnChainVerifier,
  PaymentAttemptServiceRepository,
  PaymentAttemptUserRepository,
  ServiceAccountService,
} from "@/ports";

const NEW_HASH =
  "0x9999999999999999999999999999999999999999999999999999999999999999";

function setup(attempt: PaymentAttempt) {
  const userRepo = {
    create: vi.fn(),
    findById: vi.fn().mockResolvedValue(attempt),
  } as unknown as PaymentAttemptUserRepository;
  const bindTxHash = vi.fn();
  const updateStatus = vi.fn();
  const serviceRepo = {
    findByTxHash: vi.fn(),
    updateStatus,
    bindTxHash,
    recordVerificationAttempt: vi.fn(),
    logEvent: vi.fn(),
  } as unknown as PaymentAttemptServiceRepository;
  const verify = vi.fn();
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(),
  };

  const run = (txHash: string) =>
    submitTxHash(
      userRepo,
      serviceRepo,
      {} as AccountService,
      {} as ServiceAccountService,
      { verify } as unknown as OnChainVerifier,
      new FakeClock("2025-01-01T00:00:00.000Z"),
      log as never,
      {
        attemptId: attempt.id,
        billingAccountId: attempt.billingAccountId,
        defaultVirtualKeyId: "vk-test",
        txHash,
      }
    );

  return { run, bindTxHash, updateStatus, verify };
}

describe("submitTxHash state guard", () => {
  it.each([
    ["CREDITED", createCreditedAttempt()],
    ["REJECTED", createRejectedAttempt()],
    ["FAILED", createFailedAttempt()],
  ])("refuses a different txHash on a %s attempt and writes nothing", async (_s, attempt) => {
    const { run, bindTxHash, updateStatus, verify } = setup(attempt);

    const error = await run(NEW_HASH).catch((e: unknown) => e);

    expect(isInvalidStateTransitionError(error)).toBe(true);
    expect(bindTxHash).not.toHaveBeenCalled();
    expect(updateStatus).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it("stays idempotent when the same txHash is resubmitted on a CREDITED attempt", async () => {
    const attempt = createCreditedAttempt();
    const { run, bindTxHash } = setup(attempt);

    const result = await run(attempt.txHash as string);

    expect(result.status).toBe("CREDITED");
    expect(bindTxHash).not.toHaveBeenCalled();
  });

  it("binds a txHash on a CREATED_INTENT attempt", async () => {
    const attempt = createIntentAttempt();
    const { run, bindTxHash } = setup(attempt);
    bindTxHash.mockRejectedValue(new Error("stop after bind"));

    await expect(run(NEW_HASH)).rejects.toThrow("stop after bind");
    expect(bindTxHash).toHaveBeenCalledWith(
      attempt.id,
      attempt.billingAccountId,
      NEW_HASH,
      expect.any(Date)
    );
  });
});
