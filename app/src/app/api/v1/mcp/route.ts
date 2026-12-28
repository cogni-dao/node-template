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
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { createNodeMcpServer } from "@/mcp/server";
import { nodeMcpPorts } from "./_ports";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const VALID_REQUEST_ID = /^[a-zA-Z0-9_-]{1,64}$/;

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
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) => {
		const handle = createNodeMcpServer(nodeMcpPorts(sessionUser, ctx), ctx.log);
		const response = await handle(request, {
			caller: {
				userId: sessionUser.id,
				via: sessionUser.via === "session" ? "session" : "bearer",
			},
			reqId: ctx.reqId,
		});
		const headers = new Headers(response.headers);
		headers.set("x-request-id", ctx.reqId);
		return new NextResponse(response.body, {
			status: response.status,
			headers,
		});
	},
);
