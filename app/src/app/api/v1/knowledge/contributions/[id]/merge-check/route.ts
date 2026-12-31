// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/knowledge/contributions/[id]/merge-check/route`
 * Purpose: POST to preview Dolt mergeability of one open knowledge contribution branch.
 * Scope: Read-only preview; mutates no persistent state. Declares `bearerWrite` for KNOWLEDGE_READ_OPEN.
 * Invariants: VALIDATE_IO, AUTH_VIA_GETSESSIONUSER, NO_SECRETS_IN_LOGS.
 * Side-effects: IO (Doltgres read / read-only preview via container service, processSingleton LRU cache)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-inbox-status
 * @public
 */

import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { handleMergeCheck } from "../../_handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = wrapRouteHandlerWithLogging<{
	params: Promise<{ id: string }>;
}>(
	{
		routeId: "knowledge.contributions.merge_check",
		bearerWrite:
			"read-only Dolt mergeability preview over a knowledge contribution branch (KNOWLEDGE_READ_OPEN; mutates no persistent state)",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, _request, sessionUser, context) => {
		if (!context) throw new Error("context required for dynamic routes");
		const { id } = await context.params;
		return handleMergeCheck(id, sessionUser, ctx.log, ctx.reqId, ctx.routeId);
	},
);
