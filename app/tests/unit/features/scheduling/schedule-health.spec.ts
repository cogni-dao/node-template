// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: tests/unit/features/scheduling/schedule-health
 * Purpose: Prove a user schedule pauses itself after repeated failed runs or a refused grant.
 * Scope: Pure policy and its orchestration over injected ports.
 * Invariants: SCHEDULE_PAUSES_ON_REPEATED_FAILURE, PAUSE_WRITES_ROW_FIRST, REFUSED_GRANT_PAUSES_SCHEDULE.
 * Side-effects: none
 * Links: bug.0117
 * @internal
 */
import type { ActorId } from "@cogni/ids";
import {
  createScheduleHealthService,
  evaluateScheduleHealth,
  type GraphRunStatus,
  type ScheduleControlPort,
  type ScheduleHealthSnapshot,
  type ScheduleWorkerPort,
} from "@cogni/scheduler-core";
import { describe, expect, it, vi } from "vitest";

const actorId = "system" as ActorId;
const scheduleId = "22222222-2222-4222-8222-222222222222";

function harness(snapshot: Partial<ScheduleHealthSnapshot> | null) {
  const calls: string[] = [];
  const worker = {
    getScheduleHealth: vi.fn(async () =>
      snapshot === null
        ? null
        : {
            isUserSchedule: true,
            enabled: true,
            pausedAt: null,
            statuses: [] as GraphRunStatus[],
            ...snapshot,
          }
    ),
    markSchedulePausedByPolicy: vi.fn(async () => {
      calls.push("row");
      return true;
    }),
    findScheduleIdByGrant: vi.fn(async () => scheduleId),
  } as unknown as ScheduleWorkerPort;
  const control = {
    pauseSchedule: vi.fn(async () => {
      calls.push("temporal");
    }),
  } as unknown as ScheduleControlPort;
  const log = { info: vi.fn(), warn: vi.fn() };
  const service = createScheduleHealthService({ worker, control, actorId, log });
  return { service, worker, control, calls, log };
}

const errors = (n: number): GraphRunStatus[] => Array(n).fill("error");

describe("evaluateScheduleHealth", () => {
  it("pauses when the newest 5 runs all failed", () => {
    expect(evaluateScheduleHealth(errors(5)).pause).toBe(true);
  });
  it("keeps a schedule with fewer than 5 finished runs", () => {
    expect(evaluateScheduleHealth(errors(4)).pause).toBe(false);
  });
  it("a success inside the newest 5 ends the streak", () => {
    expect(
      evaluateScheduleHealth(["error", "error", "success", "error", "error"]).pause
    ).toBe(false);
  });
  it("a timeout never counts as a failure", () => {
    expect(
      evaluateScheduleHealth(["error", "error", "timeout", "error", "error"]).pause
    ).toBe(false);
  });
});

describe("schedule health service", () => {
  it("writes the row first, then pauses Temporal", async () => {
    const h = harness({ statuses: errors(5) });
    await h.service.onScheduledRunError(scheduleId);
    expect(h.calls).toEqual(["row", "temporal"]);
  });

  it("does nothing below the threshold", async () => {
    const h = harness({ statuses: errors(4) });
    await h.service.onScheduledRunError(scheduleId);
    expect(h.calls).toEqual([]);
  });

  it("never touches a system schedule or one the owner already paused", async () => {
    const system = harness({ isUserSchedule: false, statuses: errors(5) });
    await system.service.onScheduledRunError(scheduleId);
    const owner = harness({ enabled: false, statuses: errors(5) });
    await owner.service.onScheduledRunError(scheduleId);
    expect(system.calls).toEqual([]);
    expect(owner.calls).toEqual([]);
  });

  it("repeats the Temporal pause for a row already paused by policy", async () => {
    const h = harness({ enabled: false, pausedAt: new Date(), statuses: [] });
    await h.service.onScheduledRunError(scheduleId);
    expect(h.calls).toEqual(["temporal"]);
  });

  it("survives a Temporal failure and leaves the row paused", async () => {
    const h = harness({ statuses: errors(5) });
    vi.mocked(h.control.pauseSchedule).mockRejectedValueOnce(new Error("down"));
    await expect(h.service.onScheduledRunError(scheduleId)).resolves.toBeUndefined();
    expect(h.calls).toEqual(["row"]);
    expect(h.log.warn).toHaveBeenCalled();
  });

  it("pauses the schedule that holds a refused grant", async () => {
    const h = harness({});
    await h.service.onGrantRefused("grant-1", "expired");
    expect(h.worker.markSchedulePausedByPolicy).toHaveBeenCalledWith(
      actorId,
      scheduleId,
      "Paused: grant expired"
    );
    expect(h.calls).toEqual(["row", "temporal"]);
  });

  it("ignores a refused grant that no user schedule holds", async () => {
    const h = harness({});
    vi.mocked(h.worker.findScheduleIdByGrant).mockResolvedValueOnce(null);
    await h.service.onGrantRefused("grant-x", "revoked");
    expect(h.calls).toEqual([]);
  });
});
