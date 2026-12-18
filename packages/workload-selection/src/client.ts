// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/workload-selection/client`
 * Purpose: Poll the operator's selection read and hold the fenced answer.
 * Scope: Timers and fetch only. No logger, no framework; events go out through `onEvent`.
 * Invariants:
 *   - KEEP_ON_ERROR: transport error, abort, any non-200, bad JSON or bad shape never changes state.
 *   - ONE_READ_IN_FLIGHT: the next poll is scheduled after the current read settles.
 *   - NO_STALE_REFRESH: refreshNow() never resolves from a read that started before the call; it waits for that read, then runs a fresh one.
 *   - NO_TOKEN_OUT: the token is sent only as the bearer header and is never in an event.
 *   - RESTART_UNSELECTED: a new client is unselected until one read succeeds.
 * Side-effects: IO (HTTP GET), timers (unref'd)
 * @public
 */

import {
  applyAnswer,
  INITIAL_SELECTION_STATE,
  isSelected,
  parseAnswer,
  type SelectionState,
} from "./state";

export type SelectionReadFailure =
  | "transport"
  | "http_401"
  | "http_503"
  | "http_other"
  | "shape";

export type SelectionEvent =
  | {
      readonly type: "applied";
      readonly attemptId: string;
      readonly seq: number;
      readonly previousSeq: number;
      readonly selectedAttemptId: string | null;
      readonly selected: boolean;
      readonly cause: "poll" | "refresh";
    }
  | {
      readonly type: "refused";
      readonly attemptId: string;
      readonly seq: number;
      readonly heldSeq: number;
    }
  | {
      readonly type: "read_failed";
      readonly attemptId: string;
      readonly reason: SelectionReadFailure;
      readonly status?: number;
      readonly consecutive: number;
    }
  | {
      readonly type: "read_recovered";
      readonly attemptId: string;
      readonly afterFailures: number;
    }
  | {
      readonly type: "flag_mismatch";
      readonly attemptId: string;
      readonly seq: number;
      readonly operatorSelected: boolean;
      readonly derivedSelected: boolean;
    };

export interface SelectionClientOptions {
  /** COGNI_ATTEMPT_ID */
  readonly attemptId: string;
  /** COGNI_SELECTION_URL, used verbatim. */
  readonly url: string;
  /** COGNI_WORKLOAD_TOKEN */
  readonly token: string;
  readonly fetch?: typeof fetch;
  /** Default 5000. */
  readonly pollMs?: number;
  /** Fraction of pollMs, default 0.2 (4000..6000 ms). */
  readonly jitter?: number;
  /** Per-read abort, default 3000 (the operator's own deadline is 8000). */
  readonly timeoutMs?: number;
  readonly random?: () => number;
  readonly onEvent?: (event: SelectionEvent) => void;
  readonly onChange?: (next: SelectionState, prev: SelectionState) => void;
}

export interface SelectionClient {
  start(): void;
  stop(): void;
  /** Resolves after a read that started after this call has settled. Never throws. */
  refreshNow(): Promise<void>;
  state(): SelectionState;
  selected(): boolean;
}

/** Log a failure on the first one of an episode, then every 12th (about once a minute at 5 s). */
const FAILURE_LOG_EVERY = 12;

type Cause = "poll" | "refresh";

export function createSelectionClient(
  options: SelectionClientOptions,
): SelectionClient {
  const { attemptId, url, token } = options;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const pollMs = options.pollMs ?? 5000;
  const jitter = options.jitter ?? 0.2;
  const timeoutMs = options.timeoutMs ?? 3000;
  const random = options.random ?? Math.random;

  let state: SelectionState = INITIAL_SELECTION_STATE;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  // Monotonic ids order read starts against refreshNow() calls without trusting the wall clock.
  let clock = 0;
  let inflight: { readonly id: number; readonly promise: Promise<void> } | null =
    null;

  const emit = (event: SelectionEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // A logger must never break the client.
    }
  };

  const fail = (reason: SelectionReadFailure, status?: number): void => {
    failures += 1;
    if (failures === 1 || failures % FAILURE_LOG_EVERY === 0) {
      emit({
        type: "read_failed",
        attemptId,
        reason,
        ...(status === undefined ? {} : { status }),
        consecutive: failures,
      });
    }
  };

  const succeed = (): void => {
    if (failures > 0) {
      emit({ type: "read_recovered", attemptId, afterFailures: failures });
      failures = 0;
    }
  };

  async function fetchBody(): Promise<
    { kind: "ok"; body: unknown } | { kind: "fail"; reason: SelectionReadFailure; status?: number }
  > {
    const controller = new AbortController();
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => {
        controller.abort();
        reject(new Error("timeout"));
      }, timeoutMs);
      (timeoutTimer as { unref?: () => void }).unref?.();
    });
    // The loser of the race must not surface as an unhandled rejection.
    timedOut.catch(() => {});
    try {
      const work = (async () => {
        const res = await fetchFn(url, {
          method: "GET",
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        });
        if (res.status !== 200) {
          void res.body?.cancel().catch(() => {});
          const reason: SelectionReadFailure =
            res.status === 401
              ? "http_401"
              : res.status === 503
                ? "http_503"
                : "http_other";
          return { kind: "fail" as const, reason, status: res.status };
        }
        try {
          return { kind: "ok" as const, body: (await res.json()) as unknown };
        } catch {
          return { kind: "fail" as const, reason: "shape" as const };
        }
      })();
      work.catch(() => {});
      return await Promise.race([work, timedOut]);
    } catch {
      return { kind: "fail", reason: "transport" };
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    }
  }

  async function doRead(cause: Cause): Promise<void> {
    try {
      const got = await fetchBody();
      if (got.kind === "fail") {
        fail(got.reason, got.status);
        return;
      }
      const parsed = parseAnswer(got.body, attemptId);
      if (!parsed.ok) {
        fail("shape");
        return;
      }
      succeed();
      const { answer } = parsed;
      const derived = answer.selectedAttemptId === attemptId;
      if (answer.operatorSelected !== undefined && answer.operatorSelected !== derived) {
        emit({
          type: "flag_mismatch",
          attemptId,
          seq: answer.seq,
          operatorSelected: answer.operatorSelected,
          derivedSelected: derived,
        });
      }
      const prev = state;
      const result = applyAnswer(prev, answer);
      if (!result.applied) {
        emit({ type: "refused", attemptId, seq: answer.seq, heldSeq: prev.seq });
        return;
      }
      state = result.next;
      emit({
        type: "applied",
        attemptId,
        seq: state.seq,
        previousSeq: prev.seq,
        selectedAttemptId: state.selectedAttemptId,
        selected: isSelected(state, attemptId),
        cause,
      });
      try {
        options.onChange?.(state, prev);
      } catch {
        // A listener must never break the client.
      }
    } catch {
      // doRead never rejects: state is kept on any error.
    }
  }

  function schedule(): void {
    if (!started) return;
    if (timer !== undefined) clearTimeout(timer);
    const delay = Math.max(0, pollMs * (1 + jitter * (2 * random() - 1)));
    timer = setTimeout(() => {
      timer = undefined;
      void runRead("poll");
    }, delay);
    (timer as { unref?: () => void }).unref?.();
  }

  function runRead(cause: Cause): Promise<void> {
    const id = ++clock;
    const promise = doRead(cause).finally(() => {
      if (inflight?.id === id) inflight = null;
      schedule();
    });
    inflight = { id, promise };
    return promise;
  }

  return {
    start(): void {
      if (started) return;
      started = true;
      if (!inflight) void runRead("poll");
    },
    stop(): void {
      started = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
    async refreshNow(): Promise<void> {
      const call = ++clock;
      for (;;) {
        const current = inflight;
        if (!current) {
          await runRead("refresh");
          return;
        }
        if (current.id > call) {
          await current.promise;
          return;
        }
        // Started before this call: it may carry a row older than the one the caller needs.
        await current.promise;
      }
    },
    state: () => state,
    selected: () => isSelected(state, attemptId),
  };
}
