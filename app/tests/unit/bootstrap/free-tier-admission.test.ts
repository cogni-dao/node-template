// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import { checkPlatformModelAdmission } from "@/bootstrap/ai/free-tier-admission";
import { FreeTierNotEligiblePortError } from "@/ports";

const AGENT_1 = "11111111-1111-4111-8111-111111111111";
const AGENT_2 = "22222222-2222-4222-8222-222222222222";
const HUMAN_1 = "33333333-3333-4333-8333-333333333333";
const ORG_1 = "44444444-4444-4444-8444-444444444444";

function makeDeps(overrides?: {
	usesPlatformBilling?: boolean;
	isCatalogFree?: boolean;
	balance?: number;
	classes?: Record<
		string,
		"internal" | "external" | "human" | "system" | "unclassified"
	>;
}) {
	const log = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	};
	const assertChargeable = vi.fn().mockResolvedValue(undefined);
	const deps = {
		agentAuthority: {
			assertChargeable,
			principalClass: vi.fn(
				async (id: string) => overrides?.classes?.[id] ?? "external",
			),
		},
		providerResolver: {
			resolve: () => ({
				usesPlatformBilling: overrides?.usesPlatformBilling ?? true,
				isCatalogFree: async () => overrides?.isCatalogFree ?? true,
				requiresPlatformCredits: async () =>
					!(overrides?.isCatalogFree ?? true),
			}),
		},
		accountsForUser: () =>
			({
				getBalance: async () => overrides?.balance ?? 0,
			}) as never,
		log: log as never,
	};
	return { deps, log, assertChargeable };
}

describe("checkPlatformModelAdmission", () => {
	it("skips platform billing checks for BYO providers", async () => {
		const { deps, assertChargeable } = makeDeps({ usesPlatformBilling: false });
		await checkPlatformModelAdmission(deps as never, {
			modelRef: { providerKey: "codex", modelId: "gpt-5" },
			billingAccountId: "ba-1",
			balanceScopeUserId: HUMAN_1,
			actorUserId: HUMAN_1,
			triggerKind: "interactive",
			billToSource: "own",
			payerOwnerUserId: HUMAN_1,
			messages: [{ role: "user", content: "hi" }],
		});
		expect(assertChargeable).not.toHaveBeenCalled();
	});

	it("denies unbound external agent on free model and emits ai.free_tier.refused", async () => {
		const { deps, log } = makeDeps({
			isCatalogFree: true,
			balance: 100,
			classes: { [AGENT_1]: "external" },
		});
		await expect(
			checkPlatformModelAdmission(deps as never, {
				modelRef: { providerKey: "platform", modelId: "free-model" },
				billingAccountId: "ba-1",
				balanceScopeUserId: AGENT_1,
				actorUserId: AGENT_1,
				triggerKind: "interactive",
				billToSource: "own",
				payerOwnerUserId: AGENT_1,
				messages: [{ role: "user", content: "hi" }],
				reqId: "req-1",
			}),
		).rejects.toMatchObject({
			name: "FreeTierNotEligiblePortError",
			code: "agent_free_tier_not_eligible",
		});
		expect(log.info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "ai.free_tier.refused",
				code: "agent_free_tier_not_eligible",
			}),
			"ai.free_tier.refused",
		);
	});

	it("prevents AI-to-AI payer binding spoofing while allowing human-bound and org/service free tier", async () => {
		const { deps } = makeDeps({
			isCatalogFree: true,
			balance: 0,
			classes: {
				[AGENT_1]: "external",
				[AGENT_2]: "external",
				[HUMAN_1]: "human",
			},
		});

		await expect(
			checkPlatformModelAdmission(deps as never, {
				modelRef: { providerKey: "platform", modelId: "free-model" },
				billingAccountId: "ba-agent-2",
				balanceScopeUserId: AGENT_2,
				actorUserId: AGENT_1,
				triggerKind: "interactive",
				billToSource: "binding",
				payerOwnerUserId: AGENT_2,
				messages: [{ role: "user", content: "hi" }],
			}),
		).rejects.toBeInstanceOf(FreeTierNotEligiblePortError);

		await expect(
			checkPlatformModelAdmission(deps as never, {
				modelRef: { providerKey: "platform", modelId: "free-model" },
				billingAccountId: "ba-human-1",
				balanceScopeUserId: HUMAN_1,
				actorUserId: AGENT_1,
				triggerKind: "interactive",
				billToSource: "binding",
				payerOwnerUserId: HUMAN_1,
				messages: [{ role: "user", content: "hi" }],
			}),
		).resolves.toBeUndefined();

		for (const billToSource of ["org", "service"] as const) {
			await expect(
				checkPlatformModelAdmission(deps as never, {
					modelRef: { providerKey: "platform", modelId: "free-model" },
					billingAccountId: "ba-org",
					balanceScopeUserId: ORG_1,
					actorUserId: AGENT_1,
					triggerKind: "interactive",
					billToSource,
					payerOwnerUserId: ORG_1,
					messages: [{ role: "user", content: "hi" }],
				}),
			).resolves.toBeUndefined();
		}
	});

	it("denies non-system scheduled free platform models", async () => {
		const { deps } = makeDeps({
			isCatalogFree: true,
			balance: 500,
			classes: { [HUMAN_1]: "human" },
		});
		await expect(
			checkPlatformModelAdmission(deps as never, {
				modelRef: { providerKey: "platform", modelId: "free-model" },
				billingAccountId: "ba-human",
				balanceScopeUserId: HUMAN_1,
				actorUserId: HUMAN_1,
				triggerKind: "scheduled",
				billToSource: "own",
				payerOwnerUserId: HUMAN_1,
				messages: [{ role: "user", content: "run" }],
			}),
		).rejects.toMatchObject({
			code: "schedule_free_tier_not_allowed",
		});
	});
});
