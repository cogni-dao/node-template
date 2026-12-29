// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/knowledge/route`
 * Purpose: GET /api/v1/knowledge — list knowledge entries across all domains for the human browse UI and external agent recall.
 * Scope: Signed-in human, or any registered bearer agent (no role row; KNOWLEDGE_READ_OPEN). Reads via container.knowledgeStorePort: listDomains then per-domain listKnowledge.
 * Invariants: VALIDATE_IO, AUTH_VIA_GETSESSIONUSER, KNOWLEDGE_READ_OPEN.
 * Side-effects: IO (HTTP response, Doltgres reads via container port)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-write-contract
 * @public
 */

import { KnowledgeBusyError } from "@cogni/knowledge-store";
import { KnowledgeListQuerySchema } from "@cogni/node-contracts";
import { NextResponse } from "next/server";
import { loadKnowledgeList } from "@/app/(app)/knowledge/_server/loaders";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging(
  {
    routeId: "knowledge.list",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser) => {
    if (!sessionUser) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    // A signed-in human or any registered bearer agent reads; no role row (KNOWLEDGE_READ_OPEN, bug.0101).
    // per-principal x402 metering for external readers remains future work.

    const port = getContainer().knowledgeStorePort;
    if (!port) {
      return NextResponse.json(
        { error: "knowledge store not configured" },
        { status: 503 }
      );
    }

    const url = new URL(request.url);
    const parsed = KnowledgeListQuerySchema.safeParse({
      domain: url.searchParams.get("domain") ?? undefined,
      sourceType: url.searchParams.get("sourceType") ?? undefined,
      limit: url.searchParams.get("limit")
        ? Number(url.searchParams.get("limit"))
        : undefined,
    });
    if (!parsed.success) {
      return NextResponse.json(
        { error: "invalid query", issues: parsed.error.issues },
        { status: 400 }
      );
    }

    let body: Awaited<ReturnType<typeof loadKnowledgeList>>;
    try {
      body = await loadKnowledgeList(port, parsed.data);
    } catch (e) {
      if (e instanceof KnowledgeBusyError) {
        return NextResponse.json(
          { error: e.message, retryable: true },
          { status: 503, headers: { "Retry-After": "2" } }
        );
      }
      throw e;
    }

    ctx.log.info(
      { count: body.items.length, domains: body.domains.length },
      "knowledge.list_success"
    );

    return NextResponse.json(body);
  }
);
