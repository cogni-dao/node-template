// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/attribution/_lib/admin-guard`
 * Purpose: The attribution routes' node-admin gate: a thin wrapper over the one admin check, `agentAuthority.adminCheck`.
 * Scope: Maps the check's decision to this family's responses (403 not an approver, 503 check unavailable). Authenticates nothing: the route wrapper already 401s.
 * Invariants: WRITE_ROUTES_APPROVER_GATED; ONE_ADMIN_CHECK (the caller's bound wallets against repo-spec approvers, the same answer for a session and a bearer; the login wallet on the session never decides).
 *   An epoch's pinned approver set is enforced where the signature is verified (`finalizeEpochInProcess`), not here.
 * Side-effects: IO (bound-wallet read)
 * Links: src/bootstrap/agent-authority.ts, tests/unit/app/attribution-admin-guard.test.ts
 * @internal
 */

import { NextResponse } from "next/server";
import { getContainer } from "@/bootstrap/container";
import { getLedgerEpochSigners } from "@/shared/config";
import type { RequestContext } from "@/shared/observability";
import { logRequestWarn } from "@/shared/observability";

export type EpochSignerDecision = "root" | "role" | "denied" | "unavailable";

/** Returns a 403 or 503 response unless the caller passes the one admin check; null means authorized. */
export async function denyUnlessNodeAdmin(
  ctx: RequestContext,
  user: { readonly id: string }
): Promise<NextResponse | null> {
  const decision = await getContainer()
    .agentAuthority.adminCheck(user.id)
    .catch(() => "unavailable" as const);
  if (decision === "allow") return null;
  if (decision === "unavailable") {
    logRequestWarn(
      ctx.log,
      { userId: user.id },
      "LEDGER_ADMIN_CHECK_UNAVAILABLE"
    );
    return NextResponse.json({ error: "authz_unavailable" }, { status: 503 });
  }
  logRequestWarn(ctx.log, { userId: user.id }, "LEDGER_NOT_APPROVER");
  return NextResponse.json(
    { error: "Not authorized as ledger approver" },
    { status: 403 }
  );
}

/**
 * Checks root admin first (`adminCheck`), then falls back to `activity_ledger.epoch_signers` on bound wallets.
 * Returns `"unavailable"` on store/check throws or when BOTH `approvers` and `epoch_signers` are empty;
 * non-empty `epoch_signers` still admits/denies cleanly even when `approvers` is empty.
 */
export async function checkEpochSigner(userId: string): Promise<EpochSignerDecision> {
  const authority = getContainer().agentAuthority;
  let adminDecision: "allow" | "denied" | "unavailable";
  try {
    adminDecision = await authority.adminCheck(userId);
  } catch {
    return "unavailable";
  }
  if (adminDecision === "allow") return "root";

  let signers: string[];
  try {
    signers = getLedgerEpochSigners();
  } catch {
    return "unavailable";
  }
  if (signers.length === 0) {
    return adminDecision === "unavailable" ? "unavailable" : "denied";
  }

  let wallets: string[];
  try {
    wallets = await authority.boundWallets(userId);
  } catch {
    return "unavailable";
  }
  const signerSet = new Set(signers.map((w) => w.toLowerCase()));
  if (wallets.some((w) => signerSet.has(w.toLowerCase()))) return "role";
  return "denied";
}

/** Attribution review/sign/finalize gate: admits root node admins and DAO-listed `epoch_signers`. */
export async function denyUnlessEpochSigner(
  ctx: RequestContext,
  user: { readonly id: string }
): Promise<NextResponse | null> {
  const decision = await checkEpochSigner(user.id);
  if (decision === "root" || decision === "role") return null;
  if (decision === "unavailable") {
    logRequestWarn(
      ctx.log,
      { userId: user.id },
      "LEDGER_ADMIN_CHECK_UNAVAILABLE"
    );
    return NextResponse.json({ error: "authz_unavailable" }, { status: 503 });
  }
  logRequestWarn(ctx.log, { userId: user.id }, "LEDGER_NOT_EPOCH_SIGNER");
  return NextResponse.json(
    { error: "Not authorized as epoch signer" },
    { status: 403 }
  );
}
