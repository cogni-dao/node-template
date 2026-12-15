// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/orgs.routes`
 * Purpose: Route-level verification of all v0 org & admin-org endpoints (`GET /.well-known/cogni-org`, `GET /api/v1/orgs`, `GET /api/v1/orgs/[orgId]`, `POST|DELETE /api/v1/orgs/[orgId]/spend`,
 *   `GET /api/v1/admin/orgs`, `POST /api/v1/admin/orgs/[orgId]/suspension`, and `GET|POST|DELETE /api/v1/admin/org-connections`).
 * Scope: Real route handlers over mocked session/container/bootstrap wrapper; no database or network.
 * Side-effects: none
 */

import { OwnerSourceUnavailableError } from "@cogni/agent-grants/orgs";
import { NextRequest, type NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const WALLET = "0x1111111111111111111111111111111111111111";

const fake = vi.hoisted(() => ({
	user: null as { id: string; via: "session" | "bearer" } | null,
	adminCheck: vi.fn(),
	orgStatement: vi.fn(),
	listMyOrgs: vi.fn(),
	orgView: vi.fn(),
	grantSpend: vi.fn(),
	removeSpend: vi.fn(),
	adminOrgs: vi.fn(),
	setSuspension: vi.fn(),
	connList: vi.fn(),
	connConnect: vi.fn(),
	connDisconnect: vi.fn(),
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
			handler({ log: fake.log }, request, undefined, context),
}));
vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: vi.fn(async () => fake.user),
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		log: fake.log,
		agentAuthority: {
			adminCheck: fake.adminCheck,
			orgStatement: fake.orgStatement,
			listMyOrgs: fake.listMyOrgs,
			orgView: fake.orgView,
			grantSpend: fake.grantSpend,
			removeSpend: fake.removeSpend,
			adminOrgs: fake.adminOrgs,
			setSuspension: fake.setSuspension,
			orgConnections: {
				list: fake.connList,
				connect: fake.connConnect,
				disconnect: fake.connDisconnect,
			},
		},
	}),
}));

import { GET as wellKnownOrgGET } from "@/app/.well-known/cogni-org/route";
import {
	DELETE as adminConnDELETE,
	GET as adminConnGET,
	POST as adminConnPOST,
} from "@/app/api/v1/admin/org-connections/route";
import { POST as adminSuspendPOST } from "@/app/api/v1/admin/orgs/[orgId]/suspension/route";
import { GET as adminOrgsGET } from "@/app/api/v1/admin/orgs/route";
import { GET as orgViewGET } from "@/app/api/v1/orgs/[orgId]/route";
import {
	DELETE as orgSpendDELETE,
	POST as orgSpendPOST,
} from "@/app/api/v1/orgs/[orgId]/spend/route";
import { GET as orgsGET } from "@/app/api/v1/orgs/route";

const req = (
	path: string,
	init: {
		method?: string;
		headers?: Record<string, string>;
		body?: unknown;
	} = {},
) =>
	new NextRequest(`http://localhost${path}`, {
		method: init.method ?? "GET",
		headers: {
			...(init.body !== undefined
				? { "content-type": "application/json" }
				: {}),
			...init.headers,
		},
		...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
	});

const orgParams = { params: Promise.resolve({ orgId: "org-1" }) };

beforeEach(() => {
	vi.clearAllMocks();
	fake.user = { id: "user-1", via: "session" };
	fake.adminCheck.mockResolvedValue("allow");
	fake.orgStatement.mockResolvedValue("hdr.payload.sig");
	fake.listMyOrgs.mockResolvedValue({ orgs: [], next: null });
	fake.orgView.mockResolvedValue({
		orgUserId: "org-1",
		name: "toks5",
		role: "admin",
		status: "connected",
		suspendReason: null,
		balance: 200,
		billingAccountId: "acct-1",
		canManage: true,
		adminLapsed: false,
		people: [],
		peopleNext: null,
		history: [],
		historyNext: null,
	});
	fake.grantSpend.mockResolvedValue({ changed: true, held: false });
	fake.removeSpend.mockResolvedValue({ changed: true });
	fake.adminOrgs.mockResolvedValue({ orgs: [], next: null });
	fake.setSuspension.mockResolvedValue({ status: "suspended" });
	fake.connList.mockResolvedValue({ connections: [], next: null });
	fake.connConnect.mockResolvedValue({
		origin: "https://target.test",
		status: "connected",
		reason: null,
	});
	fake.connDisconnect.mockResolvedValue({
		origin: "https://target.test",
		status: "disconnected",
		reason: null,
	});
});

describe("GET /.well-known/cogni-org", () => {
	it("serves signed statement with application/jwt and no-store", async () => {
		const res = await wellKnownOrgGET();
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("application/jwt");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await res.text()).toBe("hdr.payload.sig");
	});

	it("answers 404 when unversioned/unset or when signing throws", async () => {
		fake.orgStatement.mockResolvedValueOnce(null);
		expect((await wellKnownOrgGET()).status).toBe(404);

		fake.orgStatement.mockRejectedValueOnce(new Error("signer error"));
		const res = await wellKnownOrgGET();
		expect(res.status).toBe(404);
		expect(fake.log.error).toHaveBeenCalled();
	});
});

