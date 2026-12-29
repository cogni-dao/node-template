// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/mcp/route`
 * Purpose: POST /api/v1/mcp — this node's stateless Streamable HTTP MCP endpoint (`@cogni-dao/node-mcp`): 13 read tools and 7 write tools.
 * Scope: Auth and transport hand-off. A signed-in human or a registered bearer agent; anything else is 401 before MCP runs.
 * Invariants:
 *   - STATELESS_CONTAINERS: no session id, JSON responses; GET and DELETE are not served (405).
 *   - SAME_AUTHORITY_PLANE: route auth verifies the caller; scope-gated write tools call `authorizeRoute` (routeId `mcp.<tool>`) and service-gated writes (`close`/`merge`) enforce owner-or-admin / `ONE_ADMIN_CHECK` inside `ContributionService`.
 *   - NO_SECRETS_IN_LOGS: `mcp.request` and `mcp.tool_call` carry ids, names, outcomes and durations only.
 * Side-effects: IO (HTTP response; reads and writes through the existing routes and handlers)
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import { randomUUID } from "node:crypto";
import type { SessionUser } from "@cogni/node-shared";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import {
	isSandboxMcpToken,
	sandboxMcpSessionStore,
	verifySandboxMcpToken,
} from "@/app/_lib/auth/sandbox-mcp-token";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { createNodeMcpServer } from "@/mcp/server";
import { makeLogger } from "@/shared/observability";
import { nodeMcpPorts } from "./_ports";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const mcpLogger = makeLogger({ component: "McpRoute" });

const VALID_REQUEST_ID = /^[a-zA-Z0-9_-]{1,64}$/;

function extractBearer(authHeader: string | null): string | null {
	if (!authHeader?.toLowerCase().startsWith("bearer ")) {
		return null;
	}
	const token = authHeader.slice(7).trimStart();
	return token || null;
}

/**
 * Route-local auth resolver for POST /api/v1/mcp only (ROUTE_PINNED_SANDBOX_MCP).
 * Shared `resolveRequestIdentity()` rejects `cogni_sb_mcp_v1_` on every other HTTP route.
 */
async function getMcpSessionUser(): Promise<SessionUser | null> {
	try {
		const h = await headers();
		const bearer = extractBearer(h.get("authorization"));
		if (bearer && isSandboxMcpToken(bearer)) {
			const payload = verifySandboxMcpToken(bearer);
			if (!payload) return null;
			return {
				id: payload.sub,
				walletAddress: null,
				displayName: null,
				avatarColor: null,
				via: "bearer",
			};
		}
	} catch (err) {
		mcpLogger.warn(
			{
				event: "mcp.sandbox_auth_error",
				error: err instanceof Error ? err.name : "unknown",
			},
			"mcp.sandbox_auth_error",
		);
		return null;
	}
	return getSessionUser();
}

function methodNotAllowedResponse(request: Request): NextResponse {
	const incoming = request.headers.get("x-request-id");
	const reqId =
		incoming && VALID_REQUEST_ID.test(incoming) ? incoming : randomUUID();
	return NextResponse.json(
		{
			jsonrpc: "2.0",
			error: { code: -32000, message: "Method Not Allowed: use POST" },
			id: null,
		},
		{
			status: 405,
			headers: {
				allow: "POST",
				"cache-control": "no-store",
				"x-request-id": reqId,
			},
		},
	);
}

/** Standalone 405 outside auth wrapper so unauthenticated GET/DELETE also return 405 + Allow: POST. */
export async function GET(request: Request): Promise<NextResponse> {
	return methodNotAllowedResponse(request);
}

export async function DELETE(request: Request): Promise<NextResponse> {
	return methodNotAllowedResponse(request);
}

export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "mcp",
		// One POST carries any MCP method, reads and writes alike, so no single route door fits: reads share POST (KNOWLEDGE_READ_OPEN); each write tool calls authorizeRoute itself (mcp.<tool>).
		bearerWrite:
			"per-tool door: reads share POST (KNOWLEDGE_READ_OPEN); scope-gated writes call agentAuthority.authorizeRoute (routeId mcp.<tool>) and service-gated writes (close/merge) enforce owner-or-admin / ONE_ADMIN_CHECK inside ContributionService",
		auth: { mode: "required", getSessionUser: getMcpSessionUser },
	},
	async (ctx, request, sessionUser) => {
		const bearer = extractBearer(request.headers.get("authorization"));
		const isSandboxBearer = Boolean(bearer && isSandboxMcpToken(bearer));
		const sandboxPayload = isSandboxBearer
			? verifySandboxMcpToken(bearer as string)
			: null;
		if (isSandboxBearer && !sandboxPayload) {
			return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
		}

		const dispatch = async () => {
			const handle = createNodeMcpServer(
				nodeMcpPorts(sessionUser, ctx),
				ctx.log,
			);
			const response = await handle(request, {
				caller: {
					userId: sessionUser.id,
					via: sessionUser.via === "session" ? "session" : "bearer",
				},
				reqId: ctx.reqId,
			});
			const headersOut = new Headers(response.headers);
			headersOut.set("x-request-id", ctx.reqId);
			return new NextResponse(response.body, {
				status: response.status,
				headers: headersOut,
			});
		};

		if (!sandboxPayload) {
			return dispatch();
		}

		// Pre-resolve principal class & acting principal before entering the ALS scope so
		// synchronous `routeAttribution` stays fail-closed (no async inside attribution).
		const authority = getContainer().agentAuthority;
		let principalClass = "unclassified";
		let actingPrincipalId: string | null = null;
		try {
			principalClass = await authority.principalClass(sessionUser.id);
			if (principalClass === "external") {
				actingPrincipalId = sessionUser.id;
			} else if (principalClass === "human") {
				// Fail closed: never default a missing principalSlug to NODE_AI_PRINCIPAL.
				actingPrincipalId = sandboxPayload.principalSlug
					? await authority.resolvePrincipal(sandboxPayload.principalSlug)
					: null;
			}
		} catch (err) {
			ctx.log.warn(
				{
					event: "mcp.sandbox_principal_lookup_failed",
					error: err instanceof Error ? err.name : "unknown",
				},
				"mcp.sandbox_principal_lookup_failed",
			);
			principalClass = "unavailable";
			actingPrincipalId = null;
		}

		return sandboxMcpSessionStore.run(
			{
				user: sessionUser,
				graphId: sandboxPayload.graphId,
				...(sandboxPayload.principalSlug
					? { principalSlug: sandboxPayload.principalSlug }
					: {}),
				runId: sandboxPayload.runId,
				...(sandboxPayload.runKind ? { runKind: sandboxPayload.runKind } : {}),
				principalClass,
				actingPrincipalId,
			},
			dispatch,
		);
	},
);
