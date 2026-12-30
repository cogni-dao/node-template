// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/agent-register.route`
 * Purpose: Name collisions at registration. The name is what an admin reads when deciding on an agent's asks, so a name that
 *   matches an existing user or one of this node's AI is 409 `name_taken`, and a name with hidden or direction characters is 400.
 * Scope: The real route handler with a fake container and database; no network.
 * Invariants: Nothing is written (no user, no billing account, no key) when the name is refused.
 * Side-effects: none
 */

import { NextRequest, type NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	nameTaken: vi.fn(),
	registerAgent: vi.fn(),
	billing: vi.fn(),
}));

vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(
			_o: unknown,
			handler: (ctx: unknown, request: Request) => Promise<NextResponse>,
		) =>
		(request: Request) =>
			handler({ log: { info: vi.fn() } }, request),
}));
vi.mock("@/app/_lib/auth/request-identity", () => ({
	issueAgentApiKey: () => "cogni_ag_sk_v1_fake",
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		agentAuthority: {
			nameTaken: fake.nameTaken,
			registerAgent: fake.registerAgent,
		},
		serviceAccountService: { getOrCreateBillingAccountForUser: fake.billing },
	}),
}));

import { POST } from "@/app/api/v1/agent/register/route";

const register = (name: unknown) =>
	POST(
		new NextRequest("http://localhost/api/v1/agent/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name }),
		}),
		undefined as never,
	);

beforeEach(() => {
	vi.clearAllMocks();
	fake.nameTaken.mockResolvedValue(false);
	fake.billing.mockResolvedValue({ id: "ba-1" });
});

describe("agent register: NAME_SAYS_WHO", () => {
	it("registers a conforming <github>-<for> name verbatim", async () => {
		const res = await register("alice-ops");
		expect(res.status).toBe(201);
		expect(fake.nameTaken).toHaveBeenCalledWith("alice-ops");
		// The user and its agent_principals row are one registerAgent call (task.0144): a fresh AI is never a user without a kind.
		expect(fake.registerAgent).toHaveBeenCalledWith({
			userId: expect.any(String),
			name: "alice-ops",
		});
		expect((await res.json()).userId).toBe(
			fake.registerAgent.mock.calls[0]?.[0].userId,
		);
	});

	it("a name that matches an existing user or this node's AI is 409 name_taken and writes nothing", async () => {
		fake.nameTaken.mockResolvedValue(true);
		const res = await register("node-ai");
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "name_taken" });
		expect(fake.registerAgent).not.toHaveBeenCalled();
		expect(fake.billing).not.toHaveBeenCalled();
	});

	it("auto-rejects non-conforming and hidden-character names with 400 invalid_name and zero lookups or writes", async () => {
		for (const bad of [
			"  Helper   bot ",
			"Helper bot",
			"Unnamed agent",
			"bot",
			"Alice-Ops",
			"alice--ops",
			"",
			`a-${"b".repeat(47)}`, // 49 chars
			"Gen\u200Beral assistant",
			"\u202Eevil",
			"a\u0000b",
		]) {
			const res = await register(bad);
			expect(res.status, JSON.stringify(bad)).toBe(400);
			expect(await res.json(), JSON.stringify(bad)).toEqual({
				error: "invalid_name",
			});
		}
		expect(fake.nameTaken).not.toHaveBeenCalled();
		expect(fake.registerAgent).not.toHaveBeenCalled();
	});

	it("malformed JSON and non-string name return 400 Invalid request", async () => {
		const badJson = await POST(
			new NextRequest("http://localhost/api/v1/agent/register", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{",
			}),
			undefined as never,
		);
		expect(badJson.status).toBe(400);
		expect(await badJson.json()).toEqual({ error: "Invalid request" });
		const nonString = await register(42);
		expect(nonString.status).toBe(400);
		expect(await nonString.json()).toEqual({ error: "Invalid request" });
		expect(fake.nameTaken).not.toHaveBeenCalled();
		expect(fake.registerAgent).not.toHaveBeenCalled();
	});
});
