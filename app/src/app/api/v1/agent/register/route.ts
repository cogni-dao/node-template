// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/agent/register`
 * Purpose: Machine-actor registration endpoint — mints a user row with its
 *   external agent_principals row (one transaction), a billing
 *   account, and an immediately active revocable `cogni_ag_sk_v2_` API key
 *   (`created_from = 'register'`, task.0283) — never a new stateless v1 HMAC key.
 * Scope: Instrumented via wrapRouteHandlerWithLogging so every attempt hits
 *   the structured log envelope and metrics. auth.mode=none because callers can't
 *   present credentials they haven't been issued yet (bug.0297).
 * Invariants:
 *   - FAIL_CLOSED_ON_OUTAGE: `registerAgentKey` is wrapped in `answerStoreOutage`
 *     (503 `authz_unavailable`); never falls back to a stateless v1 key. If the
 *     credential store fails after `registerAgent`, the name remains reserved (409
 *     `name_taken` on retry) until recovered via admin reset or a fresh name.
 *   - NEVER_CACHED / NO_SECRET_IN_LOGS: returns `cache-control: no-store` and logs
 *     `agent.credential.registered` with `userId` and `credentialId` only.
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/security-auth.md, bug.0297, task.0283
 * @public
 */

import { randomUUID } from "node:crypto";
import { hasHiddenCharacters } from "@cogni/agent-grants";
import { registerAgentKey } from "@cogni/agent-grants/credentials";
import { registerAgentOperation } from "@cogni/node-contracts";
import { NextResponse } from "next/server";
import { answerStoreOutage } from "@/app/_lib/auth/agent-credential-route";
import { getAgentCredentialStore } from "@/bootstrap/agent-credentials";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES } from "@/shared/observability";

export const runtime = "nodejs";

export const POST = wrapRouteHandlerWithLogging(
  { routeId: "agent.register", auth: { mode: "none" } },
  async (ctx, request) => {
    const parsed = registerAgentOperation.input.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }
    if (hasHiddenCharacters(parsed.data.name)) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }
    const input = { ...parsed.data, name: parsed.data.name.trim().replace(/\s+/g, " ") };
    const container = getContainer();
    if (await container.agentAuthority.nameTaken(input.name)) {
      return NextResponse.json({ error: "name_taken" }, { status: 409 });
    }

    // REGISTRATION_WRITES_THE_PRINCIPAL: the user and its external agent_principals row are one transaction, so an AI is never
    // a user with no kind. Fail closed (503) if the credential store is unavailable — never mint a stateless v1 key.
    const id = randomUUID();
    await container.agentAuthority.registerAgent({ userId: id, name: input.name });

    const billingAccount =
      await container.serviceAccountService.getOrCreateBillingAccountForUser({
        userId: id,
        displayName: input.name,
      });

    return answerStoreOutage(ctx, "agent.register", async () => {
      const minted = await registerAgentKey(getAgentCredentialStore(), { userId: id });
      if (!minted.ok) {
        return NextResponse.json(
          { error: minted.reason },
          { status: 403, headers: { "cache-control": "no-store" } },
        );
      }
      ctx.log.info(
        {
          event: EVENT_NAMES.AGENT_CREDENTIAL_REGISTERED,
          userId: minted.userId,
          credentialId: minted.credentialId,
        },
        EVENT_NAMES.AGENT_CREDENTIAL_REGISTERED,
      );
      return NextResponse.json(
        registerAgentOperation.output.parse({
          userId: id,
          apiKey: minted.apiKey,
          billingAccountId: billingAccount.id,
        }),
        { status: 201, headers: { "cache-control": "no-store" } },
      );
    });
  },
);
