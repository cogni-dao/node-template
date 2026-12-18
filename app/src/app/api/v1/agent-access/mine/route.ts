// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/agent-access/mine`
 * Purpose: The account owner's own AI access table. The owner lists the AIs that may act on THEIR OWN account (GET), turns one On (POST: an outside AI's ask
 *   by its one-time link token, or this node's own AI directly) and turns one Off or dismisses an ask (DELETE). A person clicks on `/profile` with a session;
 *   an agent that registered owns its account and calls the same routes with its own key (SAME_DOOR, bug.0112).
 * Scope: HTTP wiring. Every decision is the package's one gate (`canApprove`), which asks the database whether the caller owns the account. The approver and
 *   the account are never in the body: the approver is the caller, the account is the one the caller owns.
 * Invariants:
 *   - SAME_DOOR: a session and a bearer reach the same core and the same gate. A session keeps the resolver's same-origin check. No caller is 401.
 *   - ONE_GATE / APPROVER_FOLLOWS_RESOURCE: the account owner alone decides an account row; a node-admin adds nothing and takes nothing away.
 *   - NO_SELF_APPROVAL: the caller's own ask is never turned On by the caller (`turnMineOn`).
 *   - PROFILE_NEVER_SHOWS_NODE_ROWS: GET returns this caller's account rows only.
 *   - SCOPE_KIND_PICKS_THE_PLANE: a direct On names a scope this node declares with kind `account`; any other scope is 400 `invalid_scope` before anything is read or written.
 *   - NON_DISCLOSING: a token that is wrong-kind, used, expired or unknown, and a row on someone else's account, answer `changed: false`, never a reason.
 *   - HUMAN_SURFACE_TOKENLESS: the token travels in the body only (the page read it from the link fragment); the response never carries one.
 * Side-effects: IO (service-role database read and write), logs `agent_role.*`
 * Links: packages/agent-grants (canApprove, approveAccountAsk), https://node-template.cognidao.org/knowledge/ai-access-surface-design
 * @public
 */

import { mineHandler } from "@/app/_lib/agent-access/routes";
import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging({ routeId: "agent.mine.list", auth: { mode: "required", getSessionUser } }, mineHandler("list", false));
export const POST = wrapRouteHandlerWithLogging(
  {
    routeId: "agent.mine.on",
    bearerWrite: "the owner turns a row On for its own account only; canApprove checks the caller owns that account and refuses the caller's own ask",
    auth: { mode: "required", getSessionUser },
  },
  mineHandler("on", true)
);
export const DELETE = wrapRouteHandlerWithLogging(
  {
    routeId: "agent.mine.off",
    bearerWrite: "the owner turns a row on its own account Off or dismisses an ask; canApprove checks the caller owns that account, a foreign row is changed: false",
    auth: { mode: "required", getSessionUser },
  },
  mineHandler("off", true)
);
