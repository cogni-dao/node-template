// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Module: `@app/api/v1/deploy/qualification`
 * Purpose: One bounded service-authenticated proof capability the operator calls to qualify a canary release (qualify, then readback).
 * Scope: POST only. The operator's JWT (HKDF of this node's AUTH_SECRET) is the credential; no human session, no account input.
 * Invariants:
 *   - AUTH_BEFORE_BODY: the JWT is verified before the body is read.
 *   - BOUNDED_ERROR_CODE: every failure is `{"error":"<snake_case>"}` of at most 64 characters, so the operator can show this node's own code.
 *   - NO_COMPANIONS: this node declares none; the answer is always status not_declared.
 * Side-effects: IO (HTTP response, logs, metrics)
 * Notes: CD9 YELLOW hand copy of the Poly route, trimmed (owner flock-leader, expiry 2027-02-28T00:00:00Z). Proxy allows this exact path.
 * Links: src/features/deploy-qualification/challenge.ts, src/proxy.ts
 * @public
 */
import { type NextRequest, NextResponse } from "next/server";
import {
  authenticateQualification,
  qualifyDeployment,
} from "@/app/_facades/deploy-qualification.server";
import {
  assertQualificationLifetime,
  readQualificationBody,
  withinQualificationLifetime,
} from "@/app/_lib/qualification-body";
import { getCurrentTraceId, withRootSpan } from "@/bootstrap/otel";
import { QualificationError } from "@/features/deploy-qualification/challenge";
import {
  createRequestContext,
  EVENT_NAMES,
  httpRequestDurationMs,
  httpRequestsTotal,
  logRequestEnd,
  logRequestStart,
  makeLogger,
  statusBucket,
} from "@/shared/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const deadlineAt = Date.now() + 19000;
  const start = performance.now();
  const routeId = "deploy.qualification";
  const ctx = createRequestContext(
    {
      baseLog: makeLogger({ component: "deploy.qualification" }),
      clock: { now: () => new Date().toISOString() },
    },
    request,
    { routeId, traceId: getCurrentTraceId() },
  );
  logRequestStart(ctx.log);
  let responseStatus = 503;
  try {
    const result = await withinQualificationLifetime(
      request.signal,
      deadlineAt,
      (signal) =>
        withRootSpan(
          `${request.method} ${routeId}`,
          { route_id: routeId },
          async ({ traceId, span }) => {
            assertQualificationLifetime(signal, deadlineAt);
            ctx.traceId = traceId;
            ctx.log = ctx.log.child({ traceId });
            span.setAttribute("request_id", ctx.reqId);
            const challenge = await authenticateQualification(
              request.headers.get("authorization"),
            );
            assertQualificationLifetime(signal, deadlineAt);
            const body = await readQualificationBody(request, signal);
            if (body.mode !== challenge.mode)
              throw new QualificationError("qualification_auth_invalid", 401);
            assertQualificationLifetime(signal, deadlineAt);
            return qualifyDeployment(challenge);
          },
        ),
    );
    assertQualificationLifetime(request.signal, deadlineAt);
    const response = NextResponse.json(result, {
      headers: { "cache-control": "no-store" },
    });
    ctx.log.info(
      {
        event: EVENT_NAMES.DEPLOY_QUALIFICATION_OBSERVED,
        buildSha: result.sourceSha,
        env: result.env,
        releaseId: result.releaseId,
        attemptId: result.attemptId,
        allocation: result.allocation,
        status: result.status,
      },
      EVENT_NAMES.DEPLOY_QUALIFICATION_OBSERVED,
    );
    responseStatus = response.status;
    return response;
  } catch (error) {
    if (!request.body?.locked) void request.body?.cancel().catch(() => {});
    const known = error instanceof QualificationError;
    const code = known ? error.code : "qualification_failed";
    ctx.log.warn(
      { event: EVENT_NAMES.DEPLOY_QUALIFICATION_FAILED, error: code },
      EVENT_NAMES.DEPLOY_QUALIFICATION_FAILED,
    );
    responseStatus = known ? error.status : 503;
    return NextResponse.json({ error: code }, { status: responseStatus });
  } finally {
    const durationMs = performance.now() - start;
    logRequestEnd(ctx.log, { status: responseStatus, durationMs });
    httpRequestsTotal.inc({
      route: routeId,
      method: request.method,
      status: statusBucket(responseStatus),
    });
    httpRequestDurationMs.observe(
      { route: routeId, method: request.method },
      durationMs,
    );
  }
}
