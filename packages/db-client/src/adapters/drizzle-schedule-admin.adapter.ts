// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-client/adapters/drizzle-schedule-admin`
 * Purpose: Metadata-only admin adapter over schedules (serviceDb, BYPASSRLS).
 * Scope: Implements `ScheduleAdminPort`. Projects operational columns, `agentSlug`, coarse `fundingState`, and `modelRef.{providerKey,modelId}` only.
 * Invariants:
 *   - NO_TENANT_CONTENT_EXPOSURE: NEVER runs `SELECT *`, NEVER selects `schedules.input`, human PII (`users.*`), `billing_account_id`, or exact `balance_credits`.
 *   - Keyset cursor pagination on `(created_at DESC, id DESC)`, bounded `limit` (1..100, default 50, `limit + 1` probe).
 *   - Single SQL query computes `isOrphaned` and `orphanReason` (zero N+1).
 *   - Admin pause refuses `cogni_system` and `governance:*` schedules (`SystemScheduleProtectedError`).
 *   - Admin pause is reversible: calls Temporal `pauseSchedule` (treating NotFound as `temporalPaused: false`) BEFORE mutating DB, preserves `execution_grants` and DB row.
 * Side-effects: IO (serviceDb reads/writes, Temporal pauseSchedule)
 * Links: https://node-template.cognidao.org/knowledge/node-admin-actions
 * @public
 */

import {
	InvalidAdminScheduleCursorError,
	isInvalidAdminScheduleCursorError,
	isScheduleControlNotFoundError,
	type ScheduleAdminPort,
	type ScheduleControlPort,
	ScheduleNotFoundError,
	SystemScheduleProtectedError,
} from "@cogni/scheduler-core";
import type {
	AdminScheduleFundingState,
	AdminScheduleItem,
	AdminScheduleOwnerClass,
	AdminSchedulePauseResponse,
	AdminSchedulesListQuery,
	AdminSchedulesListResponse,
} from "@cogni/scheduling";
import { sql } from "drizzle-orm";
import type { Database, LoggerLike } from "../client";

export { InvalidAdminScheduleCursorError, isInvalidAdminScheduleCursorError };

const DEFAULT_SYSTEM_PRINCIPAL_USER_ID = "00000000-0000-4000-a000-000000000001";

const defaultLogger: LoggerLike = {
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
};

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TIMESTAMP_RE =
	/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}(:?\d{2})?)$/;

interface CursorPayload {
	readonly createdAt: string;
	readonly id: string;
}

