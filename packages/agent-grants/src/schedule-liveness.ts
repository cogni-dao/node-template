// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants` (schedule liveness)
 * Purpose: Execution-time principal liveness check for non-system scheduled grants.
 * Scope: Raw SQL over a BYPASSRLS `SqlTag`. Enforces active `agent_stops` (when the table exists),
 *   expiry-aware `schedule:manage` node roles for external agents, and confirmed `v2` credential continuity.
 * Invariants:
 *   - FAIL_CLOSED_ON_WRONG_ROLE: verifies `rolbypassrls OR rolsuper` (cached on success only) before reading `agent_credentials`.
 *   - NO_DEAD_GRANT_TOGGLES: revoking or expiring `schedule:manage` stops external agent schedules immediately.
 *   - Do not reuse `hasLiveRole`, which ignores `expires_at`.
 *   - Only `agent_stops` existence is probed via `to_regclass`; real DB errors always throw.
 * Side-effects: IO
 * Links: https://node-template.cognidao.org/knowledge/scheduled-run-grant-contract
 * @public
 */

import type { SqlTag } from "./postgres";
import { classifyPrincipal, type PrincipalClass } from "./principals";

export type ScheduleLivenessDenialCode = "grant_revoked" | "grant_expired";

export type ScheduleLivenessDenialReason =
	| "principal_stopped"
	| "schedule_role_revoked"
	| "owner_credential_inactive";

export type SchedulePrincipalLivenessResult =
	| { readonly live: true; readonly principalClass: PrincipalClass }
	| {
			readonly live: false;
			readonly code: ScheduleLivenessDenialCode;
			readonly reason: ScheduleLivenessDenialReason;
			readonly principalClass: PrincipalClass;
	  };

const bypassVerifiedClients = new WeakMap<SqlTag, Promise<void>>();
const agentStopsPresentClients = new WeakMap<SqlTag, true>();

async function assertBypassRls(sql: SqlTag): Promise<void> {
	let verified = bypassVerifiedClients.get(sql);
	if (!verified) {
		verified = (async () => {
			const rows = await sql`
        SELECT (rolbypassrls OR rolsuper) AS bypass
        FROM pg_roles
        WHERE rolname = current_user`;
			if (rows[0]?.bypass !== true) {
				throw new Error("schedule liveness check role lacks BYPASSRLS");
			}
		})().catch((error) => {
			bypassVerifiedClients.delete(sql);
			throw error;
		});
		bypassVerifiedClients.set(sql, verified);
	}
	await verified;
}

async function hasAgentStopsTable(sql: SqlTag): Promise<boolean> {
	if (agentStopsPresentClients.get(sql) === true) return true;
	const rows = await sql`
    SELECT to_regclass('public.agent_stops') IS NOT NULL AS present`;
	const present = rows[0]?.present === true;
	if (present) agentStopsPresentClients.set(sql, true);
	return present;
}

/**
 * Verify that the owner of a non-system scheduled execution grant is still live.
 * - `system` and `human` principals pass directly.
 * - `internal` and `external` agents fail closed when an active `agent_stops` row exists.
 * - `external` agents also require a live, unexpired `schedule:manage` node grant and,
 *   once they have confirmed any `v2` credential, at least one `active` or `renew_only` row.
 */
export async function checkSchedulePrincipalLiveness(
	sql: SqlTag,
	input: { readonly userId: string; readonly systemUserIds: readonly string[] },
): Promise<SchedulePrincipalLivenessResult> {
	const principalClass = await classifyPrincipal(
		sql,
		input.userId,
		input.systemUserIds,
	);

	if (principalClass === "system" || principalClass === "human") {
		return { live: true, principalClass };
	}

	let hasStops = false;
	if (principalClass === "internal" || principalClass === "external") {
		await assertBypassRls(sql);

		hasStops = await hasAgentStopsTable(sql);
		if (hasStops) {
			const stopRows = await sql`
        SELECT 1 AS stopped
        FROM agent_stops
        WHERE user_id = ${input.userId}
          AND lifted_at IS NULL
        LIMIT 1`;
			if (stopRows.length > 0) {
				return {
					live: false,
					code: "grant_revoked",
					reason: "principal_stopped",
					principalClass,
				};
			}
		}
	}

	if (principalClass === "external") {
		const roleRows = await sql`
      SELECT 1 AS ok
      FROM agent_roles
      WHERE principal_user_id = ${input.userId}
        AND resource = 'node'
        AND scope = 'schedule:manage'
        AND approved_by IS NOT NULL
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > now())
      LIMIT 1`;
		if (roleRows.length === 0) {
			return {
				live: false,
				code: "grant_revoked",
				reason: "schedule_role_revoked",
				principalClass,
			};
		}

		// NO_V1_REVIVAL (PR #603 parity): any confirmed credential OR any agent_stops row (even lifted)
		// means legacy v1 keys are permanently superseded unless a live v2 credential exists.
		const credRows = hasStops
			? await sql`
      SELECT
        (
          EXISTS (
            SELECT 1 FROM agent_credentials
            WHERE user_id = ${input.userId} AND confirmed_at IS NOT NULL
          )
          OR EXISTS (
            SELECT 1 FROM agent_stops
            WHERE user_id = ${input.userId}
          )
        ) AS ever_confirmed,
        EXISTS (
          SELECT 1 FROM agent_credentials c
          WHERE c.user_id = ${input.userId}
            AND agent_credential_state(c) IN ('active', 'renew_only')
        ) AS has_live`
			: await sql`
      SELECT
        EXISTS (
          SELECT 1 FROM agent_credentials
          WHERE user_id = ${input.userId} AND confirmed_at IS NOT NULL
        ) AS ever_confirmed,
        EXISTS (
          SELECT 1 FROM agent_credentials c
          WHERE c.user_id = ${input.userId}
            AND agent_credential_state(c) IN ('active', 'renew_only')
        ) AS has_live`;
		const everConfirmed = credRows[0]?.ever_confirmed === true;
		const hasLive = credRows[0]?.has_live === true;
		if (everConfirmed && !hasLive) {
			return {
				live: false,
				code: "grant_expired",
				reason: "owner_credential_inactive",
				principalClass,
			};
		}
	}

	return { live: true, principalClass };
}
