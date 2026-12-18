// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/selection`
 * Purpose: Wire the published workload selection client (task.0278) to this node's logger and env.
 * Scope: One process-wide client, started once. The probe route and the boot hook both reach it here.
 * Invariants:
 *   - NO_KEYS_NO_CLIENT: the client exists only when the operator injected all three COGNI_* keys (an opted-in workload).
 *   - GLOBAL_SINGLETON: the client lives on globalThis (Symbol.for), because Next may bundle instrumentation and route handlers as separate module graphs.
 *   - INERT_IN_TESTS: `getSelectionClient` returns undefined under APP_ENV=test or VITEST.
 *   - FAULT_SEAM_FLAG_GATED: the read-blocking fetch wrapper is installed only when SELECTION_PROBE_ENABLED is exactly "1" and SELECTION_PROBE_BLOCK_READS is "1". Only the node-template canary declares them.
 *   - NO_TOKEN_OUT: events are mapped field by field; the token and URL never reach the logger.
 * Side-effects: IO (polling the operator), timers
 * Links: @cogni-dao/workload-selection, src/app/(infra)/selection-probe/route.ts
 * @public
 */

import {
  createSelectionClient,
  type SelectionClient,
  type SelectionEvent,
  selectionOptionsFromEnv,
} from "@cogni/workload-selection";
import { getNodeId } from "@/shared/config/repoSpec.server";
import { serverEnv } from "@/shared/env";
import { EVENT_NAMES, logEvent, makeLogger } from "@/shared/observability";

const SLOT = Symbol.for("cogni.selectionClient");

interface Slot {
  client: SelectionClient | undefined;
}

export interface SelectionWiringEnv {
  readonly COGNI_WORKLOAD_TOKEN?: string | undefined;
  readonly COGNI_ATTEMPT_ID?: string | undefined;
  readonly COGNI_SELECTION_URL?: string | undefined;
  readonly SELECTION_PROBE_ENABLED?: string | undefined;
  readonly SELECTION_PROBE_BLOCK_READS?: string | undefined;
}

function slot(): Slot {
  const g = globalThis as unknown as Record<symbol, Slot | undefined>;
  let s = g[SLOT];
  if (!s) {
    s = { client: undefined };
    g[SLOT] = s;
  }
  return s;
}

function nodeIdOrUndefined(): string | undefined {
  try {
    return getNodeId();
  } catch {
    return undefined;
  }
}

function logSelectionEvent(
  log: ReturnType<typeof makeLogger>,
  nodeId: string | undefined,
  event: SelectionEvent,
): void {
  const base = { reqId: `selection:${event.attemptId}`, nodeId };
  switch (event.type) {
    case "applied":
      logEvent(log, EVENT_NAMES.SELECTION_APPLIED, {
        ...base,
        attemptId: event.attemptId,
        seq: event.seq,
        previousSeq: event.previousSeq,
        selectedAttemptId: event.selectedAttemptId,
        selected: event.selected,
        cause: event.cause,
      });
      return;
    case "read_failed":
      log.warn(
        {
          event: EVENT_NAMES.SELECTION_READ_FAILED,
          ...base,
          attemptId: event.attemptId,
          reason: event.reason,
          status: event.status,
          consecutive: event.consecutive,
        },
        EVENT_NAMES.SELECTION_READ_FAILED,
      );
      return;
    case "read_recovered":
      logEvent(log, EVENT_NAMES.SELECTION_READ_RECOVERED, {
        ...base,
        attemptId: event.attemptId,
        afterFailures: event.afterFailures,
      });
      return;
    case "refused":
      log.debug(
        {
          event: EVENT_NAMES.SELECTION_REFUSED,
          ...base,
          seq: event.seq,
          heldSeq: event.heldSeq,
        },
        EVENT_NAMES.SELECTION_REFUSED,
      );
      return;
    case "flag_mismatch":
      log.warn(
        {
          event: EVENT_NAMES.SELECTION_FLAG_MISMATCH,
          ...base,
          seq: event.seq,
          operatorSelected: event.operatorSelected,
          derivedSelected: event.derivedSelected,
        },
        EVENT_NAMES.SELECTION_FLAG_MISMATCH,
      );
      return;
  }
}

/**
 * Create (once) and start the process-wide client from an env record. No test guard: callers that must be
 * inert under tests use `getSelectionClient`. `deps.fetch` is for tests.
 */
export function resolveSelectionClient(
  env: SelectionWiringEnv,
  deps: { readonly fetch?: typeof fetch } = {},
): SelectionClient | undefined {
  const s = slot();
  if (s.client) return s.client;
  const options = selectionOptionsFromEnv({
    COGNI_ATTEMPT_ID: env.COGNI_ATTEMPT_ID,
    COGNI_SELECTION_URL: env.COGNI_SELECTION_URL,
    COGNI_WORKLOAD_TOKEN: env.COGNI_WORKLOAD_TOKEN,
  });
  if (!options) return undefined;

  const log = makeLogger({ component: "selection" });
  const nodeId = nodeIdOrUndefined();
  const baseFetch = deps.fetch ?? globalThis.fetch;

  // Fault seam for the live outage proof (task.5539 Done-when 4): once this client has applied
  // selected:true, every further read fails with a transport error. Flag gated, canary only.
  const blockReads =
    env.SELECTION_PROBE_ENABLED === "1" &&
    env.SELECTION_PROBE_BLOCK_READS === "1";
  let blocked = false;
  const fetchImpl: typeof fetch = blockReads
    ? async (input, init) => {
        if (blocked) throw new TypeError("selection_probe_block_reads");
        return baseFetch(input, init);
      }
    : baseFetch;

  const client = createSelectionClient({
    ...options,
    fetch: fetchImpl,
    onEvent: (event) => logSelectionEvent(log, nodeId, event),
    onChange: (next) => {
      if (blockReads && next.selectedAttemptId === options.attemptId) {
        blocked = true;
      }
    },
  });
  s.client = client;
  client.start();
  return client;
}

/** The client of this process, or undefined when this workload has no selection keys (or under tests). */
export function getSelectionClient(): SelectionClient | undefined {
  // biome-ignore lint/style/noProcessEnv: startup gate before container config
  if (process.env.APP_ENV === "test" || process.env.VITEST === "true") {
    return undefined;
  }
  const existing = slot().client;
  if (existing) return existing;
  return resolveSelectionClient(serverEnv());
}

/** Boot hook: start polling before the first request. Never throws; the route starts it lazily otherwise. */
export function startSelectionOnBoot(): void {
  try {
    getSelectionClient();
  } catch {
    // Env invalid or repo-spec unreadable: readiness reports it; selection stays off.
  }
}
