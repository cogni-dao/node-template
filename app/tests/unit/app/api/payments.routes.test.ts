// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/payments.routes`
 * Purpose: Route-level verification of billingAccountId contract validation and fundingRefusalHttp status/error mapping across all 4 payment endpoints.
 * Scope: Real route handlers (`POST /api/v1/payments/intents`, `GET /api/v1/payments/attempts/[id]`, `POST /api/v1/payments/attempts/[id]/submit`, `GET /api/v1/payments/credits/summary`) over mocked facades and session; no DB or RPC.
 * Side-effects: none
 */

import { OrgAccountError } from "@cogni/agent-grants/org-accounts";
import { NextRequest, type NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	user: null as { id: string; via: "session" | "bearer" } | null,
	createIntent: vi.fn(),
	getStatus: vi.fn(),
	submitTxHash: vi.fn(),
	getSummary: vi.fn(),
	readNamedAccount: vi.fn(),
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
				{ log: fake.log, routeId: "payments.test", reqId: "req-1" },
				request,
				fake.user,
				context,
			),
}));

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: vi.fn(async () => fake.user),
}));

vi.mock("@/app/_facades/payments/attempts.server", () => ({
	createPaymentIntentFacade: (...args: unknown[]) => fake.createIntent(...args),
	getPaymentStatusFacade: (...args: unknown[]) => fake.getStatus(...args),
	submitPaymentTxHashFacade: (...args: unknown[]) => fake.submitTxHash(...args),
}));

vi.mock("@/app/_facades/payments/credits.server", () => ({
	getCreditsSummaryFacade: (...args: unknown[]) => fake.getSummary(...args),
}));

vi.mock("@/app/_facades/payments/account-credits.server", () => ({
	readAccountCredits: (...args: unknown[]) => fake.readNamedAccount(...args),
}));

import { GET as attemptStatusGET } from "@/app/api/v1/payments/attempts/[id]/route";
import { POST as attemptSubmitPOST } from "@/app/api/v1/payments/attempts/[id]/submit/route";
import { GET as creditsSummaryGET } from "@/app/api/v1/payments/credits/summary/route";
import { POST as intentsPOST } from "@/app/api/v1/payments/intents/route";

const ATTEMPT_ID = "11111111-1111-4111-8111-111111111111";
const ORG_BA_ID = "22222222-2222-4222-8222-222222222222";
const attemptContext = { params: Promise.resolve({ id: ATTEMPT_ID }) };

const req = (path: string, init: { method?: string; body?: unknown } = {}) =>
	new NextRequest(`http://localhost${path}`, {
		method: init.method ?? "GET",
		headers:
			init.body !== undefined ? { "content-type": "application/json" } : {},
		...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
	});

beforeEach(() => {
	vi.clearAllMocks();
	fake.user = { id: "user-1", via: "session" };
	fake.createIntent.mockResolvedValue({
		attemptId: ATTEMPT_ID,
		chainId: 8453,
		token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
		to: "0x3333333333333333333333333333333333333333",
		amountRaw: "2000000",
		amountUsdCents: 200,
		expiresAt: "2026-12-15T12:00:00.000Z",
	});
	fake.getStatus.mockResolvedValue({
		attemptId: ATTEMPT_ID,
		status: "PENDING_VERIFICATION",
		txHash: null,
		amountUsdCents: 200,
		createdAt: "2026-12-15T11:00:00.000Z",
	});
	fake.submitTxHash.mockResolvedValue({
		attemptId: ATTEMPT_ID,
		status: "PENDING_UNVERIFIED",
		txHash: `0x${"a".repeat(64)}`,
	});
	fake.getSummary.mockResolvedValue({
		billingAccountId: ORG_BA_ID,
		balanceCredits: 20_000_000,
		ledger: [],
	});
});

