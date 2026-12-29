// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@/proxy`
 * Purpose: Next.js 16 proxy (formerly middleware) for route protection.
 * Scope: Root-level proxy. Enforces session auth on /api/v1/* routes and page-level routing (redirect unauthenticated users away from app routes, redirect authenticated users from landing to /chat). Does not handle public infrastructure endpoints (e.g., /api/metrics, /api/health).
 * Invariants: /api/v1/public/* accessible without auth; /api/v1/* with cogni_ag_sk_v1_ bearer
 *   passes through (route handler validates token); a revocable-key bearer passes only when its shape and checksum hold (else 401 here,
 *   before any database read); `cogni_sb_mcp_v1_` bearer passes through ONLY for `POST /api/v1/mcp` (rejected on all other routes/methods); other /api/v1/* require session.
 *   Single authority for auth routing — no client-side redirect logic.
 * Side-effects: none
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/security-auth.md
 * @public
 */

/* eslint-disable boundaries/no-unknown-files */

import { randomUUID } from "node:crypto";
import {
	isWellFormedRevocableKey,
	REVOCABLE_KEY_PREFIX,
} from "@cogni/agent-grants/credentials";
import {
	createNextGeoProxyHelper,
	type GeoPerimeterEvent,
	type NextGeoProxyHelper,
} from "@cogni/geo-perimeter/server";
import { type NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";

import { authOptions, authSecret } from "@/auth";
import { nodeGeoPolicy } from "@/node-geo-policy";
import { getNodeId } from "@/shared/config";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";

/** App routes that require authentication — unauthenticated visitors are redirected to /. */
const APP_ROUTES = [
	"/chat",
	"/dashboard",
	"/profile",
	"/credits",
	"/gov",
	"/knowledge",
	"/metrics",
	"/schedules",
	"/setup",
	"/work",
	"/activity",
	"/admin",
];

function isAppRoute(pathname: string): boolean {
	return APP_ROUTES.some(
		(route) => pathname === route || pathname.startsWith(`${route}/`),
	);
}

// The signed-key prefix is wire format; the revocable-key prefix has ONE definition, in the package.
const AGENT_BEARER_PREFIXES = [
	"Bearer cogni_ag_sk_v1_",
	`Bearer ${REVOCABLE_KEY_PREFIX}`,
];

// Kept as a pure string constant so proxy.ts never pulls Node crypto/async_hooks from sandbox-mcp-token.
const SANDBOX_MCP_BEARER_PREFIX = "Bearer cogni_sb_mcp_v1_";

function isSandboxMcpBearerRequest(
	req: NextRequest,
	pathname: string,
): boolean {
	if (pathname !== "/api/v1/mcp" || req.method !== "POST") return false;
	const authorization = req.headers.get("authorization");
	return Boolean(authorization?.startsWith(SANDBOX_MCP_BEARER_PREFIX));
}

function isPublicApiRoute(pathname: string, method: string): boolean {
	// Agent register is the one bootstrap seam left open: register → key →
	// everything else (cognition included) requires that principal.
	//
	// The attestation START leg is the HUMAN bootstrap seam, for the same reason
	// (task.5042): someone signing in with GitHub has no session yet, so requiring
	// one here is a deadlock — it is the request that gets them a session. Safe to
	// expose because the leg reads nothing and returns nothing sensitive: it mints
	// a single-use challenge and hands back a URL built entirely from THIS node's
	// own configured origin and node id. Nothing about who is asking changes it.
	// The signed-in LINK mode of the same route still resolves its session inside
	// the handler, so nothing is weakened for that path.
	return (
		pathname.startsWith("/api/v1/public/") ||
		pathname === "/api/v1/agent/register" ||
		pathname === "/api/v1/identity/bindings/import/start" ||
		// Release qualification (task.0278): the operator's service JWT is verified in the route, over a bearer that can
		// exceed the perimeter's service-assertion shape on a canary with many services.
		pathname === "/api/v1/deploy/qualification" ||
		// Stateless MCP (task.0306): route.ts answers GET/DELETE with 405 + Allow: POST + x-request-id
		// without touching any store or session; POST remains auth-protected.
		(pathname === "/api/v1/mcp" && (method === "GET" || method === "DELETE"))
	);
}

function isAgentApiRoute(pathname: string): boolean {
	// Any /api/v1/* route may accept machine bearer tokens — route handlers
	// do the actual token validation and return 401 for invalid/missing creds.
	return pathname.startsWith("/api/v1/");
}

/**
 * A revocable-key bearer whose shape or checksum fails (CHECKSUM_BEFORE_DB). Refused at the perimeter, so it never reaches a route handler,
 * the credential store or its pool. The format has ONE definition, in the package.
 */
function hasMalformedRevocableBearer(req: NextRequest): boolean {
	const authorization = req.headers.get("authorization");
	const bearerPrefix = `Bearer ${REVOCABLE_KEY_PREFIX}`;
	return (
		authorization !== null &&
		authorization.startsWith(bearerPrefix) &&
		!isWellFormedRevocableKey(authorization.slice("Bearer ".length))
	);
}

/**
 * A service assertion (story.0038) is a compact JWT: three base64url segments after `Bearer `. The route's identity resolver verifies it against the trusted
 * homes; the perimeter only lets it through to the handler, like any other agent bearer.
 */
const SERVICE_ASSERTION_BEARER =
	/^Bearer [A-Za-z0-9_-]{4,2048}\.[A-Za-z0-9_-]{4,2048}\.[A-Za-z0-9_-]{4,512}$/;

function hasAgentBearer(req: NextRequest): boolean {
	const authorization = req.headers.get("authorization");
	return (
		authorization !== null &&
		(AGENT_BEARER_PREFIXES.some((prefix) => authorization.startsWith(prefix)) ||
			SERVICE_ASSERTION_BEARER.test(authorization))
	);
}

// Perimeter denials are rejected here, before any route handler runs, so the
// request-scoped logger (wrapRouteHandlerWithLogging) never observes them —
// leaving auth failures invisible in Loki. Emit a structured denial event from
// the proxy instead. Lazy + fully guarded: observability must never crash the
// auth decision (or middleware init / tests).
let perimeterLogger: ReturnType<typeof makeLogger> | undefined;
function perimeterLog(): ReturnType<typeof makeLogger> {
	if (!perimeterLogger) {
		let nodeId = "unknown";
		try {
			nodeId = getNodeId();
		} catch {
			// repo-spec unavailable (e.g. test env) — fall back to "unknown".
		}
		perimeterLogger = makeLogger({ nodeId });
	}
	return perimeterLogger;
}

/** Why an unauthenticated /api/v1 request was rejected at the perimeter. */
type PerimeterDenyReason = "no_session" | "no_auth_secret" | "bad_key_format";

function logPerimeterDenial(
	req: NextRequest,
	reason: PerimeterDenyReason,
): void {
	try {
		// Direct logger call (not logEvent): AUTH_PERIMETER_DENIED is an
		// operator-local event, and logEvent only types the shared registry —
		// the same pattern as ADAPTER_GITHUB_REPO_WRITE_ERROR / NODE_*_COMPLETE.
		perimeterLog().info(
			{
				event: EVENT_NAMES.AUTH_PERIMETER_DENIED,
				reqId: randomUUID(),
				routeId: "auth.perimeter",
				route: req.nextUrl.pathname,
				method: req.method,
				reason,
				status: 401,
			},
			EVENT_NAMES.AUTH_PERIMETER_DENIED,
		);
	} catch {
		// Never let an observability failure break the auth perimeter.
	}
}

let cachedGeoHelper:
	| {
			readonly policy: typeof nodeGeoPolicy;
			readonly baseUrl: string | undefined;
			readonly aliasHosts: string | undefined;
			readonly helper: NextGeoProxyHelper;
	  }
	| undefined;

function getGeoProxyHelper(): NextGeoProxyHelper | null {
	if (nodeGeoPolicy === null) {
		return null;
	}
	const baseUrl = process.env.APP_BASE_URL;
	const aliasHosts = process.env.APP_ALIAS_HOSTS;
	if (
		cachedGeoHelper &&
		cachedGeoHelper.policy === nodeGeoPolicy &&
		cachedGeoHelper.baseUrl === baseUrl &&
		cachedGeoHelper.aliasHosts === aliasHosts
	) {
		return cachedGeoHelper.helper;
	}
	const helper = createNextGeoProxyHelper({
		policy: nodeGeoPolicy,
		baseUrl,
		aliasHosts,
		onEvent: (ev: GeoPerimeterEvent) => {
			try {
				perimeterLog().info(ev, ev.event);
			} catch {
				// Never let geo observability break request handling.
			}
		},
	});
	cachedGeoHelper = { policy: nodeGeoPolicy, baseUrl, aliasHosts, helper };
	return helper;
}

export async function proxy(req: NextRequest): Promise<NextResponse> {
	const { pathname } = req.nextUrl;
	const isPublicApi = isPublicApiRoute(pathname, req.method);
	const isAgentBearerRequest =
		(isAgentApiRoute(pathname) && hasAgentBearer(req)) ||
		isSandboxMcpBearerRequest(req, pathname);

	// --- Opt-in geo perimeter (zero lookup or header work when nodeGeoPolicy === null) ---
	let passThroughGeo:
		| {
				readonly requestHeaders: Headers;
				readonly responseHeaders: Readonly<Record<string, string>>;
		  }
		| undefined;
	const geoHelper = getGeoProxyHelper();
	if (geoHelper !== null) {
		const geoOutcome = geoHelper.evaluate({
			method: req.method,
			pathname,
			search: req.nextUrl.search,
			host: req.nextUrl.host,
			headers: req.headers,
			hasAgentBearerSyntax: isAgentBearerRequest,
		});
		if (geoOutcome.action === "block_451") {
			return NextResponse.json(geoOutcome.body, {
				status: 451,
				headers: geoOutcome.responseHeaders,
			});
		}
		if (geoOutcome.action === "redirect_307") {
			return NextResponse.redirect(geoOutcome.location, {
				status: 307,
				headers: geoOutcome.responseHeaders,
			});
		}
		passThroughGeo = {
			requestHeaders: geoOutcome.requestHeaders,
			responseHeaders: geoOutcome.responseHeaders,
		};
	}

	const passNext = (): NextResponse => {
		if (!passThroughGeo) {
			return NextResponse.next();
		}
		const res = NextResponse.next({
			request: { headers: passThroughGeo.requestHeaders },
		});
		for (const [name, value] of Object.entries(passThroughGeo.responseHeaders)) {
			res.headers.set(name, value);
		}
		return res;
	};

	// Allow public namespace without authentication
	if (isPublicApi) {
		return passNext();
	}

	if (isAgentApiRoute(pathname) && hasMalformedRevocableBearer(req)) {
		logPerimeterDenial(req, "bad_key_format");
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}

	// Resolve token once — reused for both page and API checks.
	// Only call getToken when the route actually needs auth checking.
	const needsAuth =
		pathname === "/" ||
		isAppRoute(pathname) ||
		(pathname.startsWith("/api/v1/") && !isAgentBearerRequest);
	const tokenSecret = authSecret || authOptions.secret;

	if (
		!tokenSecret &&
		pathname.startsWith("/api/v1/") &&
		!isAgentBearerRequest
	) {
		logPerimeterDenial(req, "no_auth_secret");
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}

	const token =
		tokenSecret && needsAuth
			? await getToken({ req, secret: tokenSecret })
			: null;

	const isLoggedIn = !!token;

	// --- Page-level routing (single authority, replaces client-side redirects) ---

	// Authenticated on landing page → redirect to /chat
	if (pathname === "/" && isLoggedIn) {
		return NextResponse.redirect(new URL("/chat", req.url));
	}

	// Unauthenticated on app routes → redirect to /
	if (isAppRoute(pathname) && !isLoggedIn) {
		return NextResponse.redirect(new URL("/", req.url));
	}

	// --- API route protection ---

	// Protect /api/v1/* routes (except /api/v1/public/* which was early-returned above)
	// IMPORTANT: All route handlers under /api/v1 must still call getServerSession() server-side.
	// This proxy provides early rejection for unauthenticated requests, but handlers
	// are responsible for their own auth enforcement.
	// Public unauthenticated endpoints must use /api/v1/public/* namespace.
	if (pathname.startsWith("/api/v1/")) {
		if (isAgentBearerRequest) {
			return passNext();
		}
		if (!isLoggedIn) {
			logPerimeterDenial(req, "no_session");
			return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
		}
	}

	return passNext();
}

export const config = {
	// Run proxy on page routes (landing + app) and API routes for uniform auth perimeter
	matcher: [
		"/",
		"/chat/:path*",
		"/dashboard/:path*",
		"/profile/:path*",
		"/credits/:path*",
		"/gov/:path*",
		"/knowledge/:path*",
		"/metrics/:path*",
		"/schedules/:path*",
		"/setup/:path*",
		"/work/:path*",
		"/activity/:path*",
		"/admin/:path*",
		"/api/v1/:path*",
	],
};
