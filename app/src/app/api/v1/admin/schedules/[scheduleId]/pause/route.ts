// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/admin/schedules/[scheduleId]/pause`
 * Purpose: Pause a non-system schedule with a required reason (A13, bug.0117).
 * Scope: Guarded by `requireAdminSession`. Delegates to `nodeAdminPort.pauseSchedule`.
 * Invariants:
 *   - ADMIN_ACTS_IN_ADMIN: `requireAdminSession` mints `AdminSession`.
 *   - Refuses `cogni_system` and `governance:*` schedules with HTTP 409.
 *   - Never reads or returns `schedules.input`.
 * Side-effects: IO (Temporal deleteSchedule, serviceDb grant revoke + schedule pause, event log)
 * Links: https://node-template.cognidao.org/knowledge/node-admin-actions
 * @public
 */

import {
	isScheduleControlUnavailableError,
	isScheduleNotFoundError,
	isSystemScheduleProtectedError,
} from "@cogni/scheduler-core";
import {
	AdminSchedulePauseInputSchema,
	AdminSchedulePauseResponseSchema,
} from "@cogni/scheduling";
import { NextResponse } from "next/server";
import { requireAdminSession } from "@/app/(admin)/_lib/admin-session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" } as const;

export const POST = wrapRouteHandlerWithLogging<{
	params: Promise<{ scheduleId: string }>;
}>(
	{ routeId: "admin.schedules.pause", auth: { mode: "none" } },
	async (ctx, request, _user, context) => {
		const admin = await requireAdminSession(request, "schedules.pause");
		if (!admin.ok) return admin.response;

		if (!context) {
			return NextResponse.json({ error: "Not found" }, { status: 404 });
		}
		const { scheduleId } = await context.params;

		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
		}

		const parsed = AdminSchedulePauseInputSchema.safeParse(body);
		if (!parsed.success) {
			return NextResponse.json(
				{ error: "Reason (1-500 chars) is required" },
				{ status: 400 },
			);
		}

		try {
			const result = await getContainer().nodeAdminPort.pauseSchedule(
				admin.session,
				{
					scheduleId,
					reason: parsed.data.reason,
				},
			);
			logEvent(ctx.log, EVENT_NAMES.ADMIN_SCHEDULE_PAUSED, {
				reqId: ctx.reqId,
				scheduleId: result.scheduleId,
				adminUserId: admin.session.userId,
				reason: result.pausedReason,
				grantRevoked: result.grantRevoked,
			});
			return NextResponse.json(AdminSchedulePauseResponseSchema.parse(result), {
				status: 200,
				headers: NO_STORE,
			});
		} catch (error) {
			if (isScheduleNotFoundError(error)) {
				return NextResponse.json(
					{ error: "Schedule not found" },
					{ status: 404 },
				);
			}
			if (isSystemScheduleProtectedError(error)) {
				return NextResponse.json(
					{
						error: "System and governance schedules cannot be paused here",
						code: "system_schedule_protected",
					},
					{ status: 409 },
				);
			}
			if (isScheduleControlUnavailableError(error)) {
				return NextResponse.json(
					{ error: "Scheduler temporarily unavailable" },
					{ status: 503 },
				);
			}
			ctx.log.error({ err: error, scheduleId }, "admin.schedules.pause_failed");
			return NextResponse.json(
				{ error: "Failed to pause schedule" },
				{ status: 500 },
			);
		}
	},
);
