// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/auth/antigravity/status`
 * Purpose: Check if the caller has an active Antigravity connection and whether
 *   Antigravity sandbox sign-in is available for this actor.
 * Scope: GET endpoint (optional session or bearer). Never exposes credentials or raw tokens.
 * Side-effects: IO (DB query)
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @public
 */

import { NextResponse } from "next/server";
import { readActiveByoConnections } from "@/app/_facades/users/profile.server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { decodeConnectionsEncryptionKey } from "@/shared/crypto/connections-encryption-key";
import { serverEnv } from "@/shared/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "auth.antigravity.status",
		auth: { mode: "optional", getSessionUser },
	},
	async (_ctx, _request, sessionUser) => {
		if (!sessionUser) {
			return NextResponse.json({ connected: false, available: false });
		}

		try {
			const container = getContainer();
			const configured = Boolean(
				container.sandboxExecdClient &&
					container.connectionBroker &&
					decodeConnectionsEncryptionKey(
						serverEnv().CONNECTIONS_ENCRYPTION_KEY,
					),
			);
			const [authz, byo] = await Promise.all([
				configured
					? container.sandboxActorAuthorizer.authorize(sessionUser.id)
					: Promise.resolve({ ok: false as const }),
				readActiveByoConnections(sessionUser.id),
			]);
			const connectionId = byo.get("google-antigravity");

			return NextResponse.json({
				connected: Boolean(connectionId),
				available: configured && authz.ok,
				...(connectionId ? { connectionId } : {}),
			});
		} catch {
			return NextResponse.json({ connected: false, available: false });
		}
	},
);
