// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/scheduler-core/services/schedule-health`
 * Purpose: Pause a user schedule by policy when it keeps failing or its grant is refused. Pure orchestration over ports.
 * Scope: Decides and pauses. Does not run graphs, create schedules or delete anything. System (governance) schedules are never touched.
 * Invariants:
 *   - SCHEDULE_PAUSES_ON_REPEATED_FAILURE: the last 5 finished runs all `error` pauses the schedule. A `timeout` never counts.
 *   - PAUSE_WRITES_ROW_FIRST: the row is written first, then Temporal is paused. A failed Temporal call is repeated by the next failed run of an already-paused row.
 *   - REFUSED_GRANT_PAUSES_SCHEDULE: an expired, revoked or missing grant pauses the schedule that holds it.
 * Side-effects: IO (ports only)
 * Links: https://node-template.cognidao.org/knowledge/scheduled-run-grant-contract, bug.0117
 * @public
 */

import type { ActorId } from "@cogni/ids";
import {
  isScheduleControlNotFoundError,
  type ScheduleControlPort,
} from "../ports/schedule-control.port";
import type { ScheduleWorkerPort } from "../ports/schedule-manager.port";
import type { GraphRunStatus } from "../types";

/** Finished runs in a row that must all fail before the node pauses the schedule. */
export const SCHEDULE_FAILURE_PAUSE_THRESHOLD = 5;

export type GrantRefusalReason = "expired" | "revoked" | "not_found";

export interface ScheduleHealthDecision {
  readonly pause: boolean;
  readonly reason: string | null;
}

/**
 * Pure policy. `statuses` are finished run statuses, newest first.
 * Pauses only when the newest `threshold` runs all ended in `error`.
 */
export function evaluateScheduleHealth(
  statuses: readonly GraphRunStatus[],
  threshold: number = SCHEDULE_FAILURE_PAUSE_THRESHOLD
): ScheduleHealthDecision {
  if (statuses.length < threshold) return { pause: false, reason: null };
  const streak = statuses.slice(0, threshold);
  if (streak.every((status) => status === "error")) {
    return {
      pause: true,
      reason: `Paused after ${threshold} failed runs in a row`,
    };
  }
  return { pause: false, reason: null };
}

export interface ScheduleHealthLogger {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
}

export interface ScheduleHealthDeps {
  worker: ScheduleWorkerPort;
  control: ScheduleControlPort;
  actorId: ActorId;
  log: ScheduleHealthLogger;
  threshold?: number;
}

export interface ScheduleHealthService {
  /** Call after a scheduled run of `scheduleId` ended in `error`. */
  onScheduledRunError: (scheduleId: string) => Promise<void>;
  /** Call when a run or validation was refused for this grant. */
  onGrantRefused: (
    grantId: string,
    reason: GrantRefusalReason
  ) => Promise<void>;
}

export function createScheduleHealthService(
  deps: ScheduleHealthDeps
): ScheduleHealthService {
  const { worker, control, actorId, log } = deps;
  const threshold = deps.threshold ?? SCHEDULE_FAILURE_PAUSE_THRESHOLD;

  async function pauseTemporal(scheduleId: string): Promise<void> {
    try {
      await control.pauseSchedule(scheduleId);
    } catch (error) {
      if (isScheduleControlNotFoundError(error)) return;
      log.warn(
        { scheduleId, error },
        "Policy pause: Temporal pause failed; the next failed run repeats it"
      );
    }
  }

  async function pauseByPolicy(
    scheduleId: string,
    reason: string
  ): Promise<void> {
    const changed = await worker.markSchedulePausedByPolicy(
      actorId,
      scheduleId,
      reason
    );
    if (changed) {
      log.info({ scheduleId, reason }, "Paused schedule by policy");
    }
    await pauseTemporal(scheduleId);
  }

  return {
    async onScheduledRunError(scheduleId) {
      const health = await worker.getScheduleHealth(
        actorId,
        scheduleId,
        threshold
      );
      if (!health?.isUserSchedule) return;
      if (health.pausedAt) {
        // Row already paused by policy: repeat the idempotent Temporal pause.
        await pauseTemporal(scheduleId);
        return;
      }
      if (!health.enabled) return; // the owner paused it
      const decision = evaluateScheduleHealth(health.statuses, threshold);
      if (decision.pause && decision.reason) {
        await pauseByPolicy(scheduleId, decision.reason);
      }
    },

    async onGrantRefused(grantId, reason) {
      const scheduleId = await worker.findScheduleIdByGrant(actorId, grantId);
      if (!scheduleId) return;
      const health = await worker.getScheduleHealth(actorId, scheduleId, 1);
      if (!health?.isUserSchedule) return;
      if (health.pausedAt) {
        await pauseTemporal(scheduleId);
        return;
      }
      if (!health.enabled) return;
      await pauseByPolicy(scheduleId, `Paused: grant ${reason.replace("_", " ")}`);
    },
  };
}
