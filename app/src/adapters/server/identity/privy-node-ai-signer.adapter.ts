// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/identity/privy-node-ai-signer`
 * Purpose: Privy server-wallet adapter for the node AI's dedicated wallet (NodeAiSignerPort): one wallet-bind SIWE message and this
 *   node's epoch statements, signed through the Privy app the node already runs (`PRIVY_APP_ID` / `PRIVY_APP_SECRET`).
 * Scope: Finds the dedicated wallet in Privy by address, checks every pin, then asks Privy to sign. Holds no Ethereum key and does not
 *   touch the operator wallet or the operator-wallet package.
 * Invariants: OWN_DOMAIN_ONLY, OWN_EPOCH_ONLY, NOT_THE_OPERATOR_WALLET (the constructor refuses the operator address and signing key;
 *   the wallet lookup re-checks it), NO_GENERIC_SIGNING, KEY_NEVER_IN_APP (Privy holds the Ethereum key; the app holds the wallet's
 *   authorization key, a recorded v0 exception: task.0240).
 * Side-effects: IO (Privy API: wallet list, personal_sign, eth_signTypedData_v4)
 * Links: app/src/ports/node-ai-signer.port.ts, https://node-template.cognidao.org/knowledge/node-ai-wallet
 * @internal
 */

import {
	ATTRIBUTION_STATEMENT_TYPES,
	EIP712_DOMAIN_NAME,
	EIP712_DOMAIN_VERSION,
	type EIP712TypedData,
} from "@cogni/attribution-ledger";
import { PrivyClient } from "@privy-io/node";
import { SiweMessage } from "siwe";
import { getAddress } from "viem";

import {
	NodeAiSignRefusedError,
	type NodeAiSignerPort,
} from "@/ports/node-ai-signer.port";

/** The slice of the Privy SDK this adapter uses, so a test can fake it without the network. */
export interface PrivyNodeAiClient {
	listWallets(): AsyncIterable<{ id: string; address: string }>;
	signMessage(walletId: string, message: string): Promise<string>;
	signTypedData(walletId: string, typedData: EIP712TypedData): Promise<string>;
}

export function privyNodeAiClient(cfg: {
	appId: string;
	appSecret: string;
	/** The node AI wallet's own authorization key. */
	signingKey: string;
	/** Authorization keys it must never use: the operator wallet's (PRIVY_SIGNING_KEY). */
	forbiddenSigningKeys: readonly (string | undefined)[];
}): PrivyNodeAiClient {
	const key = cfg.signingKey.trim();
	// Compare the key material, not its spelling: `wallet-auth:` is an optional prefix and whitespace is noise.
	const material = (k: string) => k.trim().replace(/^wallet-auth:/, "").trim();
	if (
		!material(key) ||
		cfg.forbiddenSigningKeys.some(
			(f) => f !== undefined && material(f) === material(key),
		)
	) {
		throw new Error(
			"[NodeAiSigner] NOT_THE_OPERATOR_WALLET: the node AI wallet must use its own non-empty authorization key, not the operator's",
		);
	}
	const client = new PrivyClient({
		appId: cfg.appId,
		appSecret: cfg.appSecret,
	});
	const authorization_context = { authorization_private_keys: [key] };
	return {
		listWallets: () => client.wallets().list(),
		signMessage: async (walletId, message) =>
			(
				await client
					.wallets()
					.ethereum()
					.signMessage(walletId, { message, authorization_context })
			).signature,
		signTypedData: async (walletId, typedData) =>
			(
				await client
					.wallets()
					.ethereum()
					.signTypedData(walletId, {
						params: {
							typed_data: {
								domain: { ...typedData.domain },
								types: typedData.types as unknown as Record<
									string,
									Array<{ name: string; type: string }>
								>,
								primary_type: typedData.primaryType,
								message: { ...typedData.message },
							},
						},
						authorization_context,
					})
			).signature,
	};
}

export interface PrivyNodeAiSignerConfig {
	client: PrivyNodeAiClient;
	/** The dedicated node AI wallet (public address). */
	walletAddress: string;
	/** This node's own domain (host), the only SIWE domain it signs. */
	domain: string;
	/** The SIWE statement every wallet-bind message carries (`WALLET_BIND_STATEMENT`). */
	bindStatement: string;
	/** Addresses it must never sign with: the operator wallet. */
	forbiddenAddresses: readonly string[];
	/** This node's chain id, for SIWE and the EIP-712 domain. */
	chainId: number;
	/** This node's identity, pinned into every epoch statement it signs. */
	nodeId: string;
	scopeId: string;
	deploymentEnvironment: string;
}

