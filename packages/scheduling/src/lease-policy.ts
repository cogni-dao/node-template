// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/scheduling/lease-policy`
 * Purpose: Finite lease policy and terminal denial reason constants for schedule execution grants.
 * Scope: Pure policy helpers — no database or framework imports.
 * Invariants:
 *   - Every non-system schedule execution grant expires in at most 30 days.
 *   - Only terminal grant/principal/payer denials trigger automatic schedule pause.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/scheduled-run-grant-contract
 * @public
 */

export const SCHEDULE_GRANT_DEFAULT_TTL_DAYS = 30;
export const SCHEDULE_GRANT_MAX_TTL_DAYS = 30;
export const SCHEDULE_GRANT_MAX_TTL_MS =
	SCHEDULE_GRANT_MAX_TTL_DAYS * 24 * 60 * 60 * 1000;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const TERMINAL_SCHEDULE_GRANT_REASONS = [
	"grant_expired",
	"grant_revoked",
	"principal_stopped",
	"schedule_role_revoked",
	"owner_credential_inactive",
	"org_suspended",
	"org_disconnected",
	"bill_to_not_allowed",
] as const;

export type TerminalScheduleGrantReason =
	(typeof TERMINAL_SCHEDULE_GRANT_REASONS)[number];

/** Compute a finite expiry timestamp (1..30 days from `now`). */
export function computeScheduleGrantExpiry(input?: {
	now?: Date;
	ttlDays?: number;
}): Date {
	const now = input?.now ?? new Date();
	const ttlDays = input?.ttlDays ?? SCHEDULE_GRANT_DEFAULT_TTL_DAYS;
	if (
		!Number.isInteger(ttlDays) ||
		ttlDays < 1 ||
		ttlDays > SCHEDULE_GRANT_MAX_TTL_DAYS
	) {
		throw new RangeError(
			`Schedule grant ttlDays must be an integer between 1 and ${SCHEDULE_GRANT_MAX_TTL_DAYS}`,
		);
	}
	return new Date(now.getTime() + ttlDays * MS_PER_DAY);
}