describe("payment routes org funding & contract parity", () => {
	it("forwards valid billingAccountId across all four endpoints", async () => {
		const r1 = await intentsPOST(
			req("/api/v1/payments/intents", {
				method: "POST",
				body: { amountUsdCents: 200, billingAccountId: ORG_BA_ID },
			}),
		);
		expect(r1.status).toBe(200);
		expect(fake.createIntent).toHaveBeenCalledWith(
			expect.objectContaining({ billingAccountId: ORG_BA_ID }),
			expect.anything(),
		);

		const r2 = await attemptStatusGET(
			req(
				`/api/v1/payments/attempts/${ATTEMPT_ID}?billingAccountId=${ORG_BA_ID}`,
			),
			attemptContext,
		);
		expect(r2.status).toBe(200);
		expect(fake.getStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				attemptId: ATTEMPT_ID,
				billingAccountId: ORG_BA_ID,
			}),
			expect.anything(),
		);

		const r3 = await attemptSubmitPOST(
			req(`/api/v1/payments/attempts/${ATTEMPT_ID}/submit`, {
				method: "POST",
				body: { txHash: `0x${"a".repeat(64)}`, billingAccountId: ORG_BA_ID },
			}),
			attemptContext,
		);
		expect(r3.status).toBe(200);
		expect(fake.submitTxHash).toHaveBeenCalledWith(
			expect.objectContaining({
				attemptId: ATTEMPT_ID,
				billingAccountId: ORG_BA_ID,
			}),
			expect.anything(),
		);

		const r4 = await creditsSummaryGET(
			req(
				`/api/v1/payments/credits/summary?limit=10&billingAccountId=${ORG_BA_ID}`,
			),
		);
		expect(r4.status).toBe(200);
		expect(fake.getSummary).toHaveBeenCalledWith(
			expect.objectContaining({ limit: 10, billingAccountId: ORG_BA_ID }),
			expect.anything(),
		);
	});

	it("returns 400 Invalid query for empty ?billingAccountId= on both GET routes", async () => {
		const statusRes = await attemptStatusGET(
			req(`/api/v1/payments/attempts/${ATTEMPT_ID}?billingAccountId=`),
			attemptContext,
		);
		expect(statusRes.status).toBe(400);
		expect(fake.getStatus).not.toHaveBeenCalled();

		const summaryRes = await creditsSummaryGET(
			req("/api/v1/payments/credits/summary?billingAccountId="),
		);
		expect(summaryRes.status).toBe(400);
		expect(fake.getSummary).not.toHaveBeenCalled();
	});

	it("maps OrgAccountError refusals cleanly across all four routes (403/503, never 500)", async () => {
		const refusals = [
			{
				err: new OrgAccountError("not_allowed", "not allowed"),
				status: 403,
				code: "not_allowed",
			},
			{
				err: new OrgAccountError("org_suspended", "paused for audit"),
				status: 403,
				code: "org_suspended",
			},
			{
				err: new OrgAccountError("statement_unavailable", "jwks down"),
				status: 503,
				code: "statement_unavailable",
			},
		];

		for (const { err, status, code } of refusals) {
			fake.createIntent.mockRejectedValueOnce(err);
			fake.getStatus.mockRejectedValueOnce(err);
			fake.submitTxHash.mockRejectedValueOnce(err);
			fake.getSummary.mockRejectedValueOnce(err);

			const resIntent = await intentsPOST(
				req("/api/v1/payments/intents", {
					method: "POST",
					body: { amountUsdCents: 200, billingAccountId: ORG_BA_ID },
				}),
			);
			const resStatus = await attemptStatusGET(
				req(
					`/api/v1/payments/attempts/${ATTEMPT_ID}?billingAccountId=${ORG_BA_ID}`,
				),
				attemptContext,
			);
			const resSubmit = await attemptSubmitPOST(
				req(`/api/v1/payments/attempts/${ATTEMPT_ID}/submit`, {
					method: "POST",
					body: { txHash: `0x${"b".repeat(64)}`, billingAccountId: ORG_BA_ID },
				}),
				attemptContext,
			);
			const resSummary = await creditsSummaryGET(
				req(`/api/v1/payments/credits/summary?billingAccountId=${ORG_BA_ID}`),
			);

			for (const res of [resIntent, resStatus, resSubmit, resSummary]) {
				expect(res.status).toBe(status);
				const body = (await res.json()) as { error?: string; reason?: string };
				expect(body.error).toBe(code);
				if (code === "org_suspended") {
					expect(body.reason).toBe("paused for audit");
				}
			}
		}
	});
});
