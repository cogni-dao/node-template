// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/admin/_lib/agent-credentials-route`
 * Purpose: Route builder for admin emergency stop, lift stop, and one-time recovery reset on external agent principals (task.0283).
 * Scope: Next-side wiring only inside the Admin route area (`ADMIN_ACTS_IN_ADMIN`). Authenticates via `requireAdminSession()` (browser session or admin bearer), delegates to `NodeAdminPort`, and maps responses through `@cogni/agent-grants/credentials`.
 * Invariants:
 *   - ONE_ADMIN_CHECK: every call passes `requireAdminSession()`.
 *   - NO_SECRET_IN_LOGS: never logs `apiKey`, token hashes, or bearer tokens.
 *   - STORE_OUTAGE_IS_NOT_401: store failures return 503 `authz_unavailable` via `answerStoreOutage`.
 * Side-effects: IO (service-role DB via `NodeAdminPort`), structured events
 * @internal
 */

import { adminStopAgentOperation, credentialHttp } from "@cogni/agent-grants/credentials";

import { requireAdminSession } from "@/app/(admin)/_lib/admin-session";
import { answerStoreOutage, credentialResponse } from "@/app/_lib/auth/agent-credential-route";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES } from "@/shared/observability";

export function adminCredentialRoute(
  routeId: string,
  action: string,
  call: "stop" | "lift-stop" | "reset",
) {
  return wrapRouteHandlerWithLogging<{ params: Promise<{ userId: string }> }>(
    { routeId, auth: { mode: "none" } },
    async (ctx, request, _user, context) => {
      const admin = await requireAdminSession(request, action);
      if (!admin.ok) return admin.response;
      const rawUserId = context ? (await context.params).userId : "";
      const userId = rawUserId.trim();
      if (!userId) return credentialResponse(credentialHttp({ op: "invalid_input" }));

      const port = getContainer().nodeAdminPort;
      return answerStoreOutage(ctx, routeId, async () => {
        if (call === "stop") {
          const body = await request.json().catch(() => null);
          const parsed = adminStopAgentOperation.input.safeParse(body);
          if (!parsed.success) return credentialResponse(credentialHttp({ op: "invalid_input" }));
          const result = await port.stopAgentPrincipal(admin.session, { userId, reason: parsed.data.reason });
          if (result.ok) {
            ctx.log.info(
              {
                event: EVENT_NAMES.AGENT_CREDENTIAL_STOPPED,
                userId: result.userId,
                revokedCount: result.revokedCount,
                adminUserId: admin.session.userId,
              },
              EVENT_NAMES.AGENT_CREDENTIAL_STOPPED,
            );
          }
          return credentialResponse(credentialHttp({ op: "admin_stop", result }));
        }
        if (call === "lift-stop") {
          const result = await port.liftAgentStop(admin.session, userId);
          if (result.ok) {
            ctx.log.info(
              {
                event: EVENT_NAMES.AGENT_CREDENTIAL_STOP_LIFTED,
                userId: result.userId,
                lifted: result.lifted,
                adminUserId: admin.session.userId,
              },
              EVENT_NAMES.AGENT_CREDENTIAL_STOP_LIFTED,
            );
          }
          return credentialResponse(credentialHttp({ op: "admin_lift_stop", result }));
        }
        const result = await port.resetAgentCredential(admin.session, userId);
        if (result.ok) {
          ctx.log.info(
            {
              event: EVENT_NAMES.AGENT_CREDENTIAL_RESET,
              userId: result.userId,
              credentialId: result.credentialId,
              adminUserId: admin.session.userId,
            },
            EVENT_NAMES.AGENT_CREDENTIAL_RESET,
          );
        }
        return credentialResponse(credentialHttp({ op: "admin_reset", result }));
      });
    },
  );
}
