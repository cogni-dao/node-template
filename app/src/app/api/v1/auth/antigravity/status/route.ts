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

import { withTenantScope } from "@cogni/db-client";
import { connections } from "@cogni/db-schema";
import { type UserId, userActor } from "@cogni/ids";
import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer, resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { getOrCreateBillingAccountForUser } from "@/lib/auth/mapping";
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
			const authz = configured
				? await container.sandboxActorAuthorizer.authorize(sessionUser.id)
				: { ok: false as const };
			const available = configured && authz.ok;

			const accountService = container.accountsForUser(
				sessionUser.id as UserId,
			);
			const billingAccount = await getOrCreateBillingAccountForUser(
				accountService,
				{ userId: sessionUser.id },
			);
			const db = resolveAppDb();
			const rows = await withTenantScope(
				db,
				userActor(sessionUser.id as UserId),
				async (tx) =>
					tx
						.select({ id: connections.id })
						.from(connections)
						.where(
							and(
								eq(connections.billingAccountId, billingAccount.id),
								eq(connections.provider, "google-antigravity"),
								isNull(connections.revokedAt),
							),
						)
						.limit(1),
			);

			return NextResponse.json({
				connected: rows.length > 0,
				available,
				...(rows[0] ? { connectionId: rows[0].id } : {}),
			});
		} catch {
			return NextResponse.json({ connected: false, available: false });
		}
	},
);
