// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/auth/proxy-routing`
 * Purpose: Unit tests for proxy.ts auth routing — the single authority for redirect logic.
 * Scope: Tests page-level routing (authed on / → /chat, unauthed on app routes → /) and API protection. Does not test NextAuth internals.
 * Invariants: Single authority for auth routing; no client-side redirect logic.
 * Side-effects: none (mocked getToken)
 * Links: src/proxy.ts, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/security-auth.md
 * @public
 */

import {
	GEO_PERIMETER_EVENTS,
	type GeoPolicyConfig,
} from "@cogni/geo-perimeter";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// --- Mocks ---

const mockGetToken = vi.fn();
let mockNodeGeoPolicy: GeoPolicyConfig | null = null;

vi.mock("@/node-geo-policy", () => ({
	get nodeGeoPolicy() {
		return mockNodeGeoPolicy;
	},
}));

vi.mock("next-auth/jwt", () => ({
	getToken: (...args: unknown[]) => mockGetToken(...args),
}));

vi.mock("@/auth", () => ({
	authSecret: "test-secret",
	authOptions: { secret: "test-secret" },
}));

// Perimeter observability — keep this a true unit (no pino/prom-client) and
// capture the denial event the proxy emits before any route handler runs.
const mockLoggerInfo = vi.fn();
vi.mock("@/shared/observability", () => ({
	EVENT_NAMES: {
		AUTH_PERIMETER_DENIED: "auth.perimeter.denied",
		GEO_SELF_TEST: "geo.perimeter.self_test",
		GEO_ACCESS: "geo.perimeter.access",
	},
	makeLogger: () => ({ info: mockLoggerInfo }),
}));
vi.mock("@/shared/config", () => ({
	getNodeId: () => "test-node",
}));

// Import after mocks
import {
	formatRevocableKey,
	REVOCABLE_KEY_PREFIX,
} from "@cogni/agent-grants/credentials";
import { proxy } from "@/proxy";

// --- Helpers ---

function makeRequest(path: string): NextRequest {
	return new NextRequest(new URL(path, "http://localhost:3000"));
}

function makeAgentRequest(
	path: string,
	authorization = "Bearer cogni_ag_sk_v1_test.payload.signature",
): NextRequest {
	return new NextRequest(new URL(path, "http://localhost:3000"), {
		headers: { authorization },
	});
}

function expectRedirectTo(res: Response, pathname: string): void {
	expect(res.status).toBe(307);
	const location = res.headers.get("location") ?? "";
	expect(new URL(location).pathname).toBe(pathname);
}

// --- Tests ---

describe("proxy — page-level routing", () => {
	beforeEach(() => {
		mockGetToken.mockReset();
	});

	it("redirects authenticated user on / to /chat", async () => {
		mockGetToken.mockResolvedValue({ id: "user-1" });

		const res = await proxy(makeRequest("/"));

		expectRedirectTo(res, "/chat");
	});

	it("passes through unauthenticated user on /", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/"));

		expect(res.status).toBe(200);
	});

	it("redirects unauthenticated user on /chat to /", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/chat"));

		expectRedirectTo(res, "/");
	});

	it("redirects unauthenticated user on /profile to /", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/profile"));

		expectRedirectTo(res, "/");
	});

	it("redirects unauthenticated user on /dashboard to /", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/dashboard"));

		expectRedirectTo(res, "/");
	});

	it("redirects unauthenticated user on /knowledge contribution page to /", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(
			makeRequest("/knowledge/contributions/contrib-example-123"),
		);

		expectRedirectTo(res, "/");
	});

	it("redirects unauthenticated user on /metrics to /", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/metrics"));

		expectRedirectTo(res, "/");
	});

	it("redirects unauthenticated user on /chat/some-id to /", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/chat/some-id"));

		expectRedirectTo(res, "/");
	});

	it("passes through authenticated user on /chat", async () => {
		mockGetToken.mockResolvedValue({ id: "user-1" });

		const res = await proxy(makeRequest("/chat"));

		expect(res.status).toBe(200);
	});

	it("passes through authenticated user on /profile", async () => {
		mockGetToken.mockResolvedValue({ id: "user-1" });

		const res = await proxy(makeRequest("/profile"));

		expect(res.status).toBe(200);
	});
});

