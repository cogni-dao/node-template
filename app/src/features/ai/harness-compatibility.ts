// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/ai/harness-compatibility`
 * Purpose: Pure client helpers matching agents' `supportedHarnesses` against model providers.
 * Scope: Zero I/O, zero React state. Keeps chat and schedules pickers aligned with server fail-closed routing.
 * Invariants:
 *   - `antigravity` runs exclusively on `"cli"` harness (ToS forbids raw proxy).
 *   - `codex` runs on both `"cli"` (sandbox CLI) and `"langgraph"` (`CodexLlmAdapter`).
 *   - All other providers (`platform`, `openai-compatible`) run on `"langgraph"`.
 *   - Missing `supportedHarnesses` defaults to `["langgraph"]` (backward-compatible).
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @public
 */

import type { AgentHarness } from "@cogni/node-contracts";
import type { LlmBackend } from "@/features/ai/components/ModelPicker";

const DEFAULT_HARNESSES: readonly AgentHarness[] = ["langgraph"];

export function harnessesForProvider(
	providerKey: string,
): readonly AgentHarness[] {
	if (providerKey === "antigravity") return ["cli"];
	if (providerKey === "codex") return ["cli", "langgraph"];
	return ["langgraph"];
}

export function agentSupportsProvider(
	supportedHarnesses: readonly AgentHarness[] | undefined,
	providerKey: string,
): boolean {
	const allowed =
		supportedHarnesses && supportedHarnesses.length > 0
			? supportedHarnesses
			: DEFAULT_HARNESSES;
	const compatible = harnessesForProvider(providerKey);
	return allowed.some((h) => compatible.includes(h));
}

export function allowedBackendsForAgent(
	supportedHarnesses: readonly AgentHarness[] | undefined,
	hasAntigravityModels: boolean,
): readonly LlmBackend[] {
	const allowed =
		supportedHarnesses && supportedHarnesses.length > 0
			? supportedHarnesses
			: DEFAULT_HARNESSES;
	const supportsLangGraph = allowed.includes("langgraph");
	const supportsCli = allowed.includes("cli");
	const backends: LlmBackend[] = [];
	if (supportsLangGraph) backends.push("openrouter");
	backends.push("chatgpt");
	if (supportsCli && hasAntigravityModels) backends.push("antigravity");
	if (supportsLangGraph) backends.push("local");
	return backends;
}

export function pickCompatibleAgentId(
	agents: readonly {
		readonly graphId: string;
		readonly supportedHarnesses?: readonly AgentHarness[] | undefined;
	}[],
	currentGraphId: string,
	providerKey: string,
): string {
	const current = agents.find((a) => a.graphId === currentGraphId);
	if (
		current &&
		agentSupportsProvider(current.supportedHarnesses, providerKey)
	) {
		return currentGraphId;
	}
	const fallback = agents.find((a) =>
		agentSupportsProvider(a.supportedHarnesses, providerKey),
	);
	return fallback?.graphId ?? currentGraphId;
}
