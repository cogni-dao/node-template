// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/admin/schedules`
 * Purpose: Metadata-only admin listing of schedules across tenants (A12, bug.0117).
 * Scope: Guarded by `requireAdminSession`. Delegates to `nodeAdminPort.listSchedules`.
 * Invariants:
 *   - ADMIN_ACTS_IN_ADMIN: `requireAdminSession` mints the `AdminSession` proof before any read.
 *   - NO_TENANT_CONTENT_EXPOSURE: response schema is `.strict()` metadata + `modelRef` identifiers only.
 *   - Keyset-paged (`limit` 1..100, default 50).
 * Side-effects: IO (serviceDb read via NodeAdminPort)
 * Links: https://node-template.cognidao.org/knowledge/node-admin-actions
 * @public
 */

import { isInvalidAdminScheduleCursorError } from "@cogni/scheduler-core";
import {
	AdminSchedulesListQuerySchema,
	AdminSchedulesListResponseSchema,
} from "@cogni/scheduling";
import { NextResponse } from "next/server";
import { requireAdminSession } from "@/app/(admin)/_lib/admin-session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" } as const;

export const GET = wrapRouteHandlerWithLogging(
	{ routeId: "admin.schedules.list", auth: { mode: "none" } },
	async (ctx, request) => {
		const admin = await requireAdminSession(request, "schedules.list");
		if (!admin.ok) return admin.response;

		const url = new URL(request.url);
		const parsed = AdminSchedulesListQuerySchema.safeParse({
			limit: url.searchParams.get("limit") ?? undefined,
			cursor: url.searchParams.get("cursor") ?? undefined,
			onlyOrphaned: url.searchParams.get("onlyOrphaned") ?? undefined,
			enabled: url.searchParams.get("enabled") ?? undefined,
		});
		if (!parsed.success) {
			return NextResponse.json(
				{ error: "Invalid query parameters", details: parsed.error.issues },
				{ status: 400 },
			);
		}

		try {
			const result = await getContainer().nodeAdminPort.listSchedules(
				admin.session,
				parsed.data,
			);
			logEvent(ctx.log, EVENT_NAMES.ADMIN_SCHEDULES_LISTED, {
				reqId: ctx.reqId,
				adminUserId: admin.session.userId,
				itemCount: result.items.length,
				onlyOrphaned: parsed.data.onlyOrphaned ?? null,
				enabled: parsed.data.enabled ?? null,
				hasCursor: Boolean(parsed.data.cursor),
			});
			return NextResponse.json(AdminSchedulesListResponseSchema.parse(result), {
				status: 200,
				headers: NO_STORE,
			});
		} catch (error) {
			if (isInvalidAdminScheduleCursorError(error)) {
				return NextResponse.json({ error: "Invalid cursor" }, { status: 400 });
			}
			ctx.log.error({ err: error }, "admin.schedules.list_failed");
			return NextResponse.json(
				{ error: "Failed to list schedules" },
				{ status: 500 },
			);
		}
	},
);