describe("proxy — API route protection", () => {
	beforeEach(() => {
		mockGetToken.mockReset();
		mockLoggerInfo.mockReset();
	});

	it("allows /api/v1/public/* without auth", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/api/v1/public/health"));

		expect(res.status).toBe(200);
		// getToken should not even be called for public routes
		expect(mockGetToken).not.toHaveBeenCalled();
	});

	it("allows /api/v1/agent/register without auth", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/api/v1/agent/register"));

		expect(res.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();
	});

	it("allows the attestation start leg without auth — it IS the sign-in bootstrap", async () => {
		// task.5042. Someone signing in with GitHub has no session yet, so gating this
		// leg on one deadlocks: it is the request that gets them a session. Caught by
		// live validation — the route was made session-optional but the proxy still
		// 401'd it at the perimeter.
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(
			makeRequest("/api/v1/identity/bindings/import/start"),
		);

		expect(res.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();
	});

	it("allows the exact qualification path without a session (the operator's JWT is verified in the route)", async () => {
		// task.0278. The operator calls this with a service JWT, not a user session; the route verifies it.
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/api/v1/deploy/qualification"));

		expect(res.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();
	});

	it("does not open siblings of the qualification path", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/api/v1/deploy/qualification/other"));

		expect(res.status).toBe(401);
	});

	it("still rejects the sibling import leg unauthenticated", async () => {
		// Only the START leg is public. Redeeming a token must keep its session gate.
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/api/v1/identity/bindings/import"));

		expect(res.status).toBe(401);
	});

	it("rejects unauthenticated on /api/v1/cognition", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/api/v1/cognition"));

		expect(res.status).toBe(401);
	});

	it("allows agent bearer on /api/v1/cognition", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeAgentRequest("/api/v1/cognition"));

		expect(res.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();
	});

	it("allows unauthenticated GET and DELETE on /api/v1/mcp for 405, while keeping POST, PUT, and siblings protected (task.0306)", async () => {
		mockGetToken.mockResolvedValue(null);

		for (const method of ["GET", "DELETE"] as const) {
			const res = await proxy(
				new NextRequest(new URL("/api/v1/mcp", "http://localhost:3000"), {
					method,
				}),
			);
			expect(res.status, method).toBe(200);
		}
		expect(mockGetToken).not.toHaveBeenCalled();

		for (const [method, path] of [
			["POST", "/api/v1/mcp"],
			["PUT", "/api/v1/mcp"],
			["GET", "/api/v1/mcp/other"],
		] as const) {
			const res = await proxy(
				new NextRequest(new URL(path, "http://localhost:3000"), { method }),
			);
			expect(res.status, `${method} ${path}`).toBe(401);
		}

		const bearerPost = await proxy(
			new NextRequest(new URL("/api/v1/mcp", "http://localhost:3000"), {
				method: "POST",
				headers: {
					authorization: "Bearer cogni_ag_sk_v1_test.payload.signature",
				},
			}),
		);
		expect(bearerPost.status).toBe(200);
	});

	it("allows cogni_sb_mcp_v1_ bearer ONLY on POST /api/v1/mcp and rejects other methods/routes", async () => {
		mockGetToken.mockResolvedValue(null);
		const auth = "Bearer cogni_sb_mcp_v1_payloadABC1234567890.sigXYZ1234567890";

		const allowed = await proxy(
			new NextRequest(new URL("/api/v1/mcp", "http://localhost:3000"), {
				method: "POST",
				headers: { authorization: auth },
			}),
		);
		expect(allowed.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();

		for (const [method, path] of [
			["PUT", "/api/v1/mcp"],
			["POST", "/api/v1/mcp/other"],
			["POST", "/api/v1/schedules"],
			["GET", "/api/v1/agent/me"],
		] as const) {
			const res = await proxy(
				new NextRequest(new URL(path, "http://localhost:3000"), {
					method,
					headers: { authorization: auth },
				}),
			);
			expect(res.status, `${method} ${path}`).toBe(401);
		}
	});

	it("allows a well-formed revocable bearer through the perimeter, and rejects an unknown bearer prefix (task.0070)", async () => {
		mockGetToken.mockResolvedValue(null);

		const revocable = await proxy(
			makeAgentRequest(
				"/api/v1/agent/credentials/rotate",
				`Bearer ${formatRevocableKey("a".repeat(43))}`,
			),
		);
		expect(revocable.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();

		const v3 = await proxy(
			makeAgentRequest(
				"/api/v1/agent/credentials/rotate",
				"Bearer cogni_ag_sk_v3_abc",
			),
		);
		expect(v3.status).toBe(401);
	});

	it("lets a compact-JWT service assertion through the perimeter to the handler, and still rejects a one-segment unknown bearer (story.0038)", async () => {
		mockGetToken.mockResolvedValue(null);
		const jwt =
			"Bearer eyJhbGciOiJFZERTQSJ9.eyJpc3MiOiJodHRwczovL3guaW8ifQ.c2lnbmF0dXJl";

		const assertion = await proxy(
			makeAgentRequest("/api/v1/knowledge/index", jwt),
		);
		expect(assertion.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();

		const unknown = await proxy(
			makeAgentRequest("/api/v1/knowledge/index", "Bearer notajwt"),
		);
		expect(unknown.status).toBe(401);
	});

	it("rejects a revocable bearer with a bad shape or checksum at the perimeter, before any route handler (CHECKSUM_BEFORE_DB)", async () => {
		mockGetToken.mockResolvedValue(null);
		mockLoggerInfo.mockClear();
		const good = formatRevocableKey("a".repeat(43));
		const badChecksum = `${good.slice(0, -1)}${good.endsWith("A") ? "B" : "A"}`;
		for (const token of [
			`${REVOCABLE_KEY_PREFIX}abc`,
			badChecksum,
			`${good}x`,
		]) {
			const res = await proxy(
				makeAgentRequest("/api/v1/knowledge", `Bearer ${token}`),
			);
			expect(res.status).toBe(401);
		}
		expect(mockLoggerInfo).toHaveBeenCalledWith(
			expect.objectContaining({
				routeId: "auth.perimeter",
				reason: "bad_key_format",
				status: 401,
			}),
			expect.anything(),
		);
		// The denial event never carries the token.
		expect(JSON.stringify(mockLoggerInfo.mock.calls)).not.toContain(
			good.slice(-10),
		);
	});

	it("rejects unauthenticated on /api/v1/*", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/api/v1/users/me"));

		expect(res.status).toBe(401);
		const body = await res.json();
		expect(body.error).toBe("Unauthorized");
	});

	it("logs a perimeter denial event when rejecting an unauthenticated /api/v1 request", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeRequest("/api/v1/users/me"));

		expect(res.status).toBe(401);
		expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
		const [fields, msg] = mockLoggerInfo.mock.calls[0];
		expect(msg).toBe("auth.perimeter.denied");
		expect(fields).toMatchObject({
			event: "auth.perimeter.denied",
			routeId: "auth.perimeter",
			route: "/api/v1/users/me",
			method: "GET",
			reason: "no_session",
			status: 401,
		});
		expect(typeof fields.reqId).toBe("string");
	});

	it("does NOT log a perimeter denial when an agent bearer is allowed through", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeAgentRequest("/api/v1/cognition"));

		expect(res.status).toBe(200);
		expect(mockLoggerInfo).not.toHaveBeenCalled();
	});

	it("allows authenticated on /api/v1/*", async () => {
		mockGetToken.mockResolvedValue({ id: "user-1" });

		const res = await proxy(makeRequest("/api/v1/users/me"));

		expect(res.status).toBe(200);
	});

	it("allows agent bearer on /api/v1/chat/completions", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeAgentRequest("/api/v1/chat/completions"));

		expect(res.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();
	});

	it("allows agent bearer on /api/v1/agent/runs", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeAgentRequest("/api/v1/agent/runs"));

		expect(res.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();
	});

	it("allows agent bearer on /api/v1/ai/chat (agent-first)", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeAgentRequest("/api/v1/ai/chat"));

		expect(res.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();
	});

	it("allows agent bearer on /api/v1/ai/models (agent-first)", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeAgentRequest("/api/v1/ai/models"));

		expect(res.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();
	});

	it("allows agent bearer on /api/v1/schedules/* (agent-first)", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(makeAgentRequest("/api/v1/schedules/my-schedule"));

		expect(res.status).toBe(200);
		expect(mockGetToken).not.toHaveBeenCalled();
	});
});

