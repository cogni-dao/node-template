// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@ports/node-ai-signer`
 * Purpose: The node's own AI holds one wallet. It proves that wallet to bind it to the `node-ai` principal, and it signs this node's
 *   epoch statements. With the wallet in repo-spec approvers, the AI is a node admin (task.0142).
 * Scope: Interfaces and the refusal error only. Does not verify or bind (the shared SIWE verify and the bind service do), and does not
 *   finalize (the attribution pipeline does).
 * Invariants:
 *   - OWN_DOMAIN_ONLY: `signLogin` signs only a wallet-bind SIWE message for this node's own domain, uri and chain, with the bind statement.
 *   - OWN_EPOCH_ONLY: `signEpochStatement` signs only an `AttributionStatement` for this node's id, scope and environment, in the
 *     attribution EIP-712 domain on this node's chain.
 *   - NOT_THE_OPERATOR_WALLET: an implementation never signs with the operator (payout) wallet.
 *   - NO_GENERIC_SIGNING: these two methods are the only signing methods.
 * Side-effects: none (interface definition only)
 * Links: https://node-template.cognidao.org/knowledge/node-ai-wallet, work item task.0142
 * @public
 */

import type { EIP712TypedData } from "@cogni/attribution-ledger";

export type NodeAiSignRefusal =
	| "malformed_message"
	| "foreign_domain"
	| "foreign_chain"
	| "foreign_uri"
	| "unexpected_resources"
	| "address_mismatch"
	| "not_a_bind_message"
	| "foreign_primary_type"
	| "foreign_eip712_domain"
	| "foreign_node"
	| "foreign_scope"
	| "foreign_environment";

export class NodeAiSignRefusedError extends Error {
	constructor(readonly reason: NodeAiSignRefusal) {
		super(`node AI signing refused: ${reason}`);
		this.name = "NodeAiSignRefusedError";
	}
}

export interface NodeAiSignerPort {
	/** The node AI wallet's public address (checksummed). Public data. */
	getAddress(): Promise<string>;
	/** Sign a wallet-bind SIWE message for THIS node. Throws `NodeAiSignRefusedError` for anything else. */
	signLogin(siweMessage: string): Promise<{ address: string; signature: string }>;
	/** Sign THIS node's epoch statement. Throws `NodeAiSignRefusedError` for anything else. */
	signEpochStatement(typedData: EIP712TypedData): Promise<{ address: string; signature: string }>;
}