describe("human org routes (/api/v1/orgs*)", () => {
	it("refuses any Authorization header with 403 human_session_required and missing session with 401", async () => {
		const bearer = await orgsGET(
			req("/api/v1/orgs", { headers: { authorization: "Bearer token" } }),
			undefined as never,
		);
		expect(bearer.status).toBe(403);
		expect(await bearer.json()).toEqual({
			code: "human_session_required",
			error: "human_session_required",
		});

		fake.user = null;
		expect(
			(await orgsGET(req("/api/v1/orgs"), undefined as never)).status,
		).toBe(401);
		expect(
			(await orgViewGET(req("/api/v1/orgs/org-1"), orgParams)).status,
		).toBe(401);
		expect(
			(
				await orgSpendPOST(
					req("/api/v1/orgs/org-1/spend", {
						method: "POST",
						body: { wallet: WALLET },
					}),
					orgParams,
				)
			).status,
		).toBe(401);
	});

	it("forwards cursor and query params for list, single view, and spend grant/remove", async () => {
		const listRes = await orgsGET(
			req("/api/v1/orgs?after=https://prev.test"),
			undefined as never,
		);
		expect(listRes.status).toBe(200);
		expect(fake.listMyOrgs).toHaveBeenCalledWith("user-1", "https://prev.test");

		const viewRes = await orgViewGET(
			req("/api/v1/orgs/org-1?historyBefore=h1&peopleAfter=p1"),
			orgParams,
		);
		expect(viewRes.status).toBe(200);
		expect(fake.orgView).toHaveBeenCalledWith("user-1", "org-1", {
			historyBefore: "h1",
			peopleAfter: "p1",
		});

		const grantRes = await orgSpendPOST(
			req("/api/v1/orgs/org-1/spend", {
				method: "POST",
				body: { wallet: WALLET },
			}),
			orgParams,
		);
		expect(grantRes.status).toBe(200);
		expect(fake.grantSpend).toHaveBeenCalledWith(
			{ userId: "user-1" },
			"org-1",
			WALLET,
		);

		const removeRes = await orgSpendDELETE(
			req("/api/v1/orgs/org-1/spend", {
				method: "DELETE",
				body: { wallet: WALLET },
			}),
			orgParams,
		);
		expect(removeRes.status).toBe(200);
		expect(fake.removeSpend).toHaveBeenCalledWith(
			{ userId: "user-1" },
			"org-1",
			WALLET,
		);

		fake.grantSpend.mockRejectedValueOnce(
			new OwnerSourceUnavailableError("timeout"),
		);
		expect(
			(
				await orgSpendPOST(
					req("/api/v1/orgs/org-1/spend", {
						method: "POST",
						body: { wallet: WALLET },
					}),
					orgParams,
				)
			).status,
		).toBe(503);
	});
});

describe("admin org routes (/api/v1/admin/orgs* and /api/v1/admin/org-connections)", () => {
	it("fails closed on unauthenticated or non-admin callers without calling authority", async () => {
		fake.user = null;
		expect(
			(await adminOrgsGET(req("/api/v1/admin/orgs"), undefined as never))
				.status,
		).toBe(401);

		fake.user = { id: "non-admin", via: "session" };
		fake.adminCheck.mockResolvedValue("denied");
		expect(
			(await adminOrgsGET(req("/api/v1/admin/orgs"), undefined as never))
				.status,
		).toBe(403);
		expect(
			(
				await adminSuspendPOST(
					req("/api/v1/admin/orgs/org-1/suspension", {
						method: "POST",
						body: { suspend: true, reason: "abuse" },
					}),
					orgParams,
				)
			).status,
		).toBe(403);
		expect(
			(
				await adminConnGET(
					req("/api/v1/admin/org-connections"),
					undefined as never,
				)
			).status,
		).toBe(403);
		expect(
			(
				await adminConnPOST(
					req("/api/v1/admin/org-connections", {
						method: "POST",
						body: { origin: "https://target.test" },
					}),
					undefined as never,
				)
			).status,
		).toBe(403);
		expect(
			(
				await adminConnDELETE(
					req("/api/v1/admin/org-connections", {
						method: "DELETE",
						body: { origin: "https://target.test" },
					}),
					undefined as never,
				)
			).status,
		).toBe(403);
		expect(fake.adminOrgs).not.toHaveBeenCalled();
		expect(fake.setSuspension).not.toHaveBeenCalled();
		expect(fake.connConnect).not.toHaveBeenCalled();
	});

	it("allows verified admins to list, suspend/restore, and manage org connections", async () => {
		expect(
			(
				await adminOrgsGET(
					req("/api/v1/admin/orgs?after=https://prev.test"),
					undefined as never,
				)
			).status,
		).toBe(200);
		expect(fake.adminOrgs).toHaveBeenCalledWith("https://prev.test");

		const suspendRes = await adminSuspendPOST(
			req("/api/v1/admin/orgs/org-1/suspension", {
				method: "POST",
				body: { suspend: true, reason: "chargeback" },
			}),
			orgParams,
		);
		expect(suspendRes.status).toBe(200);
		expect(fake.setSuspension).toHaveBeenCalledWith({
			by: "user-1",
			orgUserId: "org-1",
			suspend: true,
			reason: "chargeback",
		});

		expect(
			(
				await adminConnGET(
					req("/api/v1/admin/org-connections?after=https://c.test"),
					undefined as never,
				)
			).status,
		).toBe(200);
		expect(fake.connList).toHaveBeenCalledWith("https://c.test");

		expect(
			(
				await adminConnPOST(
					req("/api/v1/admin/org-connections", {
						method: "POST",
						body: { origin: "https://target.test" },
					}),
					undefined as never,
				)
			).status,
		).toBe(200);
		expect(fake.connConnect).toHaveBeenCalledWith(
			"https://target.test",
			"user-1",
		);

		expect(
			(
				await adminConnDELETE(
					req("/api/v1/admin/org-connections", {
						method: "DELETE",
						body: { origin: "https://target.test" },
					}),
					undefined as never,
				)
			).status,
		).toBe(200);
		expect(fake.connDisconnect).toHaveBeenCalledWith(
			"https://target.test",
			"user-1",
		);
	});
});
