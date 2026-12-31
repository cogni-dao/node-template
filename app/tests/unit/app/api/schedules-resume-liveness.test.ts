// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { SchedulePrincipalNotLiveError } from "@cogni/scheduler-core";
import { NextRequest, type NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const SCHED_ID = "11111111-1111-4111-8111-111111111111";

const fake = vi.hoisted(() => ({
	updateSchedule: vi.fn(),
	log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(
			_o: unknown,
			handler: (
				ctx: unknown,
				request: Request,
				user: unknown,
				context: unknown,
			) => Promise<NextResponse>,
		) =>
		(request: Request, context?: unknown) =>
			handler(
				{ log: fake.log, reqId: "req-1" },
				request,
				{ id: "22222222-2222-4222-8222-222222222222", via: "bearer" },
				context,
			),
}));

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: vi.fn(),
}));

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		scheduleManager: {
			updateSchedule: fake.updateSchedule,
		},
	}),
}));

import { PATCH } from "@/app/api/v1/schedules/[scheduleId]/route";
import { assertScheduleResumeLiveness } from "@/bootstrap/scheduling/resume-liveness";

describe("schedule resume liveness enforcement", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("passes live principals and fails closed with SchedulePrincipalNotLiveError for stopped/expired-role/inactive-v2 owners", async () => {
		const liveCheck = vi.fn().mockResolvedValueOnce({ live: true });
		await expect(
			assertScheduleResumeLiveness(liveCheck, {
				callerUserId: "human-1",
				scheduleId: SCHED_ID,
			}),
		).resolves.toBeUndefined();

		for (const denial of [
			{
				live: false as const,
				code: "grant_revoked" as const,
				reason: "schedule_role_revoked",
			},
			{
				live: false as const,
				code: "grant_revoked" as const,
				reason: "principal_stopped",
			},
			{
				live: false as const,
				code: "grant_expired" as const,
				reason: "owner_credential_inactive",
			},
		]) {
			const denyCheck = vi.fn().mockResolvedValueOnce(denial);
			await expect(
				assertScheduleResumeLiveness(denyCheck, {
					callerUserId: "ext-1",
					scheduleId: SCHED_ID,
				}),
			).rejects.toMatchObject({
				name: "SchedulePrincipalNotLiveError",
				code: denial.code,
				reason: denial.reason,
			});
		}
	});

	it("maps SchedulePrincipalNotLiveError to HTTP 403 on PATCH /api/v1/schedules/[scheduleId]", async () => {
		fake.updateSchedule.mockRejectedValueOnce(
			new SchedulePrincipalNotLiveError(
				SCHED_ID,
				"grant_revoked",
				"schedule_role_revoked",
			),
		);
		const res = await PATCH(
			new NextRequest(`http://localhost/api/v1/schedules/${SCHED_ID}`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ enabled: true }),
			}),
			{ params: Promise.resolve({ scheduleId: SCHED_ID }) },
		);
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({
			error: "Schedule owner is not eligible to resume",
			code: "grant_revoked",
			reason: "schedule_role_revoked",
		});
	});
});
