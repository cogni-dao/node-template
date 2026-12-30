// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/ai/cli-agent-catalog.provider`
 * Purpose: Discovery-only provider for CLI-harness agents (`cli:*`).
 * Scope: Implements AgentCatalogProvider from an injected static descriptor list. Zero execution deps.
 * Invariants:
 *   - DISCOVERY_NO_EXECUTION_DEPS: Holds no execd client, broker, or CLI runner references.
 *   - REGISTRY_SEPARATION: Discovery only, never execution.
 *   - P0_AGENT_GRAPH_IDENTITY: agentId === graphId.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @internal
 */

import type { AgentHarness } from "@cogni/graph-execution-core";
import type { AgentDescriptor } from "@/ports";
import type { AgentCatalogProvider } from "./agent-catalog.provider";

export interface CliCatalogDescriptorInput {
	readonly graphName: string;
	readonly displayName: string;
	readonly description: string;
	readonly supportedHarnesses: readonly AgentHarness[];
}

export class CliAgentCatalogProvider implements AgentCatalogProvider {
	readonly providerId = "cli" as const;
	private readonly agentDescriptors: readonly AgentDescriptor[];

	constructor(entries: readonly CliCatalogDescriptorInput[]) {
		this.agentDescriptors = entries.map((entry) => {
			const graphId = `${this.providerId}:${entry.graphName}`;
			return {
				agentId: graphId,
				graphId,
				name: entry.displayName,
				description: entry.description,
				supportedHarnesses: entry.supportedHarnesses,
			};
		});
	}

	listAgents(): readonly AgentDescriptor[] {
		return this.agentDescriptors;
	}
}