export class PrivyNodeAiSigner implements NodeAiSignerPort {
	private readonly address: string;
	private readonly domain: string;
	private walletId: Promise<string> | undefined;

	constructor(private readonly cfg: PrivyNodeAiSignerConfig) {
		this.address = getAddress(cfg.walletAddress);
		this.domain = cfg.domain.trim().toLowerCase();
		if (!this.domain) {
			throw new Error("[NodeAiSigner] the node domain is required");
		}
		if (this.isForbidden(this.address)) {
			throw new Error(
				"[NodeAiSigner] NOT_THE_OPERATOR_WALLET: the node AI wallet must not be the operator wallet",
			);
		}
	}

	private uriHost(uri: string): string | null {
		try {
			return new URL(uri).host.toLowerCase();
		} catch {
			return null;
		}
	}

	private isForbidden(address: string): boolean {
		return this.cfg.forbiddenAddresses.some(
			(f) => getAddress(f.trim()) === getAddress(address),
		);
	}

	async getAddress(): Promise<string> {
		return this.address;
	}

	async signLogin(
		siweMessage: string,
	): Promise<{ address: string; signature: string }> {
		let parsed: SiweMessage;
		try {
			parsed = new SiweMessage(siweMessage);
		} catch {
			throw new NodeAiSignRefusedError("malformed_message");
		}
		if (parsed.domain.toLowerCase() !== this.domain)
			throw new NodeAiSignRefusedError("foreign_domain");
		if (this.uriHost(parsed.uri) !== this.domain)
			throw new NodeAiSignRefusedError("foreign_uri");
		if (parsed.resources?.length)
			throw new NodeAiSignRefusedError("unexpected_resources");
		if (parsed.chainId !== this.cfg.chainId)
			throw new NodeAiSignRefusedError("foreign_chain");
		if (getAddress(parsed.address) !== this.address)
			throw new NodeAiSignRefusedError("address_mismatch");
		// Login messages carry a different statement, so the key never makes a session.
		if (parsed.statement !== this.cfg.bindStatement)
			throw new NodeAiSignRefusedError("not_a_bind_message");
		const walletId = await this.resolveWalletId();
		const signature = await this.cfg.client.signMessage(walletId, siweMessage);
		return { address: this.address, signature };
	}

	async signEpochStatement(
		typedData: EIP712TypedData,
	): Promise<{ address: string; signature: string }> {
		if (typedData.primaryType !== "AttributionStatement")
			throw new NodeAiSignRefusedError("foreign_primary_type");
		const { domain, message, types } = typedData;
		if (
			domain.name !== EIP712_DOMAIN_NAME ||
			domain.version !== EIP712_DOMAIN_VERSION ||
			Object.keys(domain).length !== 3 ||
			JSON.stringify(types) !== JSON.stringify(ATTRIBUTION_STATEMENT_TYPES)
		)
			throw new NodeAiSignRefusedError("foreign_eip712_domain");
		if (domain.chainId !== this.cfg.chainId)
			throw new NodeAiSignRefusedError("foreign_chain");
		if (message.nodeId !== this.cfg.nodeId)
			throw new NodeAiSignRefusedError("foreign_node");
		if (message.scopeId !== this.cfg.scopeId)
			throw new NodeAiSignRefusedError("foreign_scope");
		if (message.deploymentEnvironment !== this.cfg.deploymentEnvironment)
			throw new NodeAiSignRefusedError("foreign_environment");
		const walletId = await this.resolveWalletId();
		const signature = await this.cfg.client.signTypedData(walletId, typedData);
		return { address: this.address, signature };
	}

	private resolveWalletId(): Promise<string> {
		this.walletId ??= this.findWalletId().catch((error) => {
			this.walletId = undefined; // allow retry
			throw error;
		});
		return this.walletId;
	}

	private async findWalletId(): Promise<string> {
		for await (const wallet of this.cfg.client.listWallets()) {
			const found = getAddress(wallet.address);
			if (found !== this.address) continue;
			if (this.isForbidden(found))
				throw new Error("[NodeAiSigner] NOT_THE_OPERATOR_WALLET");
			return wallet.id;
		}
		throw new Error(
			`[NodeAiSigner] Privy has no wallet matching ${this.address}; create the dedicated node AI wallet first`,
		);
	}
}
