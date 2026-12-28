// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/ai/hooks/useAgents`
 * Purpose: Provides canonical React Query hook for fetching available AI agents.
 * Scope: Wraps /api/v1/ai/agents with contract validation so every consumer shares one cache shape.
 * Invariants: Single cache key `["ai-agents"]` returning `AgentsOutput`; 60-second stale time.
 * Side-effects: IO (fetch to /api/v1/ai/agents), global (React Query cache)
 * Links: /api/v1/ai/agents route, ai.agents.v1.contract
 * @public
 */

import { type AgentsOutput, aiAgentsOperation } from "@cogni/node-contracts";
import { type UseQueryResult, useQuery } from "@tanstack/react-query";

export const AI_AGENTS_QUERY_KEY = ["ai-agents"] as const;

export function useAgents(): UseQueryResult<AgentsOutput, Error> {
	return useQuery({
		queryKey: AI_AGENTS_QUERY_KEY,
		queryFn: async (): Promise<AgentsOutput> => {
			const response = await fetch("/api/v1/ai/agents", {
				method: "GET",
				credentials: "same-origin",
			});

			if (!response.ok) {
				throw new Error(`Failed to fetch agents: ${response.statusText}`);
			}

			const data = await response.json();
			const parseResult = aiAgentsOperation.output.safeParse(data);
			if (!parseResult.success) {
				throw new Error("Invalid agents data from API");
			}

			return parseResult.data;
		},
		staleTime: 60_000,
		refetchOnWindowFocus: false,
	});
}
