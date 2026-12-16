// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/agent/me`
 * Purpose: The self-check. Any caller, session or bearer, reads who it is: its bound wallets, whether the node-admin
 *   check passes, and its live grants.
 * Scope: Read-only, own data. Delegates every decision to the agent authority; decides nothing itself.
 * Invariants:
 *   - ONE_ADMIN_CHECK: `isAdmin` is the same `adminCheck` the admin mint and the tool guard use, on the caller's bound wallets,
 *     so this probe and an admin route always agree for the same caller.
 *   - `via` is the credential; `kind` is `org` for an org principal, `agent` for any other `agent_principals` row (written at registration, backfilled for earlier agents), else `human`.
 *   - OWN_DATA_ONLY: the caller's own user id is the only input; the response names no other principal.
 *   - FAIL_CLOSED_NON_DISCLOSING: a store or admin outage is 503 `authz_unavailable`, never a partial answer.
 * Side-effects: IO (service-role database reads)
 * Links: https://node-template.cognidao.org/knowledge/identity-north-star-design, task.0141
 * @public
 */

import { agentMeHttp } from "@cogni/agent-grants/http";

import { httpDeps, send } from "@/app/_lib/agent-access/respond";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging(
  { routeId: "agent.me", auth: { mode: "required", getSessionUser } },
  async (ctx, _request, sessionUser) => {
    const via = sessionUser.via === "session" ? "session" : "bearer";
    const res = await agentMeHttp(httpDeps(ctx.log), {
      userId: sessionUser.id,
      via,
      authority: getContainer().agentAuthority,
    });
    if (res.status === 200) {
      const body = res.body as {
        kind: string;
        name: string | null;
        isAdmin: boolean;
        grants: unknown[];
        wallets: unknown[];
      };
      logEvent(ctx.log, EVENT_NAMES.AGENT_ME_COMPLETE, {
        reqId: ctx.reqId,
        routeId: "agent.me",
        status: 200,
        outcome: "success",
        via,
        kind: body.kind,
        hasName: body.name !== null,
        isAdmin: body.isAdmin,
        grantsCount: body.grants.length,
        walletsCount: body.wallets.length,
      });
    } else {
      const errBody = res.body as { error?: unknown } | null;
      logEvent(ctx.log, EVENT_NAMES.AGENT_ME_COMPLETE, {
        reqId: ctx.reqId,
        routeId: "agent.me",
        status: res.status,
        outcome: "error",
        errorCode: typeof errBody?.error === "string" ? errBody.error : "unknown",
        via,
      });
    }
    return send(res);
  }
);
