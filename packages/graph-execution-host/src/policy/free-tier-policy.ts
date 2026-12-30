// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/graph-execution-host/policy/free-tier-policy`
 * Purpose: Pure node-local admission policy for shared-LiteLLM platform models.
 * Scope: Decides allow/deny with machine-readable refusal codes; performs no IO.
 * Invariants:
 *   - PURE_LIBRARY: no env vars, no DB calls, no process lifecycle.
 *   - Negative balance denies ALL platform model calls, including catalog-free models.
 *   - Non-system scheduled runs never use free tier and require positive funded balance.
 *   - Unbound external AI agents never use free tier; bound human, org, or org service payers may.
 *   - `unclassified` principals never use free tier.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/credit-pricing-billing
 * @public
 */

export type FreeTierTriggerKind = "interactive" | "webhook" | "scheduled";

export type FreeTierActorClass =
	| "internal"
	| "external"
	| "human"
	| "system"
	| "unclassified";

export type FreeTierPayerKind =
	| "own"
	| "bound_human"
	| "bound_non_human"
	| "org"
	| "service";

export type FreeTierRefusalCode =
	| "negative_balance"
	| "schedule_free_tier_not_allowed"
	| "agent_free_tier_not_eligible"
	| "free_tier_not_eligible"
	| "insufficient_credits";

export interface PlatformFreeTierPolicyInput {
	readonly triggerKind: FreeTierTriggerKind;
	readonly actorClass: FreeTierActorClass;
	readonly payerKind: FreeTierPayerKind;
	readonly isCatalogFree: boolean;
	readonly balanceCredits: bigint;
	readonly estimatedCostCredits: bigint;
}

export type PlatformFreeTierPolicyDecision =
	| { readonly allow: true }
	| {
			readonly allow: false;
			readonly code: FreeTierRefusalCode;
			readonly reason: string;
	  };

/** Evaluate node-local admission for a platform (LiteLLM) model execution. */
export function evaluatePlatformFreeTierPolicy(
	input: PlatformFreeTierPolicyInput,
): PlatformFreeTierPolicyDecision {
	if (input.balanceCredits < 0n) {
		return {
			allow: false,
			code: "negative_balance",
			reason: "Negative credit balance blocks platform model execution",
		};
	}

	if (input.triggerKind === "scheduled") {
		if (input.isCatalogFree) {
			if (input.actorClass === "system") {
				return { allow: true };
			}
			return {
				allow: false,
				code: "schedule_free_tier_not_allowed",
				reason:
					"Scheduled runs cannot use free platform models; select a paid model with a funded balance",
			};
		}

		const requiredCredits =
			input.estimatedCostCredits > 0n ? input.estimatedCostCredits : 1n;
		if (input.balanceCredits <= 0n || input.balanceCredits < requiredCredits) {
			return {
				allow: false,
				code: "insufficient_credits",
				reason: "Scheduled paid model runs require a funded credit balance",
			};
		}
		return { allow: true };
	}

	if (input.isCatalogFree) {
		if (input.actorClass === "human" || input.actorClass === "system") {
			return { allow: true };
		}
		if (input.actorClass === "external") {
			if (
				input.payerKind === "bound_human" ||
				input.payerKind === "org" ||
				input.payerKind === "service"
			) {
				return { allow: true };
			}
			return {
				allow: false,
				code: "agent_free_tier_not_eligible",
				reason:
					"Unbound AI agents cannot use free platform models; fund credits or bind to a human or org payer",
			};
		}
		if (
			input.actorClass === "internal" &&
			(input.payerKind === "org" || input.payerKind === "service")
		) {
			return { allow: true };
		}
		return {
			allow: false,
			code: "free_tier_not_eligible",
			reason: "Caller is not eligible for free platform models",
		};
	}

	if (
		input.estimatedCostCredits > 0n &&
		input.balanceCredits < input.estimatedCostCredits
	) {
		return {
			allow: false,
			code: "insufficient_credits",
			reason: "Insufficient credit balance for this model",
		};
	}

	return { allow: true };
}
