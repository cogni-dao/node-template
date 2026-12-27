// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/auth/antigravity/authorize`
 * Purpose: Start unmodified `agy login --no-browser` inside an ephemeral sandbox folder.
 * Scope: POST endpoint (cookie session or bearer key, same check). Requires same-origin check
 *   for browser requests, v0 sandbox cohort authorization, and configured sandbox + encryption key.
 * Invariants:
 *   - TOKENS_NEVER_LOGGED: never logs credentials or OAuth code/state.
 *   - FAIL_CLOSED_COHORT: denies non-cohort actors before touching sandbox.
 * Side-effects: IO (execd login start, Redis ephemeral state write)
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @public
 */

import { randomUUID } from "node:crypto";
import { EVENT_NAMES } from "@cogni/node-shared";
import { scrubSecrets, startAntigravityLogin } from "@cogni/sandbox";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { decodeConnectionsEncryptionKey } from "@/shared/crypto/connections-encryption-key";
import { serverEnv } from "@/shared/env";
import { checkSameOrigin } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "auth.antigravity.authorize",
		bearerWrite:
			"starts caller's own Antigravity OAuth login in sandbox; cohort-gated via sandboxActorAuthorizer",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) => {
		const originErr = checkSameOrigin(request);
		if (originErr) return originErr;

		const container = getContainer();
		if (
			!container.sandboxExecdClient ||
			!container.connectionBroker ||
			!decodeConnectionsEncryptionKey(serverEnv().CONNECTIONS_ENCRYPTION_KEY)
		) {
			return NextResponse.json(
				{ error: "Antigravity sign-in is not configured on this node" },
				{ status: 503 },
			);
		}

		const authz = await container.sandboxActorAuthorizer.authorize(
			sessionUser.id,
		);
		if (!authz.ok) {
			ctx.log.warn(
				{
					event: EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_AUTHORIZE,
					outcome: "denied",
				},
				EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_AUTHORIZE,
			);
			return NextResponse.json(
				{ error: "Sandbox access is required to connect Antigravity" },
				{ status: 403 },
			);
		}

		const loginId = randomUUID();
		const startedAt = performance.now();
		try {
			const { authorizeUrl } = await startAntigravityLogin(
				container.sandboxExecdClient,
				{ loginId },
			);
			await container.antigravityLoginStore.setPending(loginId, {
				userId: sessionUser.id,
				createdAt: new Date().toISOString(),
			});
			ctx.log.info(
				{
					event: EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_AUTHORIZE,
					outcome: "success",
					durationMs: performance.now() - startedAt,
				},
				EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_AUTHORIZE,
			);
			return NextResponse.json({ loginId, authorizeUrl });
		} catch (err) {
			ctx.log.error(
				{
					event: EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_AUTHORIZE,
					outcome: "error",
					error:
						err instanceof Error
							? scrubSecrets(err.message).slice(0, 240)
							: "unknown",
					durationMs: performance.now() - startedAt,
				},
				EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_AUTHORIZE,
			);
			return NextResponse.json(
				{ error: "Failed to start Antigravity sign-in" },
				{ status: 502 },
			);
		}
	},
);
