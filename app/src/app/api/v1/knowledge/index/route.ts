// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/knowledge/index/route`
 * Purpose: GET /api/v1/knowledge/index — the routing projection. Returns id + entryType + retrieval trigger per entry WITHOUT content, so an agent can choose a shelf entry without downloading bodies, optionally filtered to the triggers matching `?q=`.
 * Scope: Signed-in human, or any registered bearer agent (no role row; KNOWLEDGE_READ_OPEN), mirroring the list route. Reads via container.knowledgeStorePort. Does not search titles or bodies — `q` matches the retrieval trigger only.
 * Invariants: VALIDATE_IO, AUTH_VIA_GETSESSIONUSER, KNOWLEDGE_READ_OPEN, INDEX_CARRIES_NO_CONTENT, Q_MATCHES_USEWHEN_ONLY.
 * Side-effects: IO (HTTP response, Doltgres reads via container port)
 * Links: packages/node-contracts/src/knowledge.index.v1.contract.ts
 * @public
 */

import { KnowledgeBusyError } from "@cogni/knowledge-store";
import {
  KnowledgeIndexQuerySchema,
  KnowledgeIndexResponseSchema,
  type KnowledgeIndexRow,
} from "@cogni/node-contracts";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging(
  {
    routeId: "knowledge.index",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser) => {
    const startedAt = performance.now();
    if (!sessionUser) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }

    const port = getContainer().knowledgeStorePort;
    if (!port) {
      return NextResponse.json(
        { error: "knowledge store not configured" },
        { status: 503 }
      );
    }

    const url = new URL(request.url);
    const parsed = KnowledgeIndexQuerySchema.safeParse({
      domain: url.searchParams.get("domain") ?? undefined,
      limit: url.searchParams.get("limit")
        ? Number(url.searchParams.get("limit"))
        : undefined,
      q: url.searchParams.get("q") ?? undefined,
    });
    if (!parsed.success) {
      return NextResponse.json(
        { error: "invalid query", issues: parsed.error.issues },
        { status: 400 }
      );
    }
    const { domain, limit, q } = parsed.data;

    let allDomains: string[];
    let source: "index" | "fallback" | "unknown_domain" = "index";
    let all: Array<{
      id: string;
      domain: string;
      entryType?: string | null | undefined;
      useWhen?: string | null | undefined;
    }>;
    try {
      // Note: `listDomains()` still runs `SELECT DISTINCT domain FROM knowledge ORDER BY domain`
      // and stays inside this KnowledgeBusyError -> 503 Retry-After: 2 guard.
      allDomains = await port.listDomains();
      if (domain && !allDomains.includes(domain)) {
        source = "unknown_domain";
        all = [];
      } else if (typeof port.listKnowledgeIndex === "function") {
        // INDEX_BUILT_BY_OWN_QUERY + Q_MATCHES_USEWHEN_ONLY: pass MAX_SAFE_INTEGER
        // because `filterKnowledgeIndexRows` defaults to 500 (< route max 1000) and
        // rejects `Infinity` via `Number.isFinite`; gives exact `total` before slicing.
        source = "index";
        all = await port.listKnowledgeIndex({
          ...(domain ? { domain } : {}),
          ...(q ? { q } : {}),
          limit: Number.MAX_SAFE_INTEGER,
          useWhenOnly: true,
        });
      } else {
        source = "fallback";
        const targets = domain
          ? allDomains.filter((d) => d === domain)
          : allDomains;
        const perDomain = await Promise.all(
          targets.map((d) =>
            port.listKnowledge(d, { limit, ...(q ? { q } : {}) })
          )
        );
        all = perDomain.flat();
      }
    } catch (e) {
      if (e instanceof KnowledgeBusyError) {
        return NextResponse.json(
          { error: e.message, retryable: true },
          { status: 503, headers: { "Retry-After": "2" } }
        );
      }
      throw e;
    }

    // Project explicitly. INDEX_CARRIES_NO_CONTENT: content and title are
    // dropped here on purpose — `id` names the subject and `useWhen` names the
    // reader's situation, which is what routing needs. Anything more makes this
    // a second browse endpoint.
    const items: KnowledgeIndexRow[] = all.slice(0, limit).map((r) => ({
      id: r.id,
      domain: r.domain,
      entryType: r.entryType ?? "finding",
      useWhen: r.useWhen ?? null,
    }));

    const body = KnowledgeIndexResponseSchema.parse({
      items,
      domains: allDomains,
      total: all.length,
    });

    logEvent(ctx.log, EVENT_NAMES.KNOWLEDGE_INDEX_SUCCESS, {
      reqId: ctx.reqId,
      routeId: ctx.routeId,
      domainScoped: Boolean(domain),
      qPresent: Boolean(q),
      source,
      total: body.total,
      returned: body.items.length,
      durationMs: Math.round(performance.now() - startedAt),
    });

    return NextResponse.json(body);
  }
);
