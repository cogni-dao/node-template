// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { OrgAccountError } from "@cogni/agent-grants/org-accounts";
import { NextRequest, type NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	GrantExpiredError,
	GrantRevokedError,
	ScheduleControlNotFoundError,
} from "@/ports/server";

const GRANT_ID = "33333333-3333-4333-8333-333333333333";
const SCHED_ID = "11111111-1111-4111-8111-111111111111";
const EXT_USER = "22222222-2222-4222-8222-222222222222";
const BA_ID = "44444444-4444-4444-8444-444444444444";

const mocks = vi.hoisted(() => ({
	validateGrantForScope: vi.fn(),
	checkLiveness: vi.fn(),
	assertPayerLive: vi.fn(),
	pauseScheduleByGrantId: vi.fn(),
	temporalPause: vi.fn(),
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
			handler({ log: mocks.log, reqId: "req-1" }, request, undefined, context),
}));

vi.mock("@/shared/env", () => ({
	serverEnv: () => ({ SCHEDULER_API_TOKEN: "scheduler-token-123456" }),
}));
vi.mock("@/shared/config", () => ({
	getNodeId: () => "node-1",
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		executionGrantWorkerPort: {
			validateGrantForScope: mocks.validateGrantForScope,
		},
		agentAuthority: {
			checkSchedulePrincipalLiveness: mocks.checkLiveness,
			assertPayerLive: mocks.assertPayerLive,
		},
		serviceAccountService: {
			getBillingAccountById: async () => ({ id: BA_ID, ownerUserId: EXT_USER }),
		},
		scheduleWorkerPort: {
			pauseScheduleByGrantId: mocks.pauseScheduleByGrantId,
		},
		scheduleControl: {
			pauseSchedule: mocks.temporalPause,
		},
	}),
}));

import { POST } from "@/app/api/internal/grants/[grantId]/validate/route";

const callValidate = () =>
	POST(
		new NextRequest(
			`http://localhost/api/internal/grants/${GRANT_ID}/validate`,
			{
				method: "POST",
				headers: {
					authorization: "Bearer scheduler-token-123456",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					nodeId: "node-1",
					scope: "graph:execute:langgraph:cogni",
				}),
			},
		),
		{ params: Promise.resolve({ grantId: GRANT_ID }) },
	);

const validGrant = {
	id: GRANT_ID,
	userId: EXT_USER,
	billingAccountId: BA_ID,
	scopes: ["graph:execute:langgraph:cogni"],
	expiresAt: new Date("2027-01-29T00:00:00.000Z"),
	revokedAt: null,
	createdAt: new Date("2026-12-30T00:00:00.000Z"),
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.validateGrantForScope.mockResolvedValue(validGrant);
	mocks.checkLiveness.mockResolvedValue({
		live: true,
		principalClass: "external",
	});
	mocks.assertPayerLive.mockResolvedValue({
		chargeScopeUserId: EXT_USER,
		source: "own",
		payerOwnerUserId: EXT_USER,
	});
	mocks.pauseScheduleByGrantId.mockResolvedValue({
		scheduleId: SCHED_ID,
		paused: true,
	});
	mocks.temporalPause.mockResolvedValue(undefined);
});

describe("POST /api/internal/grants/[grantId]/validate liveness & auto-pause", () => {
	it("auto-pauses on expired or revoked grant and treats Temporal NotFound as no-op", async () => {
		mocks.validateGrantForScope.mockRejectedValueOnce(
			new GrantExpiredError(GRANT_ID, new Date("2026-01-01T00:00:00.000Z")),
		);
		mocks.temporalPause.mockRejectedValueOnce(
			new ScheduleControlNotFoundError(SCHED_ID),
		);
		const expired = await callValidate();
		expect(expired.status).toBe(403);
		expect(await expired.json()).toEqual({
			ok: false,
			error: "grant_expired",
			reason: "grant_expired",
		});
		expect(mocks.pauseScheduleByGrantId).toHaveBeenCalledWith(
			expect.anything(),
			GRANT_ID,
			"grant_expired",
			{ requireGrantInvalid: true },
		);

		mocks.validateGrantForScope.mockRejectedValueOnce(
			new GrantRevokedError(GRANT_ID, new Date("2026-01-01T00:00:00.000Z")),
		);
		const revoked = await callValidate();
		expect(revoked.status).toBe(403);
		expect(await revoked.json()).toEqual({
			ok: false,
			error: "grant_revoked",
			reason: "grant_revoked",
		});
	});

	it("denies and auto-pauses when principal liveness fails", async () => {
		mocks.checkLiveness.mockResolvedValueOnce({
			live: false,
			code: "grant_revoked",
			reason: "principal_stopped",
			principalClass: "external",
		});
		const res = await callValidate();
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({
			ok: false,
			error: "grant_revoked",
			reason: "principal_stopped",
		});
		expect(mocks.pauseScheduleByGrantId).toHaveBeenCalledWith(
			expect.anything(),
			GRANT_ID,
			"principal_stopped",
			{ requireGrantInvalid: false },
		);
	});

	it("returns 403 grant_revoked and auto-pauses on org_suspended, org_disconnected, and bill_to_not_allowed", async () => {
		for (const [code, expectedReason] of [
			["org_suspended", "org_suspended"],
			["org_disconnected", "org_disconnected"],
			["not_allowed", "bill_to_not_allowed"],
		] as const) {
			vi.clearAllMocks();
			mocks.validateGrantForScope.mockResolvedValue(validGrant);
			mocks.checkLiveness.mockResolvedValue({
				live: true,
				principalClass: "external",
			});
			mocks.pauseScheduleByGrantId.mockResolvedValue({
				scheduleId: SCHED_ID,
				paused: true,
			});
			mocks.assertPayerLive.mockRejectedValueOnce(
				new OrgAccountError(code, "no"),
			);

			const res = await callValidate();
			expect(res.status).toBe(403);
			expect(await res.json()).toEqual({
				ok: false,
				error: "grant_revoked",
				reason: expectedReason,
			});
			expect(mocks.pauseScheduleByGrantId).toHaveBeenCalledOnce();
		}
	});

	it("returns 503 statement_unavailable and NEVER auto-pauses on transient org statement outage", async () => {
		mocks.assertPayerLive.mockRejectedValueOnce(
			new OrgAccountError("statement_unavailable", "down"),
		);
		const res = await callValidate();
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({
			ok: false,
			error: "statement_unavailable",
		});
		expect(mocks.pauseScheduleByGrantId).not.toHaveBeenCalled();
		expect(mocks.temporalPause).not.toHaveBeenCalled();
	});
});
