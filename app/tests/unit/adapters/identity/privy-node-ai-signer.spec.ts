// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/identity/privy-node-ai-signer`
 * Purpose: The node AI signer's pins (task.0142): it signs only a wallet-bind SIWE message for this node and only this node's epoch
 *   statement, and never with the operator wallet. Privy is faked; every refusal must happen before Privy is asked.
 * Side-effects: none
 */

import {
	buildEIP712TypedData,
	type EIP712TypedData,
} from "@cogni/attribution-ledger";
import { SiweMessage } from "siwe";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import {
	type PrivyNodeAiClient,
	PrivyNodeAiSigner,
	privyNodeAiClient,
} from "@/adapters/server/identity/privy-node-ai-signer.adapter";
import { WALLET_BIND_STATEMENT } from "@/shared/identity/siwe-verify";

const NODE_DOMAIN = "node.example.com";
const CHAIN = 8453;
const NODE_ID = "4ff8eac1-0000-4000-a000-000000000001";
const SCOPE_ID = "5aa1c0de-0000-4000-a000-000000000002";
const ENV = "candidate-a";
const AI = newAddress();
const OPERATOR = newAddress();

function newAddress(): string {
	return privateKeyToAccount(generatePrivateKey()).address;
}

function siwe(
	over: {
		domain?: string;
		uri?: string;
		address?: string;
		chainId?: number;
		resources?: string[];
		statement?: string;
	} = {},
): string {
	const domain = over.domain ?? NODE_DOMAIN;
	return new SiweMessage({
		domain,
		address: over.address ?? AI,
		statement: over.statement ?? WALLET_BIND_STATEMENT,
		uri: over.uri ?? `https://${domain}`,
		version: "1",
		chainId: over.chainId ?? CHAIN,
		nonce: "abcdefgh12345678",
		...(over.resources ? { resources: over.resources } : {}),
	}).prepareMessage();
}

function statement(
	over: Partial<{
		nodeId: string;
		scopeId: string;
		deploymentEnvironment: "candidate-a" | "preview" | "production";
		chainId: number;
	}> = {},
): EIP712TypedData {
	return buildEIP712TypedData({
		nodeId: over.nodeId ?? NODE_ID,
		scopeId: over.scopeId ?? SCOPE_ID,
		epochId: "7",
		deploymentEnvironment: over.deploymentEnvironment ?? ENV,
		finalAllocationSetHash: "ab".repeat(32),
		poolTotalCredits: "1000",
		chainId: over.chainId ?? CHAIN,
	});
}

function fakeClient(wallets: Array<{ id: string; address: string }>) {
	const signMessage = vi.fn(async () => "0xsig");
	const signTypedData = vi.fn(async () => "0xtyped");
	const client: PrivyNodeAiClient = {
		listWallets: async function* () {
			yield* wallets;
		},
		signMessage,
		signTypedData,
	};
	return { client, signMessage, signTypedData };
}

function signer() {
	const fake = fakeClient([
		{ id: "op-wallet", address: OPERATOR },
		{ id: "ai-wallet", address: AI },
	]);
	return {
		...fake,
		signer: new PrivyNodeAiSigner({
			client: fake.client,
			walletAddress: AI,
			domain: NODE_DOMAIN,
			bindStatement: WALLET_BIND_STATEMENT,
			chainId: CHAIN,
			nodeId: NODE_ID,
			scopeId: SCOPE_ID,
			deploymentEnvironment: ENV,
			forbiddenAddresses: [OPERATOR],
		}),
	};
}

describe("node AI signer: wallet-bind message", () => {
	it.each([
		["another domain", { domain: "evil.example.org" }, "foreign_domain"],
		["another chain", { chainId: 1 }, "foreign_chain"],
		["a uri on another host", { uri: "https://evil.example.org/login" }, "foreign_uri"],
		["resources", { resources: ["https://evil.example.org/grant"] }, "unexpected_resources"],
		["another address", { address: OPERATOR }, "address_mismatch"],
		["the login statement, so the key never makes a session", { statement: "Sign in with Ethereum to the app." }, "not_a_bind_message"],
	] as const)("refuses %s, and never asks Privy", async (_name, over, reason) => {
		const { signer: s, signMessage } = signer();
		await expect(s.signLogin(siwe(over))).rejects.toMatchObject({ reason });
		expect(signMessage).not.toHaveBeenCalled();
	});

	it("refuses a message that does not parse", async () => {
		const { signer: s } = signer();
		await expect(s.signLogin("not a siwe message")).rejects.toMatchObject({ reason: "malformed_message" });
	});

	it("signs this node's bind message with the dedicated wallet", async () => {
		const { signer: s, signMessage } = signer();
		expect(await s.signLogin(siwe())).toEqual({ address: AI, signature: "0xsig" });
		expect(signMessage).toHaveBeenCalledWith("ai-wallet", expect.any(String));
	});
});

