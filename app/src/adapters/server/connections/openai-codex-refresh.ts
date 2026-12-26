// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/connections/openai-codex-refresh`
 * Purpose: Shared OpenAI Codex OAuth client constant and refresh-token helper for ConnectionBroker.
 * Scope: Exchanges a refresh_token at OpenAI's token endpoint with a bounded 5s timeout so scheduled
 *   Codex runs survive access-token expiry without stalling past FIRST_EVENT_DEADLINE_MS.
 * Invariants:
 *   - TOKENS_NEVER_LOGGED: never logs request bodies, tokens, or response payloads.
 *   - BOUNDED_REFRESH: 5s AbortSignal.timeout on outbound fetch.
 * Side-effects: IO (HTTPS POST to https://auth.openai.com/oauth/token)
 * Links: https://node-template.cognidao.org/knowledge/codex-device-auth-byo
 * @public
 */

import type { TokenRefreshFn } from "./drizzle-broker.adapter";

/** Public OAuth client id used by the Codex CLI device-code and token refresh endpoints. */
export const OPENAI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const OPENAI_CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";

function extractChatGptAccountId(accessToken: string): string | undefined {
	try {
		const [, payloadB64] = accessToken.split(".");
		if (!payloadB64) return undefined;
		const claims = JSON.parse(
			Buffer.from(payloadB64, "base64url").toString("utf8"),
		) as { "https://api.openai.com/auth"?: { chatgpt_account_id?: string } };
		return claims["https://api.openai.com/auth"]?.chatgpt_account_id;
	} catch {
		return undefined;
	}
}

export const refreshOpenAiCodexToken: TokenRefreshFn = async (refreshToken) => {
	const response = await fetch(OPENAI_CODEX_TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "refresh_token",
			client_id: OPENAI_CODEX_CLIENT_ID,
			refresh_token: refreshToken,
		}),
		signal: AbortSignal.timeout(5_000),
	});

	if (!response.ok) {
		throw new Error(`OpenAI token refresh failed with HTTP ${response.status}`);
	}

	const data = (await response.json()) as {
		access_token?: string;
		refresh_token?: string;
		id_token?: string;
		expires_in?: number;
	};
	if (!data.access_token) {
		throw new Error("OpenAI token refresh response missing access_token");
	}

	const accountId = extractChatGptAccountId(data.access_token);
	const expiresInMs =
		typeof data.expires_in === "number" && data.expires_in > 0
			? data.expires_in * 1000
			: 3600 * 1000;

	return {
		access: data.access_token,
		refresh: data.refresh_token ?? refreshToken,
		expires: Date.now() + expiresInMs,
		...(accountId ? { accountId } : {}),
		...(data.id_token ? { idToken: data.id_token } : {}),
	};
};
