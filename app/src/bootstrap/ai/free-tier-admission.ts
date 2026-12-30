// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/ai/free-tier-admission`
 * Purpose: Shared node-local admission helper for platform (LiteLLM) model calls.
 * Scope: Resolves `actorClass` and `payerKind` via `agentAuthority`, verifies `assertChargeable`,
 *   checks `isCatalogFree`, runs `preflightCreditCheck`, and logs `ai.free_tier.refused`.
 * Invariants:
 *   - ONE_POLICY: `completionStream`, `/api/internal/graphs/{id}/runs`, and `DrizzleScheduleUserAdapter` share this path.
 *   - `bound_human` only when the bound account's owner classifies as `human` (prevents AI-to-AI binding spoofing).
 *   - BYO providers without `usesPlatformBilling = true` skip platform billing admission.
 * Side-effects: IO (DB reads via ports, structured event log on refusal)
 * Links: https://node-template.cognidao.org/knowledge/credit-pricing-billing
 * @internal
 */

import type { BillToSource } from "@cogni/agent-grants/org-accounts";
import type { ModelRef } from "@cogni/ai-core";
import type {
	FreeTierPayerKind,
	FreeTierTriggerKind,
} from "@cogni/graph-execution-host";
import { toUserId } from "@cogni/ids";
import type { Message } from "@cogni/node-core";
import type { Logger } from "pino";
import type { AgentToolAuthority } from "@/bootstrap/agent-authority";
import { preflightCreditCheck } from "@/features/ai/services/preflight-credit-check";
import {
	type AccountService,
	isFreeTierNotEligiblePortError,
	type ModelProviderResolverPort,
} from "@/ports";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

export interface PlatformAdmissionDeps {
	readonly agentAuthority: Pick<
		AgentToolAuthority,
		"assertChargeable" | "principalClass"
	>;
	readonly providerResolver: Pick<ModelProviderResolverPort, "resolve">;
	readonly accountsForUser: (
		userId: ReturnType<typeof toUserId>,
	) => AccountService;
	readonly log: Logger;
}

export async function resolveFreeTierPayerKind(
	agentAuthority: Pick<AgentToolAuthority, "principalClass">,
	source: BillToSource,
	payerOwnerUserId: string | null | undefined,
): Promise<FreeTierPayerKind> {
	if (source === "org") return "org";
	if (source === "service") return "service";
	if (source === "own") return "own";
	if (!payerOwnerUserId) return "bound_non_human";
	const ownerClass = await agentAuthority.principalClass(payerOwnerUserId);
	return ownerClass === "human" ? "bound_human" : "bound_non_human";
}

export async function checkPlatformModelAdmission(
	deps: PlatformAdmissionDeps,
	input: {
		readonly modelRef: ModelRef;
		readonly billingAccountId: string;
		readonly balanceScopeUserId: string;
		readonly actorUserId: string;
		readonly triggerKind: FreeTierTriggerKind;
		readonly billToSource: BillToSource;
		readonly payerOwnerUserId: string | null | undefined;
		readonly messages: readonly unknown[];
		readonly reqId?: string;
	},
): Promise<void> {
	const provider = deps.providerResolver.resolve(input.modelRef.providerKey);
	if (provider.usesPlatformBilling !== true) {
		return;
	}

	await deps.agentAuthority.assertChargeable(input.billingAccountId);

	const isCatalogFree = provider.isCatalogFree
		? await provider.isCatalogFree(input.modelRef)
		: !(await provider.requiresPlatformCredits(input.modelRef));
	const actorClass = await deps.agentAuthority.principalClass(
		input.actorUserId,
	);
	const payerKind = await resolveFreeTierPayerKind(
		deps.agentAuthority,
		input.billToSource,
		input.payerOwnerUserId,
	);

	try {
		await preflightCreditCheck({
			billingAccountId: input.billingAccountId,
			messages: [...input.messages] as Message[],
			model: input.modelRef.modelId,
			accountService: deps.accountsForUser(toUserId(input.balanceScopeUserId)),
			isCatalogFree,
			caller: {
				triggerKind: input.triggerKind,
				actorClass,
				payerKind,
			},
		});
	} catch (error) {
		if (isFreeTierNotEligiblePortError(error)) {
			logEvent(deps.log, EVENT_NAMES.AI_FREE_TIER_REFUSED, {
				reqId: input.reqId ?? "schedule-admission",
				billingAccountId: input.billingAccountId,
				actorUserId: input.actorUserId,
				actorClass,
				payerKind,
				triggerKind: input.triggerKind,
				modelId: input.modelRef.modelId,
				code: error.code,
			});
		}
		throw error;
	}
}

export function extractModelRef(input: unknown): ModelRef | null {
	if (!input || typeof input !== "object") return null;
	const ref = (input as { modelRef?: unknown }).modelRef;
	if (!ref || typeof ref !== "object") return null;
	const candidate = ref as {
		providerKey?: unknown;
		modelId?: unknown;
		connectionId?: unknown;
	};
	if (
		typeof candidate.providerKey !== "string" ||
		typeof candidate.modelId !== "string"
	) {
		return null;
	}
	return {
		providerKey: candidate.providerKey,
		modelId: candidate.modelId,
		...(typeof candidate.connectionId === "string"
			? { connectionId: candidate.connectionId }
			: {}),
	};
}