describe("proxy — the Admin API takes a session or a bearer; the route runs the one admin check (ONE_ADMIN_CHECK)", () => {
	beforeEach(() => {
		mockGetToken.mockReset();
	});

	it("lets a bearer through to /api/v1/admin/* without refusing it at the perimeter", async () => {
		const res = await proxy(makeAgentRequest("/api/v1/admin/ai-access"));

		expect(res.status).toBe(200);
		expect(await res.text()).not.toContain("human_session_required");
	});

	it("still lets a session request through to /api/v1/admin/*", async () => {
		mockGetToken.mockResolvedValue({ sub: "admin-1" });

		const res = await proxy(makeRequest("/api/v1/admin/ai-access"));

		expect(res.status).toBe(200);
	});
});

describe("proxy — unmatched routes", () => {
	beforeEach(() => {
		mockGetToken.mockReset();
	});

	it("passes through unmatched routes without checking auth", async () => {
		// Routes not in APP_ROUTES and not /api/v1/* should pass through
		const res = await proxy(makeRequest("/api/auth/callback/github"));

		expect(res.status).toBe(200);
		// getToken should not be called for non-auth routes
		expect(mockGetToken).not.toHaveBeenCalled();
	});
});

// A verified Cloudflare peer (x-real-ip in Cloudflare CIDRs) reporting a US visitor.
const CF_US_VISITOR = {
	"x-real-ip": "172.64.1.1",
	"cf-connecting-ip": "8.8.8.8",
	"cf-ipcountry": "US",
} as const;

