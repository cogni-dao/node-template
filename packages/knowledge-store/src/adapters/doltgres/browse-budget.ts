// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Bounded read admission, following Work's native-settlement accounting.
 * Never reserve, cancel, close or replace a borrowed pool. postgres.js cancel()
 * opens an unbounded auxiliary connection; caller abort is not native settlement.
 * Retain permits after deadlines/aborts until a server result arrives. Definitive
 * closed-connection errors release at once; unknown transport outcomes retain
 * capacity for a bounded quarantine (4x deadline), so a blip cannot 503 forever.
 */
import type { Sql } from "postgres";
import { KnowledgeBusyError } from "../../port/knowledge-store.port.js";

type Rows = readonly Record<string, unknown>[];
type Waiter = {
  subLane?: string | undefined;
  subLimit?: number | undefined;
  start(): void;
  fail(): void;
};
type Lane = {
  active: number;
  width: number;
  subActive: Map<string, number>;
  waiting: Waiter[];
};

export interface ReadBudgetOptions {
  /** Optional named sub-lane capping concurrency on a shared pool so heavy reads cannot exhaust every slot. */
  subLane?: string;
  /** Max concurrent active calls for `subLane` (clamped to `1..lane.width`). */
  subLaneWidth?: number;
  /** Max queued waiters for `subLane` (clamped to `1..32`). Defaults to 8. */
  subLaneMaxWaiting?: number;
  /** Rethrow raw query errors instead of masking them as `KnowledgeBusyError` (for missing-commit probes). */
  rethrowQueryErrors?: boolean;
}

const lanes = new WeakMap<object, Lane>();
const MAX_TOTAL_WAITING = 32;
const DEFAULT_SUB_LANE_MAX_WAITING = 8;
const unavailable = () =>
  new KnowledgeBusyError(
    "Knowledge read deadline or capacity unavailable; retry shortly",
    "read_budget"
  );

/** Unknown transport outcomes retain their permit for this many deadlines, then release. */
const QUARANTINE_DEADLINES = 4;
const CLOSED_CODES = new Set([
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "ECONNRESET",
  "ECONNREFUSED",
]);
function isSettled(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "PostgresError") return true;
  const code = (error as { code?: unknown }).code;
  // postgres.js 3.4.9 tags its connection errors with `code` (Errors.connection:
  // CONNECTION_CLOSED/DESTROYED/ENDED) and passes socket errno codes through.
  return typeof code === "string" && CLOSED_CODES.has(code);
}
function canStart(
  lane: Lane,
  subLane: string | undefined,
  subLimit: number | undefined
): boolean {
  if (lane.active >= lane.width) return false;
  if (!subLane) return true;
  const cap = Math.max(1, Math.min(lane.width, subLimit ?? lane.width));
  return (lane.subActive.get(subLane) ?? 0) < cap;
}
function acquire(lane: Lane, subLane: string | undefined): void {
  lane.active++;
  if (subLane) {
    lane.subActive.set(subLane, (lane.subActive.get(subLane) ?? 0) + 1);
  }
}
function release(lane: Lane, subLane: string | undefined): void {
  lane.active--;
  if (subLane) {
    const next = (lane.subActive.get(subLane) ?? 1) - 1;
    if (next <= 0) lane.subActive.delete(subLane);
    else lane.subActive.set(subLane, next);
  }
  let i = 0;
  while (lane.active < lane.width && i < lane.waiting.length) {
    const candidate = lane.waiting[i];
    if (candidate && canStart(lane, candidate.subLane, candidate.subLimit)) {
      lane.waiting.splice(i, 1);
      candidate.start();
      continue;
    }
    i++;
  }
}

export async function readBrowseWithinBudget<T>(
  pool: Sql,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  run: (query: (text: string) => Promise<Rows>) => Promise<T>,
  options?: ReadBudgetOptions
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw unavailable();
  let lane = lanes.get(pool);
  if (!lane) {
    const max = pool.options?.max;
    // Leave one connection for unrelated readers on multi-connection pools.
    // This is shared across all adapter instances borrowing the same pool.
    lane = {
      active: 0,
      width: Number.isInteger(max) && max > 1 ? max - 1 : 1,
      subActive: new Map(),
      waiting: [],
    };
    lanes.set(pool, lane);
  }
  const state = lane;
  const subLane = options?.subLane;
  const subLimit = subLane
    ? Math.max(
        1,
        Math.min(
          state.width,
          options?.subLaneWidth ??
            (state.width > 1 ? Math.max(1, Math.min(2, state.width - 1)) : 1)
        )
      )
    : undefined;
  const subMaxWaiting = subLane
    ? Math.min(
        MAX_TOTAL_WAITING,
        Math.max(1, options?.subLaneMaxWaiting ?? DEFAULT_SUB_LANE_MAX_WAITING)
      )
    : undefined;
  if (signal?.aborted || state.waiting.length >= MAX_TOTAL_WAITING)
    throw unavailable();
  if (subLane && subMaxWaiting !== undefined) {
    let subWaiting = 0;
    for (const entry of state.waiting) {
      if (entry.subLane === subLane) subWaiting++;
    }
    if (subWaiting >= subMaxWaiting) throw unavailable();
  }
  const deadline = Date.now() + timeoutMs;
  let expired = false;
  let uncertain = false;
  let acquired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting: Waiter | undefined;
  let rejectCaller: (error: Error) => void = () => undefined;
  const stop = () => {
    expired = true;
    if (waiting) {
      const index = state.waiting.indexOf(waiting);
      if (index >= 0) state.waiting.splice(index, 1);
      waiting.fail();
    }
    rejectCaller(unavailable());
  };
  const callerDeadline = new Promise<never>((_, reject) => {
    rejectCaller = reject;
    timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
  });
  const native = (async () => {
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        waiting = undefined;
        acquired = true;
        acquire(state, subLane);
        resolve();
      };
      if (canStart(state, subLane, subLimit)) start();
      else {
        waiting = {
          subLane,
          subLimit,
          start,
          fail: () => reject(unavailable()),
        };
        state.waiting.push(waiting);
      }
    });
    try {
      return await run(async (text) => {
        if (expired || signal?.aborted || Date.now() >= deadline)
          throw unavailable();
        try {
          return await pool.unsafe(text);
        } catch (error) {
          // PostgresError acknowledges a server error; a definitive closed-connection
          // error proves this client connection is gone. Anything else leaves the backend
          // outcome unknown: quarantine the permit, but only for a bounded time.
          if (!isSettled(error)) uncertain = true;
          if (options?.rethrowQueryErrors) throw error;
          throw unavailable();
        }
      });
    } finally {
      if (acquired) {
        if (!uncertain) release(state, subLane);
        else {
          const quarantine = setTimeout(
            () => release(state, subLane),
            timeoutMs * QUARANTINE_DEADLINES
          );
          quarantine.unref?.();
        }
      }
    }
  })();
  // Avoid unhandled rejections if `native` rejects after `callerDeadline` already settled the race.
  native.catch(() => undefined);
  try {
    return await Promise.race([native, callerDeadline]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}
