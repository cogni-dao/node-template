// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/scheduling/resume-liveness`
 * Purpose: Enforce principal liveness on schedule resume and grant renewal (bug.0117).
 * Scope: Thin guard called by `beforeResume` before any DB grant read, lease renewal, or Temporal unpause.
 * Invariants:
 *   - Fails closed for stopped principals, missing/expired `schedule:manage`, or inactive `v2` credentials.
 *   - Passes `system` and `human` principals through unchanged via `checkSchedulePrincipalLiveness`.
 * Side-effects: IO (delegates to injected `checkSchedulePrincipalLiveness`)
 * Links: https://node-template.cognidao.org/knowledge/scheduled-run-grant-contract
 * @internal
 */

import { SchedulePrincipalNotLiveError } from "@/ports/server";

export interface ScheduleResumeLivenessResult {
	readonly live: boolean;
	readonly code?: "grant_revoked" | "grant_expired";
	readonly reason?: string;
}

export async function assertScheduleResumeLiveness(
	checkLiveness: (userId: string) => Promise<
		| { readonly live: true }
		| {
				readonly live: false;
				readonly code: "grant_revoked" | "grant_expired";
				readonly reason: string;
		  }
	>,
	input: { readonly callerUserId: string; readonly scheduleId: string },
): Promise<void> {
	const liveness = await checkLiveness(input.callerUserId);
	if (!liveness.live) {
		throw new SchedulePrincipalNotLiveError(
			input.scheduleId,
			liveness.code,
			liveness.reason,
		);
	}
}
