import { KpiBindingsSchema } from "@cogni-dao/metrics/contracts";
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/knowledge/[id]/route`
 * Purpose: GET /api/v1/knowledge/[id] — fetch a single knowledge entry (with optional `?include=links`)
 *   for the routable full-page view and AI agents.
 * Scope: Signed-in human, or any registered bearer agent (no role row; KNOWLEDGE_READ_OPEN), mirroring the list route.
 *   Delegates query validation, bounded depth-1 link reads, and terminal events to `handleKnowledgeGet`.
 * Invariants: VALIDATE_IO, AUTH_VIA_GETSESSIONUSER, KNOWLEDGE_READ_OPEN, LINKS_BOUNDED.
 * Side-effects: IO (HTTP response, Doltgres read via container port)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-write-contract, https://node-template.cognidao.org/knowledge/knowledge-recall-path
 * @public
 */

import { handleKnowledgeGet, KnowledgeBusyError } from "@cogni/knowledge-store";
import { NextResponse } from "next/server";
import { toHttpKnowledgeRow } from "@/app/_facades/read-envelopes.server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES } from "@/shared/observability";
import { countAgentRead } from "../_usage";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging<{
  params: Promise<{ id: string }>;
}>(
  {
    routeId: "knowledge.get",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser, context) => {
    if (!sessionUser) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    // A signed-in human or any registered bearer agent reads; no role row (KNOWLEDGE_READ_OPEN, bug.0101).
    // per-principal x402 metering for external readers remains future work.

    const container = getContainer();
    const port = container.knowledgeStorePort;
    if (!port) {
      return NextResponse.json(
        { error: "knowledge store not configured" },
        { status: 503 }
      );
    }

    if (!context) throw new Error("context required for dynamic routes");
    const { id } = await context.params;

    let result: Awaited<ReturnType<typeof handleKnowledgeGet>>;
    try {
      result = await handleKnowledgeGet(id, {
        searchParams: new URL(request.url).searchParams,
        signal: request.signal,
        readEntry: (entryId) => port.getKnowledge(entryId),
        ...(typeof port.listCitationLinks === "function"
          ? { readLinksPage: (entryId) => port.listCitationLinks(entryId) }
          : {}),
        onLinksDegraded: (degraded) =>
          ctx.log.warn(
            { event: EVENT_NAMES.KNOWLEDGE_GET_LINKS_DEGRADED, ...degraded },
            EVENT_NAMES.KNOWLEDGE_GET_LINKS_DEGRADED
          ),
        formatEntry: async (entry, links) => ({
          ...toHttpKnowledgeRow(entry),
          ...(links !== undefined ? { links } : {}),
          ...(["goal", "hypothesis"].includes(entry.entryType ?? "") &&
          entry.kpiBindings?.length &&
          container.goalMetrics
            ? {
                kpis: await container.goalMetrics.bindings(
                  KpiBindingsSchema.parse(entry.kpiBindings),
                  { hypothesis: entry.entryType === "hypothesis" }
                ),
              }
            : {}),
        }),
      });
    } catch (e) {
      if (e instanceof KnowledgeBusyError) {
        return NextResponse.json(
          { error: e.message, retryable: true },
          { status: 503, headers: { "Retry-After": "2" } }
        );
      }
      throw e;
    }

    // Only 200 and 404 reflect atom read outcomes; 400 invalid ?include= must not skew read-miss KPI.
    if (result.status === 200 || result.status === 404) {
      countAgentRead(sessionUser, id, result.found ? "ok" : "fail");
    }
    ctx.log.info(result.event, result.event.event);

    return NextResponse.json(result.body, { status: result.status });
  }
);
