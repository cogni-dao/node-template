// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/selection-probe`
 * Purpose: The node-template canary's declared `cogni.dev/version-path`: a /version-shaped answer that also reports
 *   the selection client's state, plus the break hook the rollback proof (task.5539 Done-when 3) needs.
 * Scope: GET only. Reads build info and the selection client. Never touches /version, /readyz or the qualification route.
 * Invariants:
 *   - DISABLED_BY_DEFAULT: unless SELECTION_PROBE_ENABLED is exactly "1" the route answers 404 before any client is created for it.
 *     Only .cogni/workloads/canary.yaml sets it; no other workload, fork or env may.
 *   - BREAK_NEEDS_FRESH_READ: with SELECTION_PROBE_BREAK_PUBLIC "1" the handler awaits client.refreshNow() and answers 503 while
 *     this allocation is selected, so the first public read after edge_moved already fails (a poll-only break races the 2-read streak).
 *   - NO_SECRETS: the body carries no token and no selection URL.
 * Side-effects: IO (may await one selection read when the break flag is on)
 * Notes: A consumer node must not copy this route or the break code. See packages/workload-selection/AGENTS.md.
 * Links: src/bootstrap/selection.ts, .cogni/workloads/canary.yaml, tests/unit/deploy/workload-isolation.test.ts
 * @public
 */

import { NextResponse } from "next/server";
import { getSelectionClient } from "@/bootstrap/selection";
import { serverEnv } from "@/shared/env";
import { buildVersionPayload } from "../version/build-info";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" } as const;

export async function GET(): Promise<NextResponse> {
  const env = serverEnv();
  if (env.SELECTION_PROBE_ENABLED !== "1") {
    return NextResponse.json(
      { error: "selection_disabled" },
      { status: 404, headers: NO_STORE },
    );
  }
  const client = getSelectionClient();
  if (!client) {
    return NextResponse.json(
      { error: "selection_disabled" },
      { status: 404, headers: NO_STORE },
    );
  }

  if (env.SELECTION_PROBE_BREAK_PUBLIC === "1") {
    await client.refreshNow();
    if (client.selected()) {
      return NextResponse.json(
        { error: "selection_probe_break" },
        { status: 503, headers: NO_STORE },
      );
    }
  }

  const state = client.state();
  return NextResponse.json(
    {
      ...buildVersionPayload(),
      attemptId: env.COGNI_ATTEMPT_ID,
      selection: {
        seq: state.seq,
        selectedAttemptId: state.selectedAttemptId,
        selected: client.selected(),
        known: state.known,
      },
    },
    { headers: NO_STORE },
  );
}
