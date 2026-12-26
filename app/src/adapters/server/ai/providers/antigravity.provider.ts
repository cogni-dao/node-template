// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/ai/providers/antigravity.provider`
 * Purpose: ModelProviderPort catalog registration for Google Antigravity CLI sessions.
 * Scope: Lists Antigravity model refs (`requiresPlatformCredits: false`, `requiresConnection: true`)
 *   and fails closed in `createLlmService()` to enforce Antigravity ToS (no raw LLM proxy in LangGraph).
 * Invariants:
 *   - TOS_NO_RAW_PROXY: Antigravity executes only via `antigravity:agent` (unmodified `agy` CLI in sandbox).
 *   - USER_FUNDED: requiresPlatformCredits always returns false.
 *   - CONNECTION_REQUIRED: requiresConnection always true (`google-antigravity` connection).
 * Side-effects: none
 * Links: https://antigravity.google/terms/, https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @internal
 */

import { AiExecutionError, type ModelRef } from "@cogni/ai-core";
import type {
	LlmService,
	ModelOption,
	ModelProviderPort,
	ProviderContext,
	ResolvedConnection,
} from "@/ports";

export const ANTIGRAVITY_MODELS = [
	{ id: "default", label: "Antigravity Default" },
	{ id: "gemini-helium", label: "Gemini Helium" },
	{ id: "gemini-4-hydrogen", label: "Gemini Hydrogen" },
	{ id: "gemini-4-neon", label: "Gemini Neon" },
	{ id: "gemini-4-carbon", label: "Gemini Carbon" },
] as const;

export function createAntigravityNoProxyLlmService(): LlmService {
	return {
		async completionStream() {
			throw new AiExecutionError(
				"invalid_request",
				"Antigravity models cannot run as a LangGraph LLM proxy. Select the Antigravity agent (antigravity:agent).",
			);
		},
	};
}

export class AntigravityModelProvider implements ModelProviderPort {
	readonly providerKey = "antigravity" as const;
	readonly usageSource = "antigravity" as const;
	readonly requiresConnection = true;

	async listModels(_ctx: ProviderContext): Promise<ModelOption[]> {
		return ANTIGRAVITY_MODELS.map((m) => ({
			ref: { providerKey: this.providerKey, modelId: m.id },
			label: m.label,
			requiresPlatformCredits: false,
			providerLabel: "Antigravity",
			capabilities: {
				streaming: true,
				tools: true,
				structuredOutput: false,
				vision: false,
			},
		}));
	}

	createLlmService(_connection?: ResolvedConnection): LlmService {
		return createAntigravityNoProxyLlmService();
	}

	async requiresPlatformCredits(_ref: ModelRef): Promise<boolean> {
		return false;
	}
}
