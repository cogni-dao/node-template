// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_facades/payments/funding-account.server`
 * Purpose: The one place a payment route names the account it credits: the caller's own account, or an org account identity admits.
 * Scope: Server-only. Delegates the org decision to identity (`resolveFundingAccount`, org:admin only); holds no role logic, no payment logic.
 * Invariants: ONE_LEDGER_MANY_RAILS (every rail names its account here); the caller's own path is unchanged; an org account is written under the org user's row-level-security scope.
 * Side-effects: IO (identity lookup, billing account read)
 * Links: https://node-template.cognidao.org/knowledge/org-funding-design
 * @public
 */

import { OrgAccountError } from "@cogni/agent-grants/org-accounts";
import { toUserId, type UserId } from "@cogni/ids";
import type { SessionUser } from "@cogni/node-shared";
import type { Container } from "@/bootstrap/container";
import { AuthUserNotFoundError } from "@/features/payments/errors";
import { getOrCreateBillingAccountForUser } from "@/lib/auth/mapping";

/**
 * Resolve the caller's paying wallet from `user_bindings` first, falling back
 * to the session wallet when no binding is returned (e.g., seeded test users).
 */
export async function resolveBoundWallet(
	container: Container,
	sessionUser: SessionUser,
): Promise<string | null> {
	const boundWallets = container.agentAuthority?.boundWallets
		? await container.agentAuthority.boundWallets(sessionUser.id)
		: [];
	const sessionWallet = sessionUser.walletAddress?.toLowerCase();
	if (boundWallets.length > 0) {
		if (sessionWallet && boundWallets.includes(sessionWallet)) {
			return sessionUser.walletAddress ?? boundWallets[0] ?? null;
		}
		return boundWallets[0] ?? null;
	}
	return sessionUser.walletAddress ?? null;
}

/**
 * The account a payment credits and the user whose row-level-security scope writes it.
 * No `billingAccountId`: the caller's own account (unchanged). An org account: identity's
 * `resolveFundingAccount` decides (org:admin only) and names the scope; billing holds no role logic.
 */
export async function resolvePaymentAccount(
	container: Container,
	sessionUser: SessionUser,
	billingAccountId: string | undefined,
): Promise<{
	rlsUserId: UserId;
	billingAccount: Awaited<ReturnType<typeof getOrCreateBillingAccountForUser>>;
	orgFunding: boolean;
}> {
	let scope = sessionUser.id;
	if (billingAccountId) {
		// Org funding is a person's act: a bearer agent (API key) never funds or reads an org's payments.
		if (sessionUser.via !== "session") {
			throw new OrgAccountError(
				"not_allowed",
				"not allowed to fund this account",
			);
		}
		const funding = await container.agentAuthority.resolveFundingAccount({
			userId: sessionUser.id,
			billingAccountId,
		});
		scope = funding.chargeScopeUserId;
	}
	const rlsUserId = toUserId(scope);
	const own = scope === sessionUser.id;
	const ownWallet = own
		? await resolveBoundWallet(container, sessionUser)
		: null;
	try {
		const billingAccount = await getOrCreateBillingAccountForUser(
			container.accountsForUser(rlsUserId),
			{
				userId: scope,
				...(ownWallet ? { walletAddress: ownWallet } : {}),
			},
		);
		if (billingAccountId && billingAccount.id !== billingAccountId) {
			throw new OrgAccountError(
				"not_allowed",
				"not allowed to fund this account",
			);
		}
		return { rlsUserId, billingAccount, orgFunding: !own };
	} catch (error) {
		// Check for FK constraint violation (user not found in DB)
		// Drizzle wraps Postgres errors - constraint name is in cause.message
		if (
			error &&
			typeof error === "object" &&
			((error instanceof Error &&
				error.message.includes("billing_accounts_owner_user_id_users_id_fk")) ||
				("cause" in error &&
					error.cause instanceof Error &&
					error.cause.message.includes(
						"billing_accounts_owner_user_id_users_id_fk",
					)))
		) {
			throw new AuthUserNotFoundError(sessionUser.id);
		}
		throw error;
	}
}
