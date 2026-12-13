// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/observability`
 * Purpose: Cross-cutting observability — combines app-local (pino/prom-client) + extracted (@cogni/node-shared) utilities.
 * Scope: Unified entry point for all observability utilities.
 * Invariants: No imports from bootstrap or ports.
 * Side-effects: none
 * @public
 */

import { EVENT_NAMES as NODE_SHARED_EVENT_NAMES } from "@cogni/node-shared/browser";
import { logEvent as logSharedEvent } from "./server";

// App-local event registry: the shared registry plus node-local events.
export const EVENT_NAMES = {
  ...NODE_SHARED_EVENT_NAMES,
  ATTRIBUTION_SETTLEMENT_LIFECYCLE_READ: "attribution.settlement_lifecycle.read",
  WORK_EXPECTATIONS_READ: "work.expectations.read",
  KNOWLEDGE_BROWSE_COMPLETE: "knowledge.browse.complete",
  KNOWLEDGE_OVERVIEW_COMPLETE: "knowledge.overview.complete",
  DB_POOL_CONFIGURED: "adapter.db_pool.configured",
  // Sandbox cleanup tick (story.0064): one per tick, at most every 5 minutes while the tool is used.
  // Fields: reaped, workspaces, diskUsedPct, memCurrent, memMax; or error_code on failure.
  ADAPTER_SANDBOX_TICK: "adapter.sandbox.tick",
  ADAPTER_SANDBOX_PUSH_TOKEN: "adapter.sandbox.push_token",
  // Auth perimeter (proxy): request rejected before reaching any route handler,
  // so the request-scoped logger never sees it — emitted directly from the proxy.
  AUTH_PERIMETER_DENIED: "auth.perimeter.denied",
  // /admin/payments money-plane snapshot: one terminal event per page read
  // (outcome success|error, durationMs, worst grade, per-plane grade enums).
  MONEY_PLANE_SNAPSHOT: "money_plane.snapshot",
  // Node AI wallet (task.0142): one per bind attempt at boot. Fields: outcome (created|already_bound|conflict|invalid_signature|
  // invalid_nonce|error), address (public).
  NODE_AI_WALLET_BIND: "node_ai_wallet.bind",
  // Node AI steward tools (task.0142): one terminal event per merge or sign. Fields: outcome, contributionId|epochId, actor (node-ai
  // user id), runId; signerAddress on a finalize; reason on a refusal.
  NODE_AI_KNOWLEDGE_MERGE: "node_ai.knowledge_merge",
  NODE_AI_EPOCH_SIGN: "node_ai.epoch_sign"
} as const;

export { type FailureFields, failureFields } from "./db-error-fields";

export type EventName = (typeof EVENT_NAMES)[keyof typeof EVENT_NAMES];

export const KNOWLEDGE_READ_ERROR_CODES = {
  UNAUTHORIZED: "unauthorized",
  INVALID_QUERY: "invalid_query",
  INVALID_CURSOR: "invalid_cursor",
  STORE_UNCONFIGURED: "store_unconfigured",
  UNAVAILABLE: "unavailable",
  INTERNAL_ERROR: "internal_error"
} as const;

// Extend the shared helper's registry boundary for app-local events.
export function logEvent(
  logger: Parameters<typeof logSharedEvent>[0],
  eventName: EventName,
  fields: Parameters<typeof logSharedEvent>[2],
  message?: string
): void {
  logSharedEvent(
    logger,
    eventName as Parameters<typeof logSharedEvent>[1],
    fields,
    message
  );
}

// --- Extracted: events, context, client (from @cogni/node-shared) ---
// NOTE: logEvent/logRequestWarn/etc. come through ./server (which re-exports from @cogni/node-shared)
export {
  // Event payload types
  type AiActivityQueryCompletedEvent,
  type AiLlmCallEvent,
  type Clock,
  // Client-side logging
  clientLogger,
  // Context
  createRequestContext,
  type EventBase,
  type PaymentsConfirmedEvent,
  type PaymentsIntentCreatedEvent,
  type PaymentsStateTransitionEvent,
  type PaymentsStatusReadEvent,
  type PaymentsVerifiedEvent,
  type RequestContext,
  WORK_ITEMS_LIST_ERROR_CODES
} from "@cogni/node-shared/browser";
// --- App-local: server logger/metrics/redact (pino + prom-client runtime deps) ---
export * from "./server";
