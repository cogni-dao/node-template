// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants/wallet`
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

import { SiweMessage } from "siwe";
import { z } from "zod";

export type SiweVerifyResult =
	| {
			readonly ok: true;
			/** The address as signed (EIP-55, an input checksum). Display only: users.wallet_address keeps this form. */
			readonly address: string;
			/** The canonical wallet key: lowercase. Every binding write and comparison uses this. */
			readonly walletKey: string;
			/** The nonce inside the signed message. */
			readonly nonce: string;
	  }
	| { readonly ok: false; readonly error: string };

/** The address a message claims, for logs before verification; null when the message does not parse. */
export function siweMessageAddress(message: string): string | null {
	try {
		return new SiweMessage(message).address;
	} catch {
		return null;
	}
}

/**
 * Verify a SIWE message and signature. Pass `nonce` to require an exact match (login: the CSRF token); omit it when the
 * caller redeems the nonce from its own store afterwards (wallet bind). `pinned` ties the message to what this node issued
 * (chain, uri origin, no resources); login does not pass it, so it verifies exactly as before.
 */
export async function verifySiwe(input: {
	message: string;
	signature: string;
	domain: string;
	nonce?: string;
	pinned?: { readonly chainId: number; readonly uri: string };
}): Promise<SiweVerifyResult> {
	try {
		const siwe = new SiweMessage(input.message);
		const result = await siwe.verify(
			{
				signature: input.signature,
				domain: input.domain,
				...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
			},
			{ suppressExceptions: true },
		);
		if (!result.success) {
			return {
				ok: false,
				error: String(result.error?.type ?? "verification_failed"),
			};
		}
		if (input.pinned) {
			if (siwe.chainId !== input.pinned.chainId) {
				return { ok: false, error: "chain_id_mismatch" };
			}
			if (new URL(siwe.uri).origin !== new URL(input.pinned.uri).origin) {
				return { ok: false, error: "uri_mismatch" };
			}
			if ((siwe.resources?.length ?? 0) > 0) {
				return { ok: false, error: "resources_not_allowed" };
			}
		}
		const { address, nonce } = result.data;
		return {
			ok: true,
			address,
			walletKey: address.toLowerCase(),
			nonce,
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : "invalid_message",
		};
	}
}

export interface WalletTransaction {
	consumeNonce(input: {
		nonce: string;
		userId: string;
		now: Date;
		provider: "wallet";
	}): Promise<boolean>;
	findWalletBinding(address: string): Promise<{ userId: string } | null>;
	createWalletBinding(input: {
		userId: string;
		address: string;
		evidence: Record<string, unknown>;
	}): Promise<boolean>;
}

/** Replacement and transaction must serialize against each other per user. */
export interface WalletRepository {
	insertNonce(input: {
		nonce: string;
		userId: string;
		expiresAt: Date;
		provider: "wallet";
	}): Promise<void>;
	transaction<T>(run: (tx: WalletTransaction) => Promise<T>): Promise<T>;
}

export function createWalletBindingService(deps: {
	repository: WalletRepository;
	clock: { now(): string | number | Date };
	createNonceId(): string;
	issued: {
		readonly domain: string;
		readonly uri: string;
		readonly chainId: number;
	};
}) {
	const issued = { ...deps.issued };
	return {
		async challenge(userId: string) {
			const nonce = deps.createNonceId().replace(/-/g, "");
			const now = new Date(deps.clock.now());
			const expiresAt = new Date(now.getTime() + 10 * 60 * 1000);
			await deps.repository.insertNonce({
				nonce,
				userId,
				expiresAt,
				provider: "wallet",
			});
			return {
				nonce,
				expiresAt,
				message: {
					...issued,
					version: "1" as const,
					nonce,
					statement: "Bind this wallet to my account on this node.",
					issuedAt: now.toISOString(),
					expirationTime: expiresAt.toISOString(),
				},
			};
		},
		async bind(input: {
			userId: string;
			message: string;
			signature: string;
			evidence: Record<string, unknown>;
		}) {
			const verified = await verifySiwe({
				message: input.message,
				signature: input.signature,
				domain: issued.domain,
				pinned: issued,
			});
			if (!verified.ok)
				return { status: "invalid_signature" as const, error: verified.error };
			const status = await deps.repository.transaction(async (tx) => {
				if (
					!(await tx.consumeNonce({
						nonce: verified.nonce,
						userId: input.userId,
						now: new Date(deps.clock.now()),
						provider: "wallet",
					}))
				)
					return "invalid_nonce" as const;
				let owner = await tx.findWalletBinding(verified.walletKey);
				if (owner)
					return owner.userId === input.userId
						? ("already_bound" as const)
						: ("already_linked" as const);
				const created = await tx.createWalletBinding({
					userId: input.userId,
					address: verified.walletKey,
					evidence: input.evidence,
				});
				if (created) return "created" as const;
				owner = await tx.findWalletBinding(verified.walletKey);
				if (!owner) throw new Error("Wallet binding conflict without an owner");
				return owner.userId === input.userId
					? ("already_bound" as const)
					: ("already_linked" as const);
			});
			return { status, address: verified.walletKey };
		},
	};
}

/** Stable terminal events owned by the wallet operation, emitted by the host. */
export const WALLET_EVENTS = {
	challenge: "identity.wallet.challenge.complete",
	bind: "identity.wallet.bind.complete",
} as const;

type WalletActor = { userId: string; via?: string };
type WalletService = ReturnType<typeof createWalletBindingService>;

/** Framework-independent challenge response; unexpected failures propagate to the host. */
export async function walletChallengeHttp(
	challenge: WalletService["challenge"],
	actor: WalletActor,
) {
	const { nonce, expiresAt, message } = await challenge(actor.userId);
	return {
		status: 200,
		body: { nonce, expiresAt: expiresAt.toISOString(), message },
		event: { name: WALLET_EVENTS.challenge, ...actor, status: 200, outcome: "success" as const },
	};
}

const walletBindBody = z.object({ message: z.string().min(1), signature: z.string().min(1) }).strict();

/** Framework-independent bind response; never include request bodies or verification errors in events. */
export async function walletBindHttp(
	bind: WalletService["bind"],
	actor: WalletActor,
	input: { json: true; body: unknown } | { json: false },
	evidence: () => Record<string, unknown>,
) {
	const refused = (status: number, errorCode: string, body: unknown) => ({
		status, body,
		event: { name: WALLET_EVENTS.bind, ...actor, status, outcome: "error" as const, errorCode },
	});
	if (!input.json) return refused(400, "invalid_json", { error: "Invalid JSON body" });
	const parsed = walletBindBody.safeParse(input.body);
	if (!parsed.success) return refused(400, "invalid_body", { error: "Invalid request body", details: parsed.error.issues });
	const result = await bind({ userId: actor.userId, ...parsed.data, evidence: evidence() });
	if (result.status === "invalid_signature") return refused(401, result.status, { errorCode: result.status });
	if (result.status === "invalid_nonce") return refused(400, result.status, { errorCode: result.status });
	if (result.status === "already_linked") return refused(409, result.status, { errorCode: result.status });
	const created = result.status === "created";
	return {
		status: 200,
		body: { address: result.address, bound: true, created },
		event: { name: WALLET_EVENTS.bind, ...actor, status: 200, outcome: "success" as const, created },
	};
}
