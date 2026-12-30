// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@ports/schedule-manager`
 * Purpose: Schedule port interfaces split by trust boundary (user vs worker).
 * Scope: Defines contracts for schedule lifecycle. Does not contain implementations.
 * Invariants:
 * - Per CRUD_IS_TEMPORAL_AUTHORITY: createSchedule creates grant + DB + scheduleControl
 * - Per SCHEDULER_SPEC.md: next_run_at is cache-only (Temporal is authoritative)
 * - Schedule access scoped to owner (callerUserId)
 * Side-effects: none (interface definition only)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/scheduler.md, types/scheduling.ts, DrizzleScheduleManagerAdapter
 * @public
 */

import type { ActorId, UserId } from "@cogni/ids";
import type {
  AdminScheduleItem,
  AdminSchedulePauseResponse,
  AdminSchedulesListQuery,
  AdminSchedulesListResponse,
} from "@cogni/scheduling";
import type { ScheduleSpec } from "../types";

// Re-export type for adapter convenience
export type { ScheduleSpec } from "../types";

/**
 * Port-level error thrown when schedule is not found.
 */
export class ScheduleNotFoundError extends Error {
  constructor(public readonly scheduleId: string) {
    super(`Schedule not found: ${scheduleId}`);
    this.name = "ScheduleNotFoundError";
  }
}

/**
 * Port-level error thrown when caller is not authorized to access schedule.
 */
export class ScheduleAccessDeniedError extends Error {
  constructor(
    public readonly scheduleId: string,
    public readonly callerUserId: string
  ) {
    super(`Access denied to schedule ${scheduleId} for user ${callerUserId}`);
    this.name = "ScheduleAccessDeniedError";
  }
}

/**
 * Port-level error thrown when cron expression is invalid.
 */
export class InvalidCronExpressionError extends Error {
  constructor(
    public readonly cron: string,
    public readonly reason: string
  ) {
    super(`Invalid cron expression "${cron}": ${reason}`);
    this.name = "InvalidCronExpressionError";
  }
}

/**
 * Port-level error thrown when timezone is invalid.
 */
export class InvalidTimezoneError extends Error {
  constructor(public readonly timezone: string) {
    super(`Invalid timezone: ${timezone}`);
    this.name = "InvalidTimezoneError";
  }
}

export function isScheduleNotFoundError(
  error: unknown
): error is ScheduleNotFoundError {
  return error instanceof Error && error.name === "ScheduleNotFoundError";
}

export function isScheduleAccessDeniedError(
  error: unknown
): error is ScheduleAccessDeniedError {
  return error instanceof Error && error.name === "ScheduleAccessDeniedError";
}

export function isInvalidCronExpressionError(
  error: unknown
): error is InvalidCronExpressionError {
  return error instanceof Error && error.name === "InvalidCronExpressionError";
}

/**
 * Port-level error thrown when an owner tries to resume or renew a schedule paused by a node admin.
 */
export class ScheduleAdminPausedError extends Error {
  readonly code = "schedule_admin_paused" as const;
  constructor(
    public readonly scheduleId: string,
    public readonly pausedReason: string | null
  ) {
    super(
      `Schedule ${scheduleId} was paused by a node administrator${pausedReason ? `: ${pausedReason}` : ""}`
    );
    this.name = "ScheduleAdminPausedError";
  }
}

/**
 * Port-level error thrown when an admin tries to pause a protected system or governance schedule.
 */
export class SystemScheduleProtectedError extends Error {
  readonly code = "system_schedule_protected" as const;
  constructor(public readonly scheduleId: string) {
    super(`System or governance schedule ${scheduleId} cannot be paused here`);
    this.name = "SystemScheduleProtectedError";
  }
}

/**
 * Port-level error thrown when an admin schedules pagination cursor is invalid.
 */
export class InvalidAdminScheduleCursorError extends Error {
  constructor() {
    super("Invalid admin schedules cursor");
    this.name = "InvalidAdminScheduleCursorError";
  }
}

export function isInvalidTimezoneError(
  error: unknown
): error is InvalidTimezoneError {
  return error instanceof Error && error.name === "InvalidTimezoneError";
}

export function isScheduleAdminPausedError(
  error: unknown
): error is ScheduleAdminPausedError {
  return (
    error instanceof ScheduleAdminPausedError ||
    (error instanceof Error && error.name === "ScheduleAdminPausedError")
  );
}

export function isSystemScheduleProtectedError(
  error: unknown
): error is SystemScheduleProtectedError {
  return (
    error instanceof SystemScheduleProtectedError ||
    (error instanceof Error && error.name === "SystemScheduleProtectedError")
  );
}

export function isInvalidAdminScheduleCursorError(
  error: unknown
): error is InvalidAdminScheduleCursorError {
  return (
    error instanceof InvalidAdminScheduleCursorError ||
    (error instanceof Error && error.name === "InvalidAdminScheduleCursorError")
  );
}

