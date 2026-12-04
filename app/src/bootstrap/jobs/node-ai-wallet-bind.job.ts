// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/node-ai-wallet-bind.job`
 * Purpose: Wire the node AI wallet bind (task.0142) to the container: the signer, the identity binding service and its owner read.
 * Scope: One attempt; returns its outcome. No signer configured → `absent`, nothing written. Logs one `node_ai_wallet.bind` event
 *   (outcome `error` on a throw, which it rethrows so startup-reconcile retries).
 * Side-effects: IO (see `bootstrap/node-ai-wallet-bind.ts`)
 * Links: bootstrap/startup-reconcile.ts, bootstrap/node-ai-wallet-bind.ts
 * @internal
 */

import { NODE_AI_PRINCIPAL_USER_ID } from "@cogni/agent-grants/internal-principals";

import { getContainer } from "@/bootstrap/container";
import { resolveIdentityBindingDependencies } from "@/bootstrap/identity";
import { bindNodeAiWallet, type NodeAiWalletBindOutcome } from "@/bootstrap/node-ai-wallet-bind";
import { createIdentityBindingService } from "@/features/identity/services/operator-attested-binding";
import { siweIssued } from "@/shared/identity/siwe-verify";
import { EVENT_NAMES } from "@/shared/observability";

export async function runNodeAiWalletBindJob(): Promise<NodeAiWalletBindOutcome | "absent"> {
  const container = getContainer();
  const signer = container.nodeAiSigner;
  if (!signer) return "absent";
  const deps = resolveIdentityBindingDependencies();
  const identity = createIdentityBindingService(deps);
  const address = await signer.getAddress();
  let outcome: NodeAiWalletBindOutcome;
  try {
    outcome = await bindNodeAiWallet({
    signer,
    principalUserId: NODE_AI_PRINCIPAL_USER_ID,
    issued: siweIssued(),
    createWalletNonce: (userId) => identity.createWalletNonce(userId),
    bindWallet: (params) => identity.bindWallet(params),
    walletOwner: async (key) =>
      (await deps.repository.transaction((tx) => tx.findWalletBinding(key)))?.userId ?? null,
    now: () => new Date(container.clock.now()),
    });
  } catch (error) {
    // An outage (database, Privy): log the documented `error` outcome; startup-reconcile retries.
    container.log.error(
      { event: EVENT_NAMES.NODE_AI_WALLET_BIND, outcome: "error", address, err: error instanceof Error ? error.message : String(error) },
      "node AI wallet bind failed",
    );
    throw error;
  }
  const fields = { event: EVENT_NAMES.NODE_AI_WALLET_BIND, outcome, address };
  if (outcome === "created" || outcome === "already_bound") container.log.info(fields, "node AI wallet bound");
  else container.log.error(fields, "node AI wallet not bound");
  return outcome;
}
