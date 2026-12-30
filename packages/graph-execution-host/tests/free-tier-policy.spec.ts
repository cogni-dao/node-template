// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	evaluatePlatformFreeTierPolicy,
	type PlatformFreeTierPolicyInput,
} from "../src/policy/free-tier-policy";

const base: PlatformFreeTierPolicyInput = {
	triggerKind: "interactive",
	actorClass: "human",
	payerKind: "own",
	isCatalogFree: true,
	balanceCredits: 0n,
	estimatedCostCredits: 0n,
};

describe("evaluatePlatformFreeTierPolicy", () => {
	it("denies negative balance for every actor, trigger, and free/paid model", () => {
		for (const triggerKind of [
			"interactive",
			"webhook",
			"scheduled",
		] as const) {
			for (const actorClass of [
				"human",
				"external",
				"internal",
				"system",
				"unclassified",
			] as const) {
				for (const isCatalogFree of [true, false]) {
					expect(
						evaluatePlatformFreeTierPolicy({
							...base,
							triggerKind,
							actorClass,
							isCatalogFree,
							balanceCredits: -1n,
						}),
					).toMatchObject({ allow: false, code: "negative_balance" });
				}
			}
		}
	});

	it("allows system scheduled free runs with non-negative balance and paid with sufficient balance", () => {
		expect(
			evaluatePlatformFreeTierPolicy({
				...base,
				triggerKind: "scheduled",
				actorClass: "system",
				isCatalogFree: true,
				balanceCredits: 0n,
			}),
		).toEqual({ allow: true });

		expect(
			evaluatePlatformFreeTierPolicy({
				...base,
				triggerKind: "scheduled",
				actorClass: "system",
				isCatalogFree: false,
				balanceCredits: 10n,
				estimatedCostCredits: 10n,
			}),
		).toEqual({ allow: true });

		expect(
			evaluatePlatformFreeTierPolicy({
				...base,
				triggerKind: "scheduled",
				actorClass: "system",
				isCatalogFree: false,
				balanceCredits: 0n,
				estimatedCostCredits: 10n,
			}),
		).toMatchObject({ allow: false, code: "insufficient_credits" });
	});

	it("denies free models on all non-system schedules", () => {
		for (const actorClass of [
			"human",
			"external",
			"internal",
			"unclassified",
		] as const) {
			expect(
				evaluatePlatformFreeTierPolicy({
					...base,
					triggerKind: "scheduled",
					actorClass,
					payerKind: "org",
					isCatalogFree: true,
					balanceCredits: 1000n,
				}),
			).toMatchObject({
				allow: false,
				code: "schedule_free_tier_not_allowed",
			});
		}
	});

	it("requires positive funded balance >= est on paid non-system schedules", () => {
		expect(
			evaluatePlatformFreeTierPolicy({
				...base,
				triggerKind: "scheduled",
				actorClass: "human",
				isCatalogFree: false,
				balanceCredits: 0n,
				estimatedCostCredits: 0n,
			}),
		).toMatchObject({ allow: false, code: "insufficient_credits" });

		expect(
			evaluatePlatformFreeTierPolicy({
				...base,
				triggerKind: "scheduled",
				actorClass: "external",
				isCatalogFree: false,
				balanceCredits: 4n,
				estimatedCostCredits: 5n,
			}),
		).toMatchObject({ allow: false, code: "insufficient_credits" });

		expect(
			evaluatePlatformFreeTierPolicy({
				...base,
				triggerKind: "scheduled",
				actorClass: "external",
				isCatalogFree: false,
				balanceCredits: 5n,
				estimatedCostCredits: 5n,
			}),
		).toEqual({ allow: true });
	});

	it("denies unbound or AI-bound external agents on free models and allows human/org/service payers", () => {
		for (const triggerKind of ["interactive", "webhook"] as const) {
			for (const payerKind of ["own", "bound_non_human"] as const) {
				expect(
					evaluatePlatformFreeTierPolicy({
						...base,
						triggerKind,
						actorClass: "external",
						payerKind,
						isCatalogFree: true,
						balanceCredits: 500n,
					}),
				).toMatchObject({
					allow: false,
					code: "agent_free_tier_not_eligible",
				});
			}

			for (const payerKind of ["bound_human", "org", "service"] as const) {
				expect(
					evaluatePlatformFreeTierPolicy({
						...base,
						triggerKind,
						actorClass: "external",
						payerKind,
						isCatalogFree: true,
						balanceCredits: 0n,
					}),
				).toEqual({ allow: true });
			}
		}
	});

	it("allows external agents on paid models when funded and preserves human/system free tier", () => {
		expect(
			evaluatePlatformFreeTierPolicy({
				...base,
				actorClass: "external",
				payerKind: "own",
				isCatalogFree: false,
				balanceCredits: 20n,
				estimatedCostCredits: 10n,
			}),
		).toEqual({ allow: true });

		expect(
			evaluatePlatformFreeTierPolicy({
				...base,
				actorClass: "human",
				payerKind: "own",
				isCatalogFree: true,
				balanceCredits: 0n,
			}),
		).toEqual({ allow: true });
	});

	it("handles internal and unclassified actors on free models strictly", () => {
		expect(
			evaluatePlatformFreeTierPolicy({
				...base,
				actorClass: "internal",
				payerKind: "own",
				isCatalogFree: true,
			}),
		).toMatchObject({ allow: false, code: "free_tier_not_eligible" });

		expect(
			evaluatePlatformFreeTierPolicy({
				...base,
				actorClass: "internal",
				payerKind: "bound_human",
				isCatalogFree: true,
			}),
		).toMatchObject({ allow: false, code: "free_tier_not_eligible" });

		for (const payerKind of ["org", "service"] as const) {
			expect(
				evaluatePlatformFreeTierPolicy({
					...base,
					actorClass: "internal",
					payerKind,
					isCatalogFree: true,
				}),
			).toEqual({ allow: true });

			expect(
				evaluatePlatformFreeTierPolicy({
					...base,
					actorClass: "unclassified",
					payerKind,
					isCatalogFree: true,
				}),
			).toMatchObject({ allow: false, code: "free_tier_not_eligible" });
		}
	});
});