describe("node AI signer: epoch statement", () => {
	it.each([
		["another node", { nodeId: "other-node" }, "foreign_node"],
		["another scope", { scopeId: "other-scope" }, "foreign_scope"],
		["another environment", { deploymentEnvironment: "production" as const }, "foreign_environment"],
		["another chain", { chainId: 1 }, "foreign_chain"],
	] as const)("refuses a statement for %s, and never asks Privy", async (_name, over, reason) => {
		const { signer: s, signTypedData } = signer();
		await expect(s.signEpochStatement(statement(over))).rejects.toMatchObject({ reason });
		expect(signTypedData).not.toHaveBeenCalled();
	});

	it("refuses typed data that is not an AttributionStatement", async () => {
		const { signer: s, signTypedData } = signer();
		const other = { ...statement(), primaryType: "Permit" } as unknown as EIP712TypedData;
		await expect(s.signEpochStatement(other)).rejects.toMatchObject({ reason: "foreign_primary_type" });
		expect(signTypedData).not.toHaveBeenCalled();
	});

	it("refuses a statement in another EIP-712 domain (name, version, extra field or types)", async () => {
		const { signer: s, signTypedData } = signer();
		const base = statement();
		for (const bad of [
			{ ...base, domain: { ...base.domain, name: "Other App" } },
			{ ...base, domain: { ...base.domain, version: "1" } },
			{ ...base, domain: { ...base.domain, verifyingContract: OPERATOR } },
			{ ...base, types: { AttributionStatement: [{ name: "to", type: "address" }] } },
		])
			await expect(s.signEpochStatement(bad as unknown as EIP712TypedData)).rejects.toMatchObject({
				reason: "foreign_eip712_domain",
			});
		expect(signTypedData).not.toHaveBeenCalled();
	});

	it("signs this node's own statement with the dedicated wallet", async () => {
		const { signer: s, signTypedData } = signer();
		expect(await s.signEpochStatement(statement())).toEqual({ address: AI, signature: "0xtyped" });
		expect(signTypedData).toHaveBeenCalledWith("ai-wallet", expect.objectContaining({ primaryType: "AttributionStatement" }));
	});
});

describe("node AI signer: never the operator wallet", () => {
	it("refuses to be built on the operator wallet address in any casing or padding", () => {
		const { client } = fakeClient([{ id: "op-wallet", address: OPERATOR }]);
		expect(
			() =>
				new PrivyNodeAiSigner({
					client,
					walletAddress: OPERATOR.toLowerCase(),
					domain: NODE_DOMAIN,
					bindStatement: WALLET_BIND_STATEMENT,
					chainId: CHAIN,
					nodeId: NODE_ID,
					scopeId: SCOPE_ID,
					deploymentEnvironment: ENV,
					forbiddenAddresses: [` ${OPERATOR.toUpperCase().replace("0X", "0x")} `],
				}),
		).toThrow(/NOT_THE_OPERATOR_WALLET/);
	});

	it("refuses the operator's Privy authorization key even with stray whitespace, and an empty key", () => {
		const base = { appId: "app", appSecret: "secret" };
		expect(() =>
			privyNodeAiClient({ ...base, signingKey: "wallet-auth:operator\n", forbiddenSigningKeys: ["wallet-auth:operator"] }),
		).toThrow(/NOT_THE_OPERATOR_WALLET/);
		// The same key with or without the optional `wallet-auth:` prefix is the same key.
		expect(() =>
			privyNodeAiClient({ ...base, signingKey: "operator-key", forbiddenSigningKeys: ["wallet-auth:operator-key"] }),
		).toThrow(/NOT_THE_OPERATOR_WALLET/);
		expect(() =>
			privyNodeAiClient({ ...base, signingKey: "wallet-auth:operator-key", forbiddenSigningKeys: [" operator-key "] }),
		).toThrow(/NOT_THE_OPERATOR_WALLET/);
		expect(() => privyNodeAiClient({ ...base, signingKey: "wallet-auth:", forbiddenSigningKeys: [] })).toThrow(
			/NOT_THE_OPERATOR_WALLET/,
		);
		expect(() => privyNodeAiClient({ ...base, signingKey: "  ", forbiddenSigningKeys: [] })).toThrow(
			/NOT_THE_OPERATOR_WALLET/,
		);
	});
});