describe("proxy — opt-in geo perimeter", () => {
	const origBaseUrl = process.env.APP_BASE_URL;
	const origAliasHosts = process.env.APP_ALIAS_HOSTS;

	beforeEach(() => {
		mockGetToken.mockReset();
		mockLoggerInfo.mockReset();
		mockNodeGeoPolicy = null;
		process.env.APP_BASE_URL = "https://example.cognidao.org";
		process.env.APP_ALIAS_HOSTS = "example-us.cognidao.org";
	});

	afterEach(() => {
		mockNodeGeoPolicy = null;
		if (origBaseUrl === undefined) delete process.env.APP_BASE_URL;
		else process.env.APP_BASE_URL = origBaseUrl;
		if (origAliasHosts === undefined) delete process.env.APP_ALIAS_HOSTS;
		else process.env.APP_ALIAS_HOSTS = origAliasHosts;
	});

	it("adds no geo headers and skips geo lookups when nodeGeoPolicy is null", async () => {
		mockGetToken.mockResolvedValue(null);

		const res = await proxy(
			new NextRequest("https://example.cognidao.org/", {
				headers: {
					host: "example.cognidao.org",
					...CF_US_VISITOR,
				},
			}),
		);

		expect(res.status).toBe(200);
		expect(res.headers.get("x-cogni-geo-site-jurisdiction")).toBeNull();
		expect(mockLoggerInfo).not.toHaveBeenCalled();
	});

	it("enforces 307 redirect, 451 misaligned write, header stripping, and qualification infra bypass when opted in", async () => {
		mockGetToken.mockResolvedValue(null);
		mockNodeGeoPolicy = {
			redirectCountries: ["US"],
			aliasLabel: "us",
			primaryJurisdiction: "region-a",
			aliasJurisdiction: "region-b",
			redirectEnabled: true,
		};

		// US visitor on a primary page redirects 307 to the paired alias host.
		const redirectRes = await proxy(
			new NextRequest("https://example.cognidao.org/?tab=home", {
				headers: {
					host: "example.cognidao.org",
					...CF_US_VISITOR,
				},
			}),
		);
		expect(redirectRes.status).toBe(307);
		expect(redirectRes.headers.get("location")).toBe(
			"https://example-us.cognidao.org/?tab=home",
		);
		expect(redirectRes.headers.get("cache-control")).toBe("no-store");
		expect(redirectRes.headers.get("x-cogni-geo-site-jurisdiction")).toBe(
			"region-a",
		);
		// No GeoIP lookup is configured, so no self-test event is emitted.
		expect(mockLoggerInfo).not.toHaveBeenCalledWith(
			expect.objectContaining({ event: GEO_PERIMETER_EVENTS.GEO_SELF_TEST }),
			GEO_PERIMETER_EVENTS.GEO_SELF_TEST,
		);
		expect(mockLoggerInfo).toHaveBeenCalledWith(
			expect.objectContaining({
				event: GEO_PERIMETER_EVENTS.GEO_ACCESS,
				action: "redirect_alias",
				status: 307,
			}),
			GEO_PERIMETER_EVENTS.GEO_ACCESS,
		);

		// 451 beats 307: a misaligned write is refused even on public API routes.
		const blockedRes = await proxy(
			new NextRequest("https://example.cognidao.org/api/v1/public/open", {
				method: "POST",
				headers: {
					host: "example.cognidao.org",
					...CF_US_VISITOR,
				},
			}),
		);
		expect(blockedRes.status).toBe(451);
		expect(blockedRes.headers.get("cache-control")).toBe("no-store");
		expect(blockedRes.headers.get("x-cogni-geo-site-jurisdiction")).toBe(
			"region-a",
		);
		expect(await blockedRes.json()).toMatchObject({
			error: "region_restricted",
			country: "US",
			siteJurisdiction: "region-a",
		});
		expect(mockLoggerInfo).toHaveBeenCalledWith(
			expect.objectContaining({
				event: GEO_PERIMETER_EVENTS.GEO_ACCESS,
				action: "block_451",
				status: 451,
			}),
			GEO_PERIMETER_EVENTS.GEO_ACCESS,
		);

		// Qualification route bypasses geo blocking as infra.
		const infraRes = await proxy(
			new NextRequest(
				"https://example.cognidao.org/api/v1/deploy/qualification",
				{
					method: "POST",
					headers: {
						host: "example.cognidao.org",
						...CF_US_VISITOR,
						"x-cogni-geo-visitor-country": "CA",
					},
				},
			),
		);
		expect(infraRes.status).toBe(200);
		expect(infraRes.headers.get("x-cogni-geo-site-jurisdiction")).toBe(
			"region-a",
		);
		expect(
			infraRes.headers.get("x-middleware-request-x-cogni-geo-visitor-country"),
		).toBeNull();
	});

	it("forwards sanitized geo headers on agent-bearer and final passNext exits and keeps EVENT_NAMES parity", async () => {
		const actualObs = await vi.importActual<
			typeof import("@/shared/observability")
		>("@/shared/observability");
		expect(actualObs.EVENT_NAMES.GEO_SELF_TEST).toBe(
			GEO_PERIMETER_EVENTS.GEO_SELF_TEST,
		);
		expect(actualObs.EVENT_NAMES.GEO_ACCESS).toBe(
			GEO_PERIMETER_EVENTS.GEO_ACCESS,
		);

		mockNodeGeoPolicy = {
			redirectCountries: ["US"],
			aliasLabel: "us",
			primaryJurisdiction: "region-a",
			aliasJurisdiction: "region-b",
			redirectEnabled: false,
		};

		// Agent-bearer exit (app/src/proxy.ts passNext).
		const agentRes = await proxy(
			new NextRequest("https://example.cognidao.org/api/v1/cognition", {
				headers: {
					host: "example.cognidao.org",
					authorization: "Bearer cogni_ag_sk_v1_test.payload.signature",
					...CF_US_VISITOR,
					"x-cogni-geo-visitor-country": "CA",
					"x-cogni-geo-spoofed": "1",
				},
			}),
		);
		expect(agentRes.status).toBe(200);
		expect(agentRes.headers.get("x-cogni-geo-site-jurisdiction")).toBe(
			"region-a",
		);
		expect(
			agentRes.headers.get("x-middleware-request-x-cogni-geo-visitor-country"),
		).toBe("US");
		expect(
			agentRes.headers.get("x-middleware-request-x-cogni-geo-spoofed"),
		).toBeNull();
		expect(
			agentRes.headers.get("x-middleware-request-x-cogni-geo-country-tier"),
		).toBe("redirect");

		// Final return exit (session authenticated app route passNext).
		mockGetToken.mockResolvedValue({ id: "user-1" });
		const finalRes = await proxy(
			new NextRequest("https://example.cognidao.org/chat", {
				headers: {
					host: "example.cognidao.org",
					...CF_US_VISITOR,
					"x-cogni-geo-visitor-country": "CA",
					"x-cogni-geo-spoofed": "1",
				},
			}),
		);
		expect(finalRes.status).toBe(200);
		expect(finalRes.headers.get("x-cogni-geo-site-jurisdiction")).toBe(
			"region-a",
		);
		expect(
			finalRes.headers.get("x-middleware-request-x-cogni-geo-visitor-country"),
		).toBe("US");
		expect(
			finalRes.headers.get("x-middleware-request-x-cogni-geo-spoofed"),
		).toBeNull();
		expect(
			finalRes.headers.get(
				"x-middleware-request-x-cogni-geo-effective-jurisdiction",
			),
		).toBe("region-b");
	});
});
