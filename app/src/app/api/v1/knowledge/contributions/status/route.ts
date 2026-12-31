// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/knowledge/contributions/status/route`
 * Purpose: POST to batch-check open/merged/closed/not_found state and Dolt mergeability
 *   for up to 50 knowledge contribution inboxes (plus optional `includeOpen`).
 * Scope: Read-only batch preview; mutates no persistent state. Declares `bearerWrite` for KNOWLEDGE_READ_OPEN.
 * Invariants: VALIDATE_IO, AUTH_VIA_GETSESSIONUSER, BOUNDED_MCP_READS, NO_SECRETS_IN_LOGS.
 * Side-effects: IO (Doltgres read / sequential read-only previews via container service, processSingleton LRU cache)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-inbox-status
 * @public
 */

import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { handleBatchStatus } from "../_handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "knowledge.contributions.status",
		bearerWrite:
			"read-only batch status and Dolt mergeability preview over knowledge contributions (KNOWLEDGE_READ_OPEN; mutates no persistent state)",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) =>
		handleBatchStatus(request, sessionUser, ctx.log, ctx.reqId, ctx.routeId),
);
