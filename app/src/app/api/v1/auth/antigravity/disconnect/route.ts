// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/auth/antigravity/disconnect`
 * Purpose: Soft-delete active Antigravity BYO-AI connection for the authenticated caller.
 * Scope: POST endpoint (cookie session or bearer key, same check) with same-origin CSRF check
 *   and tenant-scoped RLS update.
 * Side-effects: IO (DB update)
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @public
 */

import { withTenantScope } from "@cogni/db-client";
import { connections } from "@cogni/db-schema";
import { type UserId, userActor } from "@cogni/ids";
import { EVENT_NAMES } from "@cogni/node-shared";
import { scrubSecrets } from "@cogni/sandbox";
import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer, resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { getOrCreateBillingAccountForUser } from "@/lib/auth/mapping";
import { checkSameOrigin } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "auth.antigravity.disconnect",
		bearerWrite: "revokes caller's own Antigravity connection under tenant RLS",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) => {
		const originErr = checkSameOrigin(request);
		if (originErr) return originErr;

		try {
			const container = getContainer();
			const accountService = container.accountsForUser(
				sessionUser.id as UserId,
			);
			const billingAccount = await getOrCreateBillingAccountForUser(
				accountService,
				{ userId: sessionUser.id },
			);
			const db = resolveAppDb();
			await withTenantScope(
				db,
				userActor(sessionUser.id as UserId),
				async (tx) =>
					tx
						.update(connections)
						.set({ revokedAt: new Date(), revokedByUserId: sessionUser.id })
						.where(
							and(
								eq(connections.billingAccountId, billingAccount.id),
								eq(connections.provider, "google-antigravity"),
								isNull(connections.revokedAt),
							),
						),
			);
			ctx.log.info(
				{
					event: EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_DISCONNECT,
					billingAccountId: billingAccount.id,
					outcome: "success",
				},
				EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_DISCONNECT,
			);
			return NextResponse.json({ ok: true });
		} catch (err) {
			const cause =
				err instanceof Error && err.cause instanceof Error
					? err.cause.message
					: err instanceof Error
						? err.message.split("\n")[0]
						: "unknown";
			ctx.log.error(
				{
					event: EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_DISCONNECT,
					outcome: "error",
					error: scrubSecrets(cause ?? "unknown").slice(0, 240),
				},
				EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_DISCONNECT,
			);
			return NextResponse.json(
				{ error: "Failed to disconnect" },
				{ status: 500 },
			);
		}
	},
);
