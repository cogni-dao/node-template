// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_lib/auth/siwe-verify`
 * Purpose: The one server-side SIWE verification. NextAuth login (`@/auth`) and the wallet bind route both call it, so a signature
 *   means the same thing on every door.
 * Scope: Parses the message and checks the domain, the signature and (when given) the nonce. No database, no session, no nonce store:
 *   whoever calls it decides where the nonce came from and consumes it.
 * Invariants:
 *   - ONE_SIWE_VERIFY: no other module constructs a `SiweMessage` to verify a login or a bind.
 *   - NEVER_THROWS: a malformed message or bad signature is `{ ok: false }`, never an exception.
 * Side-effects: none
 * @public
 */

import { CHAIN_ID } from "@cogni/node-shared";
export { verifySiwe, siweMessageAddress } from "@cogni/agent-grants/wallet";
export type { SiweVerifyResult } from "@cogni/agent-grants/wallet";

function nodeUrl(): URL {
	return new URL(process.env.NEXTAUTH_URL ?? "http://localhost:3000");
}

/** The host this node signs for: the same value NextAuth login has always verified against. */
export function siweDomain(): string {
	return nodeUrl().host;
}

/** The origin a challenge names as the message `uri`. */
export function siweOrigin(): string {
	return nodeUrl().origin;
}

/**
 * ISSUED_VALUES_ARE_PINNED: the only domain, uri and chain a wallet-bind message may carry, and no `resources`. The challenge route issues
 * these and the bind route verifies them (`pinned`), from this one helper; a signer (the node AI's) refuses anything else.
 */
export function siweIssued(): {
	readonly domain: string;
	readonly uri: string;
	readonly chainId: number;
} {
	return { domain: siweDomain(), uri: siweOrigin(), chainId: CHAIN_ID };
}
