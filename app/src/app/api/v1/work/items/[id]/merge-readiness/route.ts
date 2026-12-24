// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/work/items/[id]/merge-readiness/route`
 * Purpose: GET work-item and artifact merge-readiness receipt for operator merge gating (`work.merge-readiness.v1`).
 * Scope: Thin route wrapper enforcing session auth + sameDoor (`work.merge_readiness` / `work_item:read`),
 *   delegating evaluation through `_pre-train-seam.ts` until `work-items-v0.36.0` is adopted.
 * Invariants:
 *   - SAME_DOOR: bearer callers require a live `work_item:read` role row; signed-in humans pass.
 *   - ONE_TERMINAL_LOG: emits `EVENT_NAMES.WORK_ITEMS_MERGE_READINESS_READ` once per call (codes/counts only).
 *   - FAIL_CLOSED: missing artifact store returns 503; `resolveWorkAuthor` failures degrade gracefully to `null`.
 * Side-effects: IO (HTTP response, Doltgres reads via container ports)
 * Links: packages/work-items/src/merge-readiness.ts, packages/agent-grants/src/same-door.ts
 * @public
 */

import { toWorkItemId } from "@cogni/work-items";
import { NextResponse } from "next/server";

import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

import {
  type MergeReadinessWorkAuthor,
  resolveWorkItemMergeReadiness,
} from "./_pre-train-seam";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function resolveWorkAuthor(
  store: {
    history?: (
      id: ReturnType<typeof toWorkItemId>
    ) => Promise<
      readonly {
        readonly actor: string | null;
        readonly actorKind?: string | undefined;
        readonly run?: { readonly id: string; readonly kind: string } | undefined;
      }[]
    >;
  },
  id: string
): Promise<MergeReadinessWorkAuthor | null> {
  if (typeof store.history !== "function") return null;
  const entries = await store.history(toWorkItemId(id));
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.actor) {
      return {
        actor: entry.actor,
        ...(entry.actorKind !== undefined ? { actorKind: entry.actorKind } : {}),
        ...(entry.run?.id !== undefined ? { runId: entry.run.id } : {}),
        ...(entry.run?.kind !== undefined ? { runKind: entry.run.kind } : {}),
      };
    }
  }
  return null;
}

export const GET = wrapRouteHandlerWithLogging<{
  params: Promise<{ id: string }>;
}>(
  {
    routeId: "work.items.merge_readiness",
    sameDoor: "work.merge_readiness",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser, context) => {
    if (!sessionUser) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    if (!context) throw new Error("context required for dynamic routes");
    const { id } = await context.params;
    const startedAt = Date.now();
    const container = getContainer();

    if (!container.workItemArtifacts) {
      logEvent(ctx.log, EVENT_NAMES.WORK_ITEMS_MERGE_READINESS_READ, {
        reqId: ctx.reqId,
        routeId: ctx.routeId,
        status: 503,
        outcome: "error",
        workItemId: id,
        errorCode: "merge_readiness_unavailable",
        durationMs: Date.now() - startedAt,
      });
      return NextResponse.json(
        {
          error: "merge_readiness_unavailable",
          errorCode: "merge_readiness_unavailable",
        },
        { status: 503 }
      );
    }

    const params = new URL(request.url).searchParams;
    const knowledgePort = container.knowledgeStorePort;
    const { status, body, log } = await resolveWorkItemMergeReadiness(
      {
        nodeId: container.nodeId,
        items: container.doltgresWorkItems,
        artifacts: container.workItemArtifacts.artifacts,
        ...(knowledgePort
          ? {
              knowledgeExists: async (atomId: string) =>
                (await knowledgePort.getKnowledge(atomId)) !== null,
            }
          : {}),
        resolveWorkAuthor: (itemId) => resolveWorkAuthor(container.doltgresWorkItems, itemId),
      },
      id,
      { prUrl: params.get("prUrl"), headSha: params.get("headSha") }
    );

    const { event: _event, errorName, ...fields } = log;
    logEvent(ctx.log, EVENT_NAMES.WORK_ITEMS_MERGE_READINESS_READ, {
      reqId: ctx.reqId,
      routeId: ctx.routeId,
      ...fields,
      ...(errorName !== undefined ? { errorName } : {}),
      durationMs: Date.now() - startedAt,
    });
    if (errorName !== undefined) {
      ctx.log.warn({ errorName }, "work.items.merge_readiness_unavailable");
    }
    return NextResponse.json(body, { status });
  }
);
