// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/node-ai-wallet-bind`
 * Purpose: Bind the node AI's own Privy wallet to the `node-ai` principal, in process, through the same steps an outside principal takes
 *   (challenge, SIWE signature, the shared verify, the bind service). Then the one admin check sees the wallet (task.0142).
 * Scope: One bind attempt. Started once per process from `startup-reconcile.ts`; inert when no signer is configured.
 * Invariants:
 *   - ONE_SIWE_VERIFY: verifies with `verifySiwe` and the issued pins, exactly as `/api/v1/identity/wallet/bind`.
 *   - NO_AUTO_MERGE: a wallet another principal holds is never re-pointed; the attempt logs `node_ai_wallet.bind_conflict` and stops.
 *   - BIND_RESULTS: `created` and `already_bound` are done; `already_linked` re-reads the owner (a lost race between replicas is done).
 * Side-effects: IO (nonce insert, Privy signature, binding write)
 * Links: https://node-template.cognidao.org/knowledge/node-ai-wallet, https://node-template.cognidao.org/knowledge/bind-a-wallet
 * @internal
 */

import { SiweMessage } from "siwe";

import type { NodeAiSignerPort } from "@/ports/node-ai-signer.port";
import { verifySiwe, WALLET_BIND_STATEMENT } from "@/shared/identity/siwe-verify";

export type NodeAiWalletBindOutcome =
  | "created"
  | "already_bound"
  | "conflict"
  | "invalid_signature"
  | "invalid_nonce";

export interface NodeAiWalletBindDeps {
  readonly signer: NodeAiSignerPort;
  readonly principalUserId: string;
  readonly issued: { readonly domain: string; readonly uri: string; readonly chainId: number };
  createWalletNonce(userId: string): Promise<{ nonce: string; expiresAt: Date }>;
  bindWallet(params: {
    userId: string;
    address: string;
    nonce: string;
    evidence: Record<string, unknown>;
  }): Promise<"created" | "already_bound" | "already_linked" | "invalid_nonce">;
  /** The user id that holds this lowercase wallet address, or null. */
  walletOwner(address: string): Promise<string | null>;
  readonly now: () => Date;
}

export async function bindNodeAiWallet(deps: NodeAiWalletBindDeps): Promise<NodeAiWalletBindOutcome> {
  const address = await deps.signer.getAddress();
  const { nonce, expiresAt } = await deps.createWalletNonce(deps.principalUserId);
  const message = new SiweMessage({
    domain: deps.issued.domain,
    address,
    statement: WALLET_BIND_STATEMENT,
    uri: deps.issued.uri,
    version: "1",
    chainId: deps.issued.chainId,
    nonce,
    issuedAt: deps.now().toISOString(),
    expirationTime: expiresAt.toISOString(),
  }).prepareMessage();
  const { signature } = await deps.signer.signLogin(message);

  const verified = await verifySiwe({
    message,
    signature,
    domain: deps.issued.domain,
    pinned: deps.issued,
  });
  if (!verified.ok) return "invalid_signature";

  const result = await deps.bindWallet({
    userId: deps.principalUserId,
    address: verified.walletKey,
    nonce: verified.nonce,
    evidence: { domain: deps.issued.domain, via: "node_ai_self_bind" },
  });
  if (result !== "already_linked") return result;
  const owner = await deps.walletOwner(verified.walletKey);
  return owner === deps.principalUserId ? "already_bound" : "conflict";
}
