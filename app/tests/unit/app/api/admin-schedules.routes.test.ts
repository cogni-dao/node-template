// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	InvalidAdminScheduleCursorError,
	ScheduleNotFoundError,
	SystemScheduleProtectedError,
} from "@cogni/scheduler-core";
import { NextRequest, type NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const SCHED_ID = "11111111-1111-4111-8111-111111111111";
const OWNER_ID = "22222222-2222-4222-8222-222222222222";
const GRANT_ID = "33333333-3333-4333-8333-333333333333";

const fake = vi.hoisted(() => ({
	user: null as { id: string; via: "session" | "bearer" } | null,
	adminCheck: vi.fn(),
	listSchedules: vi.fn(),
	pauseSchedule: vi.fn(),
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
			handler({ log: fake.log, reqId: "req-1" }, request, undefined, context),
}));

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: vi.fn(async () => fake.user),
}));

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		log: fake.log,
		agentAuthority: { adminCheck: fake.adminCheck },
		nodeAdminPort: {
			listSchedules: fake.listSchedules,
			pauseSchedule: fake.pauseSchedule,
		},
	}),
}));

import { POST as pausePOST } from "@/app/api/v1/admin/schedules/[scheduleId]/pause/route";
import { GET as listGET } from "@/app/api/v1/admin/schedules/route";

const validItem = {
	id: SCHED_ID,
	ownerUserId: OWNER_ID,
	agentSlug: "agent-alpha",
	ownerClass: "external" as const,
	graphId: "langgraph:cogni",
	modelProviderKey: "platform",
	modelId: "openai/gpt-4o-mini",
	cron: "* * * * *",
	timezone: "UTC",
	enabled: true,
	pausedAt: null,
	pausedBy: null,
	pausedReason: null,
	nextRunAt: null,
	lastRunAt: null,
	createdAt: "2026-12-30T00:00:00.000Z",
	updatedAt: "2026-12-30T00:00:00.000Z",
	grantId: GRANT_ID,
	grantExpiresAt: "2027-01-29T00:00:00.000Z",
	grantRevokedAt: null,
	fundingState: "depleted" as const,
	isOrphaned: true,
	orphanReason: "schedule_role_revoked",
	isSystem: false,
};

const req = (path: string, init?: { method?: string; body?: unknown }) =>
	new NextRequest(`http://localhost${path}`, {
		method: init?.method ?? "GET",
		headers:
			init?.body !== undefined ? { "content-type": "application/json" } : {},
		...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
	});

beforeEach(() => {
	vi.clearAllMocks();
	fake.user = { id: "admin-1", via: "session" };
	fake.adminCheck.mockResolvedValue("allow");
	fake.listSchedules.mockResolvedValue({
		items: [validItem],
		nextCursor: null,
	});
	fake.pauseSchedule.mockResolvedValue({
		ok: true,
		scheduleId: SCHED_ID,
		pausedAt: "2026-12-30T01:00:00.000Z",
		pausedReason: "runaway cron",
		temporalPaused: true,
	});
});

describe("admin schedules routes", () => {
	it("rejects non-admin callers with 403 on list and pause", async () => {
		fake.adminCheck.mockResolvedValue("denied");
		const listRes = await listGET(req("/api/v1/admin/schedules"));
		expect(listRes.status).toBe(403);
		const pauseRes = await pausePOST(
			req(`/api/v1/admin/schedules/${SCHED_ID}/pause`, {
				method: "POST",
				body: { reason: "spam" },
			}),
			{ params: Promise.resolve({ scheduleId: SCHED_ID }) },
		);
		expect(pauseRes.status).toBe(403);
	});

	it("returns SOC 2 minimized items with zero PII/financial/content fields and emits admin.schedules.listed", async () => {
		const res = await listGET(
			req("/api/v1/admin/schedules?limit=25&onlyOrphaned=true"),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const body = (await res.json()) as { items: Record<string, unknown>[] };
		expect(body.items).toHaveLength(1);
		for (const forbidden of [
			"input",
			"messages",
			"prompt",
			"transcript",
			"ownerName",
			"email",
			"walletAddress",
			"balanceCredits",
			"billingAccountId",
		]) {
			expect(body.items[0]).not.toHaveProperty(forbidden);
		}
		expect(body.items[0]).toMatchObject({
			agentSlug: "agent-alpha",
			fundingState: "depleted",
		});
		expect(fake.listSchedules).toHaveBeenCalledWith(
			expect.objectContaining({ userId: "admin-1" }),
			{ limit: 25, onlyOrphaned: true },
		);
		expect(fake.log.info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "admin.schedules.listed",
				adminUserId: "admin-1",
				itemCount: 1,
				onlyOrphaned: true,
				enabled: null,
				hasCursor: false,
			}),
			"admin.schedules.listed",
		);
	});

	it("returns 400 on invalid cursor and 400 on missing pause reason", async () => {
		fake.listSchedules.mockRejectedValueOnce(
			new InvalidAdminScheduleCursorError(),
		);
		const badCursor = await listGET(req("/api/v1/admin/schedules?cursor=bad"));
		expect(badCursor.status).toBe(400);

		const badReason = await pausePOST(
			req(`/api/v1/admin/schedules/${SCHED_ID}/pause`, {
				method: "POST",
				body: { reason: "   " },
			}),
			{ params: Promise.resolve({ scheduleId: SCHED_ID }) },
		);
		expect(badReason.status).toBe(400);
	});

	it("returns 404 for unknown schedule, 409 for system/governance schedule, and 200 + event on pause", async () => {
		fake.pauseSchedule.mockRejectedValueOnce(
			new ScheduleNotFoundError(SCHED_ID),
		);
		const missing = await pausePOST(
			req(`/api/v1/admin/schedules/${SCHED_ID}/pause`, {
				method: "POST",
				body: { reason: "stop" },
			}),
			{ params: Promise.resolve({ scheduleId: SCHED_ID }) },
		);
		expect(missing.status).toBe(404);

		fake.pauseSchedule.mockRejectedValueOnce(
			new SystemScheduleProtectedError(SCHED_ID),
		);
		const protectedRes = await pausePOST(
			req(`/api/v1/admin/schedules/${SCHED_ID}/pause`, {
				method: "POST",
				body: { reason: "stop" },
			}),
			{ params: Promise.resolve({ scheduleId: SCHED_ID }) },
		);
		expect(protectedRes.status).toBe(409);

		const okRes = await pausePOST(
			req(`/api/v1/admin/schedules/${SCHED_ID}/pause`, {
				method: "POST",
				body: { reason: "runaway cron" },
			}),
			{ params: Promise.resolve({ scheduleId: SCHED_ID }) },
		);
		expect(okRes.status).toBe(200);
		expect(okRes.headers.get("cache-control")).toBe("no-store");
		expect(fake.log.info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "admin.schedule.paused",
				scheduleId: SCHED_ID,
				temporalPaused: true,
			}),
			"admin.schedule.paused",
		);
	});
});