function encodeCursor(payload: CursorPayload): string {
	return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(raw: string): CursorPayload {
	try {
		const parsed = JSON.parse(
			Buffer.from(raw, "base64url").toString("utf8"),
		) as { createdAt?: unknown; id?: unknown };
		if (
			typeof parsed.createdAt !== "string" ||
			!TIMESTAMP_RE.test(parsed.createdAt) ||
			Number.isNaN(Date.parse(parsed.createdAt)) ||
			typeof parsed.id !== "string" ||
			!UUID_RE.test(parsed.id)
		) {
			throw new InvalidAdminScheduleCursorError();
		}
		return { createdAt: parsed.createdAt, id: parsed.id };
	} catch (error) {
		if (error instanceof InvalidAdminScheduleCursorError) throw error;
		throw new InvalidAdminScheduleCursorError();
	}
}

function rowsOf(result: unknown): Record<string, unknown>[] {
	if (Array.isArray(result)) return result as Record<string, unknown>[];
	if (
		typeof result === "object" &&
		result !== null &&
		"rows" in result &&
		Array.isArray((result as { rows?: unknown }).rows)
	) {
		return (result as { rows: Record<string, unknown>[] }).rows;
	}
	return [];
}

const isoOrNull = (value: unknown): string | null => {
	if (value === null || value === undefined) return null;
	const date = value instanceof Date ? value : new Date(String(value));
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const strOrNull = (value: unknown): string | null =>
	typeof value === "string" && value.length > 0 ? value : null;

const agentStopsPresentDbs = new WeakMap<Database, true>();

async function hasAgentStopsTable(db: Database): Promise<boolean> {
	if (agentStopsPresentDbs.get(db) === true) return true;
	const res = await db.execute(
		sql`SELECT to_regclass('public.agent_stops') IS NOT NULL AS present`,
	);
	const present = rowsOf(res)[0]?.present === true;
	if (present) agentStopsPresentDbs.set(db, true);
	return present;
}

export class DrizzleScheduleAdminAdapter implements ScheduleAdminPort {
	private readonly logger: LoggerLike;

	constructor(
		private readonly db: Database,
		private readonly scheduleControl: ScheduleControlPort,
		logger?: LoggerLike,
		private readonly systemUserId: string = DEFAULT_SYSTEM_PRINCIPAL_USER_ID,
	) {
		this.logger = logger ?? defaultLogger;
	}

	async listSchedules(
		query: AdminSchedulesListQuery,
	): Promise<AdminSchedulesListResponse> {
		const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 100);
		const cursor = query.cursor ? decodeCursor(query.cursor) : null;
		const hasStops = await hasAgentStopsTable(this.db);

		const stopExpr = hasStops
			? sql`EXISTS (
          SELECT 1 FROM agent_stops st
          WHERE st.user_id = s.owner_user_id
            AND st.lifted_at IS NULL
        )`
			: sql`false`;

		const everStoppedExpr = hasStops
			? sql`OR EXISTS (
                SELECT 1 FROM agent_stops st2
                WHERE st2.user_id = s.owner_user_id
              )`
			: sql``;

		const cursorClause = cursor
			? sql`AND (s.created_at, s.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
			: sql``;

		const enabledClause =
			query.enabled !== undefined
				? sql`AND s.enabled = ${query.enabled}`
				: sql``;

		const orphanFilterClause =
			query.onlyOrphaned === true
				? sql`WHERE base.is_orphaned = true`
				: query.onlyOrphaned === false
					? sql`WHERE base.is_orphaned = false`
					: sql``;

		// Explicit column selection only — NEVER SELECT *, NEVER select s.input, users.*, billing_account_id, or exact balance_credits.
		const res = await this.db.execute(sql`
      WITH base AS (
        SELECT
          s.id,
          s.owner_user_id,
          p.slug AS agent_slug,
          CASE
            WHEN s.owner_user_id = ${this.systemUserId} THEN 'system'
            WHEN p.kind = 'internal' THEN 'internal'
            WHEN p.kind = 'external' THEN 'external'
            WHEN p.kind IS NOT NULL THEN 'unclassified'
            WHEN EXISTS (SELECT 1 FROM users u WHERE u.id = s.owner_user_id) THEN 'human'
            ELSE 'unclassified'
          END AS owner_class,
          s.graph_id,
          CASE
            WHEN jsonb_typeof(s.input->'modelRef') = 'object'
              AND jsonb_typeof(s.input->'modelRef'->'providerKey') = 'string'
              THEN s.input->'modelRef'->>'providerKey'
            ELSE NULL
          END AS model_provider_key,
          CASE
            WHEN jsonb_typeof(s.input->'modelRef') = 'object'
              AND jsonb_typeof(s.input->'modelRef'->'modelId') = 'string'
              THEN s.input->'modelRef'->>'modelId'
            ELSE NULL
          END AS model_id,
          s.cron,
          s.timezone,
          s.enabled,
          s.paused_at,
          s.paused_by,
          s.paused_reason,
          s.next_run_at,
          s.last_run_at,
          s.created_at,
          s.created_at::text AS created_at_cursor,
          s.updated_at,
          g.id AS grant_id,
          g.expires_at AS grant_expires_at,
          g.revoked_at AS grant_revoked_at,
          CASE
            WHEN b.id IS NULL THEN 'unknown'
            WHEN b.balance_credits > 0 THEN 'funded'
            ELSE 'depleted'
          END AS funding_state,
          (s.owner_user_id = ${this.systemUserId} OR COALESCE(s.temporal_schedule_id, '') LIKE 'governance:%') AS is_system,
          CASE
            WHEN s.owner_user_id = ${this.systemUserId} THEN NULL
            WHEN g.id IS NULL THEN 'grant_missing'
            WHEN g.revoked_at IS NOT NULL THEN 'grant_revoked'
            WHEN g.expires_at IS NOT NULL AND g.expires_at <= now() THEN 'grant_expired'
            WHEN p.kind IN ('internal', 'external') AND ${stopExpr} THEN 'principal_stopped'
            WHEN p.kind = 'external' AND NOT EXISTS (
              SELECT 1 FROM agent_roles r
              WHERE r.principal_user_id = s.owner_user_id
                AND r.resource = 'node'
                AND r.scope = 'schedule:manage'
                AND r.approved_by IS NOT NULL
                AND r.revoked_at IS NULL
                AND (r.expires_at IS NULL OR r.expires_at > now())
            ) THEN 'schedule_role_revoked'
            WHEN p.kind = 'external'
              AND (
                EXISTS (
                  SELECT 1 FROM agent_credentials c
                  WHERE c.user_id = s.owner_user_id AND c.confirmed_at IS NOT NULL
                )
                ${everStoppedExpr}
              )
              AND NOT EXISTS (
                SELECT 1 FROM agent_credentials c
                WHERE c.user_id = s.owner_user_id
                  AND agent_credential_state(c) IN ('active', 'renew_only')
              ) THEN 'owner_credential_inactive'
            ELSE NULL
          END AS orphan_reason
        FROM schedules s
        LEFT JOIN execution_grants g ON g.id = s.execution_grant_id
        LEFT JOIN agent_principals p ON p.user_id = s.owner_user_id
        LEFT JOIN billing_accounts b ON b.id = g.billing_account_id
        WHERE 1 = 1
          ${cursorClause}
          ${enabledClause}
      ),
      classified AS (
        SELECT base.*, (base.orphan_reason IS NOT NULL) AS is_orphaned
        FROM base
      )
      SELECT * FROM classified base
      ${orphanFilterClause}
      ORDER BY base.created_at DESC, base.id DESC
      LIMIT ${limit + 1}
    `);

		const allRows = rowsOf(res);
		const hasMore = allRows.length > limit;
		const pageRows = hasMore ? allRows.slice(0, limit) : allRows;

		const items: AdminScheduleItem[] = pageRows.map((row) => ({
			id: String(row.id),
			ownerUserId: String(row.owner_user_id),
			agentSlug: strOrNull(row.agent_slug),
			ownerClass: String(row.owner_class) as AdminScheduleOwnerClass,
			graphId: String(row.graph_id),
			modelProviderKey: strOrNull(row.model_provider_key),
			modelId: strOrNull(row.model_id),
			cron: String(row.cron),
			timezone: String(row.timezone),
			enabled: row.enabled === true,
			pausedAt: isoOrNull(row.paused_at),
			pausedBy: strOrNull(row.paused_by),
			pausedReason: strOrNull(row.paused_reason),
			nextRunAt: isoOrNull(row.next_run_at),
			lastRunAt: isoOrNull(row.last_run_at),
			createdAt: isoOrNull(row.created_at) ?? new Date(0).toISOString(),
			updatedAt: isoOrNull(row.updated_at) ?? new Date(0).toISOString(),
			grantId: strOrNull(row.grant_id),
			grantExpiresAt: isoOrNull(row.grant_expires_at),
			grantRevokedAt: isoOrNull(row.grant_revoked_at),
			fundingState: (row.funding_state === "funded" ||
			row.funding_state === "depleted"
				? row.funding_state
				: "unknown") as AdminScheduleFundingState,
			isOrphaned: row.is_orphaned === true,
			orphanReason: strOrNull(row.orphan_reason),
			isSystem: row.is_system === true,
		}));

		const lastRow = pageRows[pageRows.length - 1];
		const last = items[items.length - 1];
		const cursorCreatedAt =
			lastRow && typeof lastRow.created_at_cursor === "string"
				? lastRow.created_at_cursor
				: last?.createdAt;
		const nextCursor =
			hasMore && last && cursorCreatedAt
				? encodeCursor({ createdAt: cursorCreatedAt, id: last.id })
				: null;

		return { items, nextCursor };
	}

	async pauseSchedule(input: {
		readonly scheduleId: string;
		readonly adminUserId: string;
		readonly reason: string;
	}): Promise<AdminSchedulePauseResponse> {
		if (!UUID_RE.test(input.scheduleId)) {
			throw new ScheduleNotFoundError(input.scheduleId);
		}

		const found = await this.db.execute(sql`
      SELECT id, owner_user_id, temporal_schedule_id
      FROM schedules
      WHERE id = ${input.scheduleId}::uuid
      LIMIT 1
    `);
		const row = rowsOf(found)[0];
		if (!row) {
			throw new ScheduleNotFoundError(input.scheduleId);
		}

		const ownerUserId = String(row.owner_user_id);
		const temporalScheduleId = strOrNull(row.temporal_schedule_id);
		if (
			ownerUserId === this.systemUserId ||
			temporalScheduleId?.startsWith("governance:")
		) {
			throw new SystemScheduleProtectedError(input.scheduleId);
		}

		// Reversible pause: pause Temporal handle FIRST (treating NotFound as temporalPaused: false;
		// Temporal outage throws 503 before mutating DB). Execution grant is intentionally preserved.
		let temporalPaused = true;
		try {
			await this.scheduleControl.pauseSchedule(input.scheduleId);
		} catch (error) {
			if (isScheduleControlNotFoundError(error)) {
				temporalPaused = false;
			} else {
				throw error;
			}
		}

		const pausedRow = await this.db.transaction(async (tx) => {
			const updated = await tx.execute(sql`
      UPDATE schedules
      SET enabled = false,
          next_run_at = NULL,
          paused_at = now(),
          paused_by = ${input.adminUserId},
          paused_reason = ${input.reason},
          updated_at = now()
      WHERE id = ${input.scheduleId}::uuid
        AND owner_user_id <> ${this.systemUserId}
        AND COALESCE(temporal_schedule_id, '') NOT LIKE 'governance:%'
      RETURNING id, paused_at, paused_reason
    `);
			const paused = rowsOf(updated)[0];
			if (!paused) {
				throw new ScheduleNotFoundError(input.scheduleId);
			}
			return paused;
		});
		const pausedAt = isoOrNull(pausedRow.paused_at) ?? new Date().toISOString();

		this.logger.info(
			{
				scheduleId: input.scheduleId,
				ownerUserId,
				adminUserId: input.adminUserId,
				temporalPaused,
			},
			"Admin paused schedule",
		);

		return {
			ok: true,
			scheduleId: input.scheduleId,
			pausedAt,
			pausedReason: input.reason,
			temporalPaused,
		};
	}
}
