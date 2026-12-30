// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/ai/hooks/useByoConnectionStatuses`
 * Purpose: Provides shared React Query cache for BYO-AI provider connection statuses.
 * Scope: Fetches ChatGPT, Antigravity, and OpenAI-compatible status routes in parallel once per minute.
 * Invariants: Individual endpoint failures degrade to disconnected without failing sibling statuses.
 * Side-effects: IO (parallel GET status requests), global (React Query cache)
 * Links: ModelPicker, ProfileView
 * @public
 */

import { type UseQueryResult, useQuery } from "@tanstack/react-query";

export const BYO_STATUS_QUERY_KEY = ["ai-byo-statuses"] as const;

export interface ByoConnectionStatuses {
	readonly chatGptConnectionId?: string;
	readonly antigravityConnectionId?: string;
	readonly localConnectionId?: string;
	readonly antigravityAvailable: boolean;
}

interface StatusPayload {
	readonly connected?: boolean;
	readonly connectionId?: string;
	readonly available?: boolean;
}

async function fetchStatus(url: string): Promise<StatusPayload | null> {
	try {
		const res = await fetch(url, { credentials: "same-origin" });
		if (!res.ok) return null;
		return (await res.json()) as StatusPayload;
	} catch {
		return null;
	}
}

export function useByoConnectionStatuses(): UseQueryResult<
	ByoConnectionStatuses,
	Error
> {
	return useQuery({
		queryKey: BYO_STATUS_QUERY_KEY,
		queryFn: async (): Promise<ByoConnectionStatuses> => {
			const [chatGpt, antigravity, local] = await Promise.all([
				fetchStatus("/api/v1/auth/openai-codex/status"),
				fetchStatus("/api/v1/auth/antigravity/status"),
				fetchStatus("/api/v1/auth/openai-compatible/status"),
			]);

			return {
				...(chatGpt?.connected && chatGpt.connectionId
					? { chatGptConnectionId: chatGpt.connectionId }
					: {}),
				...(antigravity?.connected && antigravity.connectionId
					? { antigravityConnectionId: antigravity.connectionId }
					: {}),
				...(local?.connected && local.connectionId
					? { localConnectionId: local.connectionId }
					: {}),
				antigravityAvailable: Boolean(antigravity?.available),
			};
		},
		staleTime: 60_000,
		refetchOnWindowFocus: false,
	});
}
