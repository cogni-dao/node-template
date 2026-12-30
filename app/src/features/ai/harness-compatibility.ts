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

import type { ModelRef } from "@cogni/ai-core";
import type { AgentHarness } from "@cogni/node-contracts";
import type { LlmBackend } from "@/features/ai/components/ModelPicker";

const DEFAULT_HARNESSES: readonly AgentHarness[] = ["langgraph"];

export interface ByoConnectionIds {
	readonly antigravityConnectionId?: string | undefined;
	readonly chatGptConnectionId?: string | undefined;
	readonly localConnectionId?: string | undefined;
}

export function connectionIdForProvider(
	providerKey: string,
	connections: ByoConnectionIds | undefined,
): string | undefined {
	if (providerKey === "antigravity")
		return connections?.antigravityConnectionId;
	if (providerKey === "codex") return connections?.chatGptConnectionId;
	if (providerKey === "openai-compatible")
		return connections?.localConnectionId;
	return undefined;
}

export function hasCliAgent(
	agents:
		| readonly {
				readonly supportedHarnesses?: readonly AgentHarness[] | undefined;
		  }[]
		| undefined,
): boolean {
	return Boolean(agents?.some((a) => a.supportedHarnesses?.includes("cli")));
}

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

export function pickCompatibleModelRef(params: {
	readonly supportedHarnesses: readonly AgentHarness[] | undefined;
	readonly apiModels: readonly { readonly ref: ModelRef }[];
	readonly connections: ByoConnectionIds | undefined;
	readonly chatGptModels: readonly { readonly id: string }[];
}): ModelRef | null {
	const allowed =
		params.supportedHarnesses && params.supportedHarnesses.length > 0
			? params.supportedHarnesses
			: DEFAULT_HARNESSES;
	const compatibleApi = params.apiModels.filter((m) =>
		agentSupportsProvider(allowed, m.ref.providerKey),
	);
	const isCliOnly = allowed.includes("cli") && !allowed.includes("langgraph");

	if (!isCliOnly) {
		const firstPlatform = compatibleApi.find(
			(m) => m.ref.providerKey === "platform",
		);
		if (firstPlatform) return firstPlatform.ref;
	}

	const connectedAntigravity =
		params.connections?.antigravityConnectionId &&
		compatibleApi.find((m) => m.ref.providerKey === "antigravity");
	if (connectedAntigravity) {
		return {
			...connectedAntigravity.ref,
			connectionId: params.connections.antigravityConnectionId,
		};
	}

	const connectedCodexApi =
		params.connections?.chatGptConnectionId &&
		compatibleApi.find((m) => m.ref.providerKey === "codex");
	if (connectedCodexApi) {
		return {
			...connectedCodexApi.ref,
			connectionId: params.connections.chatGptConnectionId,
		};
	}

	if (
		params.connections?.chatGptConnectionId &&
		agentSupportsProvider(allowed, "codex") &&
		params.chatGptModels[0]
	) {
		return {
			providerKey: "codex",
			modelId: params.chatGptModels[0].id,
			connectionId: params.connections.chatGptConnectionId,
		};
	}

	const connectedLocal =
		params.connections?.localConnectionId &&
		compatibleApi.find((m) => m.ref.providerKey === "openai-compatible");
	if (connectedLocal) {
		return {
			...connectedLocal.ref,
			connectionId: params.connections.localConnectionId,
		};
	}

	const firstApi = compatibleApi[0];
	if (firstApi) {
		const connectionId = connectionIdForProvider(
			firstApi.ref.providerKey,
			params.connections,
		);
		return connectionId ? { ...firstApi.ref, connectionId } : firstApi.ref;
	}

	if (agentSupportsProvider(allowed, "codex") && params.chatGptModels[0]) {
		const connectionId = params.connections?.chatGptConnectionId;
		return {
			providerKey: "codex",
			modelId: params.chatGptModels[0].id,
			...(connectionId ? { connectionId } : {}),
		};
	}

	return null;
}
