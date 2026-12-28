// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/agent/credentials`
 * Purpose: List the authenticated agent's own credential metadata (up to 50 most recent, never token hashes or secrets) plus active stop status (task.0283).
 * Scope: Auth shell and delegation only.
 * Invariants:
 *   - OWN_KEYS_ONLY: returns metadata only for `caller.userId`.
 *   - NEVER_CACHED: `cache-control: no-store`.
 * Side-effects: IO (service-role DB read)
 * @public
 */

import { credentialHttp, listCredentials } from "@cogni/agent-grants/credentials";

import { credentialBearerRoute, credentialResponse } from "@/app/_lib/auth/agent-credential-route";
import { getAgentCredentialStore } from "@/bootstrap/agent-credentials";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = credentialBearerRoute({
  routeId: "agent.credentials.list",
  allow: ["active", "renew_only"],
  async handle({ caller }) {
    const result = await listCredentials(getAgentCredentialStore(), { userId: caller.userId });
    return credentialResponse(credentialHttp({ op: "list", result }));
  },
});