export interface CreateScheduleInput {
  /** Originating node ID from repo-spec. Routes execution to correct node. */
  nodeId: string;
  graphId: string;
  input: unknown;
  cron: string;
  timezone: string;
  /** Optional org billing account id chosen by the caller (resolved via admission hook). */
  billTo?: string;
  /** Optional non-system execution grant lease in days (1..30, defaults to 30). */
  grantTtlDays?: number;
}

export interface UpdateScheduleInput {
  input?: unknown;
  cron?: string;
  timezone?: string;
  enabled?: boolean;
  /** Explicitly renew the non-system execution grant lease (1..30 days). */
  renewGrant?: boolean;
  /** Optional lease duration in days when enabling or renewing (1..30). */
  grantTtlDays?: number;
}

/**
 * Shared admission hook invoked by `DrizzleScheduleUserAdapter` so BOTH REST routes
 * and `core__schedule_manage` enforce the exact same payer resolution and free-tier rules.
 */
export interface ScheduleAdmissionHook {
  beforeCreate?: (input: {
    readonly callerUserId: UserId;
    readonly ownBillingAccountId: string;
    readonly billTo?: string;
    readonly graphId: string;
    readonly input: unknown;
  }) => Promise<{ readonly billingAccountId: string }>;
  beforeResume?: (input: {
    readonly callerUserId: UserId;
    readonly schedule: ScheduleSpec;
    readonly nextInput: unknown;
  }) => Promise<void>;
}

/**
 * User-facing schedule CRUD. All methods require callerUserId for RLS scoping.
 * Constructed with appDb (RLS enforced).
 * Function properties (not methods) for contravariant param checking on branded types.
 */
export interface ScheduleUserPort {
  /**
   * Creates schedule with grant and scheduleControl.
   * Per CRUD_IS_TEMPORAL_AUTHORITY: grant → DB → scheduleControl.
   */
  createSchedule: (
    callerUserId: UserId,
    billingAccountId: string,
    input: CreateScheduleInput
  ) => Promise<ScheduleSpec>;

  /** Lists schedules owned by caller. */
  listSchedules: (callerUserId: UserId) => Promise<readonly ScheduleSpec[]>;

  /** Gets schedule by ID, scoped to caller via RLS. */
  getSchedule: (
    callerUserId: UserId,
    scheduleId: string
  ) => Promise<ScheduleSpec | null>;

  /**
   * Updates schedule. Recomputes next_run_at if cron/timezone/enabled changed.
   * @throws ScheduleNotFoundError, ScheduleAccessDeniedError
   */
  updateSchedule: (
    callerUserId: UserId,
    scheduleId: string,
    patch: UpdateScheduleInput
  ) => Promise<ScheduleSpec>;

  /**
   * Deletes schedule and revokes associated grant.
   * @throws ScheduleNotFoundError, ScheduleAccessDeniedError
   */
  deleteSchedule: (callerUserId: UserId, scheduleId: string) => Promise<void>;
}

/**
 * Worker-only schedule operations (Temporal worker, reconciler).
 * actorId = system actor or grant userId for audit trail.
 * Constructed with serviceDb (BYPASSRLS).
 * Function properties (not methods) for contravariant param checking on branded types.
 */
export interface ScheduleWorkerPort {
  /** Gets schedule by ID for worker processing. */
  getScheduleForWorker: (
    actorId: ActorId,
    scheduleId: string
  ) => Promise<ScheduleSpec | null>;

  /** Updates next_run_at after execution (used by worker). */
  updateNextRunAt: (
    actorId: ActorId,
    scheduleId: string,
    nextRunAt: Date
  ) => Promise<void>;

  /** Updates last_run_at when execution starts (used by worker). */
  updateLastRunAt: (
    actorId: ActorId,
    scheduleId: string,
    lastRunAt: Date
  ) => Promise<void>;

  /** Finds enabled schedules with stale next_run_at (used by reconciler). */
  findStaleSchedules: (actorId: ActorId) => Promise<readonly ScheduleSpec[]>;

  /**
   * Conditionally auto-pause a non-governance, non-system schedule whose grant failed terminally.
   * Returns `{ scheduleId, paused }` or `null` if no matching schedule exists.
   */
  pauseScheduleByGrantId: (
    actorId: ActorId,
    grantId: string,
    reason: string,
    options?: { readonly requireGrantInvalid?: boolean }
  ) => Promise<{ readonly scheduleId: string; readonly paused: boolean } | null>;
}

/**
 * Metadata-only admin operations over schedules (serviceDb, BYPASSRLS).
 * Never selects or returns `schedules.input`, messages, prompts, or transcripts.
 */
export interface ScheduleAdminPort {
  listSchedules: (
    query: AdminSchedulesListQuery
  ) => Promise<AdminSchedulesListResponse>;
  pauseSchedule: (input: {
    readonly scheduleId: string;
    readonly adminUserId: string;
    readonly reason: string;
  }) => Promise<AdminSchedulePauseResponse>;
}

export type {
  AdminScheduleItem,
  AdminSchedulePauseResponse,
  AdminSchedulesListQuery,
  AdminSchedulesListResponse,
};
