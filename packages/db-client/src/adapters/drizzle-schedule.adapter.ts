// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server/scheduling/drizzle-schedule`
 * Purpose: Schedule adapters split by trust boundary — user (appDb, RLS enforced) and worker (serviceDb, BYPASSRLS).
 * Scope: Implements ScheduleUserPort and ScheduleWorkerPort with Drizzle ORM. Does not contain worker task logic.
 * Invariants:
 * - Per CRUD_IS_TEMPORAL_AUTHORITY: CRUD endpoints control schedule lifecycle
 * - createSchedule: grant → DB → scheduleControl (on fail: rollback)
 * - updateSchedule (enabled): DB → pause/resume (on fail: rollback DB)
 * - deleteSchedule: scheduleControl → DB (on fail: 503, don't delete DB)
 * - Per DB_TIMING_IS_CACHE_ONLY: next_run_at/last_run_at are cache columns
 * - withTenantScope called on every method (uniform invariant, no-op on serviceDb)
 * Side-effects: IO (database operations, schedule control RPC)
 * Links: ports/scheduling/schedule-manager.port.ts, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/scheduler.md
 * @public
 */

import { executionGrants, schedules } from "@cogni/db-schema/scheduling";
import { type ActorId, type UserId, userActor } from "@cogni/ids";
import {
  type CreateScheduleInput,
  type ExecutionGrantUserPort,
  InvalidCronExpressionError,
  InvalidTimezoneError,
  ScheduleAccessDeniedError,
  ScheduleAdminPausedError,
  type ScheduleAdmissionHook,
  type ScheduleControlPort,
  ScheduleNotFoundError,
  type ScheduleSpec,
  type ScheduleUserPort,
  type ScheduleWorkerPort,
  type UpdateScheduleInput,
} from "@cogni/scheduler-core";
import { computeScheduleGrantExpiry } from "@cogni/scheduling";
import cronParser from "cron-parser";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { JsonValue } from "type-fest";
import type { Database, LoggerLike } from "../client";
import { withTenantScope } from "../tenant-scope";

// ── Shared helpers (module-level) ────────────────────────────────

const defaultLogger: LoggerLike = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function computeNextRun(cron: string, timezone: string): Date {
  if (!isValidTimezone(timezone)) {
    throw new InvalidTimezoneError(timezone);
  }

  try {
    const interval = cronParser.parseExpression(cron, {
      currentDate: new Date(),
      tz: timezone,
    });
    return interval.next().toDate();
  } catch (error) {
    if (error instanceof Error) {
      throw new InvalidCronExpressionError(cron, error.message);
    }
    throw error;
  }
}

function isValidTimezone(timezone: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

const DEFAULT_SYSTEM_PRINCIPAL_USER_ID =
  "00000000-0000-4000-a000-000000000001";

function toSpec(
  row: typeof schedules.$inferSelect,
  grantExpiresAt?: Date | null
): ScheduleSpec {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    executionGrantId: row.executionGrantId,
    graphId: row.graphId,
    input: row.input,
    cron: row.cron,
    timezone: row.timezone,
    enabled: row.enabled,
    pausedAt: row.pausedAt ?? null,
    pausedBy: row.pausedBy ?? null,
    pausedReason: row.pausedReason ?? null,
    ...(grantExpiresAt !== undefined ? { grantExpiresAt } : {}),
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ── User-facing adapter (appDb, RLS enforced) ────────────────────

export class DrizzleScheduleUserAdapter implements ScheduleUserPort {
  private readonly logger: LoggerLike;

  constructor(
    private readonly db: Database,
    private readonly scheduleControl: ScheduleControlPort,
    private readonly grantPort: ExecutionGrantUserPort,
    logger?: LoggerLike,
    private readonly admissionHook?: ScheduleAdmissionHook
  ) {
    this.logger = logger ?? defaultLogger;
  }

  async createSchedule(
    callerUserId: UserId,
    billingAccountId: string,
    input: CreateScheduleInput
  ): Promise<ScheduleSpec> {
    const actorId = userActor(callerUserId);
    // Validate cron and timezone first (fail fast)
    const nextRunAt = computeNextRun(input.cron, input.timezone);

    // Shared admission gate (REST + core__schedule_manage) resolves payer and enforces free-tier/balance policy.
    const admitted = this.admissionHook?.beforeCreate
      ? await this.admissionHook.beforeCreate({
          callerUserId,
          ownBillingAccountId: billingAccountId,
          ...(input.billTo !== undefined ? { billTo: input.billTo } : {}),
          graphId: input.graphId,
          input: input.input,
        })
      : { billingAccountId };

    const expiresAt = computeScheduleGrantExpiry({
      ttlDays: input.grantTtlDays,
    });

    // Create grant OUTSIDE transaction for atomicity cleanup
    // If schedule insert or scheduleControl fails, we hard-delete the grant
    const grant = await this.grantPort.createGrant({
      userId: callerUserId,
      billingAccountId: admitted.billingAccountId,
      scopes: [`graph:execute:${input.graphId}`],
      expiresAt,
    });

    let row: typeof schedules.$inferSelect | undefined;

    try {
      // Insert schedule into DB with tenant scope
      row = await withTenantScope(this.db, actorId, async (tx) => {
        const [scheduleRow] = await tx
          .insert(schedules)
          .values({
            ownerUserId: callerUserId,
            executionGrantId: grant.id,
            graphId: input.graphId,
            input: input.input,
            cron: input.cron,
            timezone: input.timezone,
            enabled: true,
            nextRunAt,
          })
          .returning();

        if (!scheduleRow) {
          throw new Error("Failed to insert schedule");
        }
        return scheduleRow;
      });

      // Per CRUD_IS_TEMPORAL_AUTHORITY: Create schedule in orchestrator
      // Order: grant → DB → scheduleControl (on fail: rollback DB and grant)
      await this.scheduleControl.createSchedule({
        scheduleId: row.id,
        nodeId: input.nodeId,
        dbScheduleId: row.id,
        ownerUserId: callerUserId,
        cron: input.cron,
        timezone: input.timezone,
        graphId: input.graphId,
        executionGrantId: grant.id,
        input: input.input as JsonValue,
      });

      this.logger.info(
        { scheduleId: row.id, graphId: input.graphId, nextRunAt },
        "Created schedule"
      );

      return toSpec(row, grant.expiresAt);
    } catch (error) {
      // Atomicity cleanup: delete DB row if it was created
      if (row) {
        const rowId = row.id;
        this.logger.warn(
          { scheduleId: rowId },
          "Rolling back schedule DB row after scheduleControl failure"
        );
        await withTenantScope(this.db, actorId, async (tx) => {
          await tx.delete(schedules).where(eq(schedules.id, rowId));
        });
      }

      // Atomicity cleanup: hard-delete the orphan grant
      this.logger.warn(
        { grantId: grant.id },
        "Cleaning up orphan grant after schedule creation failure"
      );
      await this.grantPort.deleteGrant(callerUserId, grant.id);
      throw error;
    }
  }

  async listSchedules(callerUserId: UserId): Promise<readonly ScheduleSpec[]> {
    const actorId = userActor(callerUserId);
    return withTenantScope(this.db, actorId, async (tx) => {
      const rows = await tx
        .select({
          schedule: schedules,
          grantExpiresAt: executionGrants.expiresAt,
        })
        .from(schedules)
        .leftJoin(
          executionGrants,
          eq(schedules.executionGrantId, executionGrants.id)
        )
        .where(eq(schedules.ownerUserId, callerUserId));
      return rows.map((row) => toSpec(row.schedule, row.grantExpiresAt));
    });
  }

  async getSchedule(
    callerUserId: UserId,
    scheduleId: string
  ): Promise<ScheduleSpec | null> {
    const actorId = userActor(callerUserId);
    return withTenantScope(this.db, actorId, async (tx) => {
      const [row] = await tx
        .select({
          schedule: schedules,
          grantExpiresAt: executionGrants.expiresAt,
        })
        .from(schedules)
        .leftJoin(
          executionGrants,
          eq(schedules.executionGrantId, executionGrants.id)
        )
        .where(eq(schedules.id, scheduleId))
        .limit(1);
      return row ? toSpec(row.schedule, row.grantExpiresAt) : null;
    });
  }

  async updateSchedule(
    callerUserId: UserId,
    scheduleId: string,
    patch: UpdateScheduleInput
  ): Promise<ScheduleSpec> {
    const actorId = userActor(callerUserId);

    const existing = await this.getSchedule(callerUserId, scheduleId);
    if (!existing) {
      throw new ScheduleNotFoundError(scheduleId);
    }
    if (existing.ownerUserId !== callerUserId) {
      throw new ScheduleAccessDeniedError(scheduleId, callerUserId);
    }

    const wantsResumeOrRenew =
      patch.enabled === true || patch.renewGrant === true;
    if (existing.pausedBy != null && wantsResumeOrRenew) {
      throw new ScheduleAdminPausedError(
        scheduleId,
        existing.pausedReason ?? null
      );
    }

    // Recompute next_run_at BEFORE renewing the grant so invalid cron/timezone never extends a lease.
    const newCron = patch.cron ?? existing.cron;
    const newTimezone = patch.timezone ?? existing.timezone;
    const newEnabled = patch.enabled ?? existing.enabled;
    const computedNextRunAt = newEnabled
      ? computeNextRun(newCron, newTimezone)
      : null;

    let renewedGrantExpiresAt: Date | null | undefined =
      existing.grantExpiresAt;
    if (wantsResumeOrRenew) {
      if (this.admissionHook?.beforeResume) {
        await this.admissionHook.beforeResume({
          callerUserId,
          schedule: existing,
          nextInput: patch.input ?? existing.input,
        });
      }
      const nextExpiry = computeScheduleGrantExpiry({
        ttlDays: patch.grantTtlDays,
      });
      const renewed = await this.grantPort.renewGrant(
        callerUserId,
        existing.executionGrantId,
        nextExpiry
      );
      renewedGrantExpiresAt = renewed.expiresAt;
    }

    const updates: Partial<typeof schedules.$inferInsert> = {
      updatedAt: new Date(),
      // Per DB_TIMING_IS_CACHE_ONLY: This is cache-only, Temporal is authoritative
      nextRunAt: computedNextRunAt,
    };

    if (patch.input !== undefined) {
      updates.input = patch.input;
    }
    if (patch.cron !== undefined) {
      updates.cron = patch.cron;
    }
    if (patch.timezone !== undefined) {
      updates.timezone = patch.timezone;
    }
    if (patch.enabled !== undefined) {
      updates.enabled = patch.enabled;
      if (patch.enabled) {
        updates.pausedAt = null;
        updates.pausedReason = null;
      }
    }

    // Update DB first (scoped); refuse to race past a concurrent admin pause on resume/renew.
    const [row] = await withTenantScope(this.db, actorId, async (tx) => {
      return tx
        .update(schedules)
        .set(updates)
        .where(
          wantsResumeOrRenew
            ? and(eq(schedules.id, scheduleId), isNull(schedules.pausedBy))
            : eq(schedules.id, scheduleId)
        )
        .returning();
    });

    if (!row) {
      if (wantsResumeOrRenew) {
        const latest = await this.getSchedule(callerUserId, scheduleId);
        if (latest?.pausedBy != null) {
          throw new ScheduleAdminPausedError(
            scheduleId,
            latest.pausedReason ?? null
          );
        }
      }
      throw new ScheduleNotFoundError(scheduleId);
    }

    // Per CRUD_IS_TEMPORAL_AUTHORITY: Handle enabled state changes
    // Order: DB → scheduleControl (on fail: rollback DB)
    try {
      if (patch.enabled === true) {
        await this.scheduleControl.resumeSchedule(scheduleId);
        this.logger.info({ scheduleId }, "Resumed schedule");
      } else if (patch.enabled === false && existing.enabled) {
        await this.scheduleControl.pauseSchedule(scheduleId);
        this.logger.info({ scheduleId }, "Paused schedule");
      }
    } catch (error) {
      // Rollback DB changes on scheduleControl failure
      this.logger.warn(
        { scheduleId, error },
        "Rolling back schedule update after scheduleControl failure"
      );
      await withTenantScope(this.db, actorId, async (tx) => {
        await tx
          .update(schedules)
          .set({
            input: existing.input,
            cron: existing.cron,
            timezone: existing.timezone,
            enabled: existing.enabled,
            pausedAt: existing.pausedAt ?? null,
            pausedBy: existing.pausedBy ?? null,
            pausedReason: existing.pausedReason ?? null,
            nextRunAt: existing.nextRunAt,
            updatedAt: existing.updatedAt,
          })
          .where(
            existing.pausedBy == null
              ? and(eq(schedules.id, scheduleId), isNull(schedules.pausedBy))
              : eq(schedules.id, scheduleId)
          );
      });
      throw error;
    }

    this.logger.info({ scheduleId, patch }, "Updated schedule");

    return toSpec(row, renewedGrantExpiresAt);
  }

  async deleteSchedule(
    callerUserId: UserId,
    scheduleId: string
  ): Promise<void> {
    const existing = await this.getSchedule(callerUserId, scheduleId);
    if (!existing) {
      throw new ScheduleNotFoundError(scheduleId);
    }
    if (existing.ownerUserId !== callerUserId) {
      throw new ScheduleAccessDeniedError(scheduleId, callerUserId);
    }

    // Per CRUD_IS_TEMPORAL_AUTHORITY: Delete from scheduleControl FIRST
    // Order: scheduleControl → DB (on fail: 503, don't delete DB)
    // Note: scheduleControl.deleteSchedule is idempotent (no-op if not found)
    await this.scheduleControl.deleteSchedule(scheduleId);

    // Only delete from DB if scheduleControl succeeded
    // Revoke the grant (grant adapter self-scopes)
    await this.grantPort.revokeGrant(callerUserId, existing.executionGrantId);

    // Delete schedule (cascade deletes runs)
    await withTenantScope(this.db, userActor(callerUserId), async (tx) => {
      await tx.delete(schedules).where(eq(schedules.id, scheduleId));
    });

    this.logger.info({ scheduleId }, "Deleted schedule");
  }
}

// ── Worker adapter (serviceDb, BYPASSRLS — withTenantScope is no-op) ─

export class DrizzleScheduleWorkerAdapter implements ScheduleWorkerPort {
  private readonly logger: LoggerLike;

  constructor(
    private readonly db: Database,
    logger?: LoggerLike,
    private readonly systemUserId: string = DEFAULT_SYSTEM_PRINCIPAL_USER_ID
  ) {
    this.logger = logger ?? defaultLogger;
  }

  async getScheduleForWorker(
    actorId: ActorId,
    scheduleId: string
  ): Promise<ScheduleSpec | null> {
    return withTenantScope(this.db, actorId, async (tx) => {
      const row = await tx.query.schedules.findFirst({
        where: eq(schedules.id, scheduleId),
      });
      this.logger.info(
        { scheduleId, found: !!row },
        "Fetched schedule for worker"
      );
      return row ? toSpec(row) : null;
    });
  }

  async updateNextRunAt(
    actorId: ActorId,
    scheduleId: string,
    nextRunAt: Date
  ): Promise<void> {
    await withTenantScope(this.db, actorId, async (tx) => {
      await tx
        .update(schedules)
        .set({ nextRunAt, updatedAt: new Date() })
        .where(eq(schedules.id, scheduleId));
    });
    this.logger.info(
      { scheduleId, nextRunAt: nextRunAt.toISOString() },
      "Updated nextRunAt"
    );
  }

  async updateLastRunAt(
    actorId: ActorId,
    scheduleId: string,
    lastRunAt: Date
  ): Promise<void> {
    await withTenantScope(this.db, actorId, async (tx) => {
      await tx
        .update(schedules)
        .set({ lastRunAt, updatedAt: new Date() })
        .where(eq(schedules.id, scheduleId));
    });
    this.logger.info(
      { scheduleId, lastRunAt: lastRunAt.toISOString() },
      "Updated lastRunAt"
    );
  }

  async findStaleSchedules(actorId: ActorId): Promise<readonly ScheduleSpec[]> {
    const now = new Date();
    return withTenantScope(this.db, actorId, async (tx) => {
      // Per RECONCILER_GUARANTEES_CHAIN: Include enabled schedules where
      // next_run_at IS NULL (edge case after re-enable) or next_run_at < now (stale)
      const rows = await tx.query.schedules.findMany({
        where: and(
          eq(schedules.enabled, true),
          or(lt(schedules.nextRunAt, now), isNull(schedules.nextRunAt))
        ),
      });
      this.logger.info({ count: rows.length }, "Found stale schedules");
      return rows.map((row) => toSpec(row));
    });
  }

  async pauseScheduleByGrantId(
    actorId: ActorId,
    grantId: string,
    reason: string,
    options?: { readonly requireGrantInvalid?: boolean }
  ): Promise<{ readonly scheduleId: string; readonly paused: boolean } | null> {
    const requireGrantInvalid = options?.requireGrantInvalid ?? true;
    return withTenantScope(this.db, actorId, async (tx) => {
      const condition = requireGrantInvalid
        ? sql`AND EXISTS (
            SELECT 1 FROM execution_grants g
            WHERE g.id = schedules.execution_grant_id
              AND (g.revoked_at IS NOT NULL OR (g.expires_at IS NOT NULL AND g.expires_at <= now()))
          )`
        : sql``;
      const result = await tx.execute(sql`
        UPDATE schedules
        SET enabled = false,
            next_run_at = NULL,
            paused_at = now(),
            paused_by = NULL,
            paused_reason = ${reason},
            updated_at = now()
        WHERE execution_grant_id = ${grantId}
          AND enabled = true
          AND temporal_schedule_id IS NULL
          AND owner_user_id <> ${this.systemUserId}
          ${condition}
        RETURNING id
      `);
      const rows = (
        Array.isArray(result)
          ? result
          : ((result as { rows?: Array<{ id?: unknown }> }).rows ?? [])
      ) as Array<{ id?: unknown }>;
      const id = rows[0]?.id;
      if (typeof id !== "string") return null;
      this.logger.info({ scheduleId: id, grantId, reason }, "Auto-paused schedule");
      return { scheduleId: id, paused: true };
    });
  }
}
