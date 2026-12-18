// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_lib/agent-access/routes`
 * Purpose: The handler the account owner's own agent access table shares (`/api/v1/agent-access/mine` and its preview). The route wrapper resolves the caller
 *   (a session or a bearer, SAME_DOOR); this hands the call to its `@cogni/agent-grants/http` core.
 * Scope: Next-side wiring only. The wrapper owns auth (401 when no caller) and DENY_BY_DEFAULT; every status and body comes from the core.
 * Invariants:
 *   - SAME_DOOR (bug.0112): a session and a bearer reach the same core and the same one gate (`canApprove`). An agent that registered owns its account and
 *     decides on it with its own key; a person decides with a session. A key reaches only rows on accounts its principal owns.
 *   - SESSION_POST_ORIGIN: a session write needs the canonical Origin (`sessionWriteOriginRefusal`), checked before the body is read.
 * Side-effects: none at import
 * @internal
 */

import type { AgentAccessAuthority, MineCall } from "@cogni/agent-grants/http";
import { mineHttp } from "@cogni/agent-grants/http";
import type { SessionUser } from "@cogni/node-shared";
import type { NextRequest, NextResponse } from "next/server";

import { httpDeps, readJsonBody, send } from "@/app/_lib/agent-access/respond";
import { sessionWriteOriginRefusal } from "@/app/_lib/auth/session-origin";
import { getContainer } from "@/bootstrap/container";
import type { RequestContext } from "@/shared/observability";

/** The owner's own table: the caller is the approver and its own account is the account. A body never names either. */
export function mineHandler(call: MineCall, withBody: boolean) {
  return async (ctx: RequestContext, request: NextRequest, caller: SessionUser): Promise<NextResponse> => {
    // SESSION_POST_ORIGIN: a session write must come from this node's own page; a bearer skips it.
    const refused = sessionWriteOriginRefusal(request, caller);
    if (refused) return refused;
    const authority: AgentAccessAuthority = getContainer().agentAuthority;
    return send(
      await mineHttp(httpDeps(ctx.log), call, {
        me: { userId: caller.id, admin: null },
        // FAIL_CLOSED: only a proven cookie session is "session"; anything else is a bearer (the route wrapper's rule).
        via: caller.via === "session" ? "session" : "bearer",
        ...(withBody ? { body: await readJsonBody(request) } : {}),
        authority,
      })
    );
  };
}
