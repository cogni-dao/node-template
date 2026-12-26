// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/ai/sandbox-agent-catalog.provider`
 * Purpose: Discovery-only AgentCatalogProvider exposing sandbox CLI agents (`antigravity:agent`, `codex:agent`).
 * Scope: Returns static descriptors from `@cogni/sandbox` with zero execution dependencies.
 * Invariants: DISCOVERY_NO_EXECUTION_DEPS, P0_AGENT_GRAPH_IDENTITY (`agentId === graphId`).
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @internal
 */

import { SANDBOX_AGENT_DESCRIPTORS } from "@cogni/sandbox";
import type { AgentDescriptor } from "@/ports";
import type { AgentCatalogProvider } from "./agent-catalog.provider";

export const SANDBOX_AGENT_CATALOG_PROVIDER_ID = "sandbox" as const;

export class SandboxAgentCatalogProvider implements AgentCatalogProvider {
	readonly providerId = SANDBOX_AGENT_CATALOG_PROVIDER_ID;

	listAgents(): readonly AgentDescriptor[] {
		return SANDBOX_AGENT_DESCRIPTORS.map((d) => ({
			agentId: d.agentId,
			graphId: d.graphId,
			name: d.name,
			description: d.description,
		}));
	}
}
