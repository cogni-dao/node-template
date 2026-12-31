// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/scheduling/auto-pause`
 * Purpose: Best-effort deterministic auto-pause helper shared by internal grant validation and graph run endpoints (bug.0117).
 * Scope: Conditional DB auto-pause via `scheduleWorkerPort.pauseScheduleByGrantId`, Temporal pause (ignoring NotFound), and `schedule.grant.auto_paused` logging.
 * Invariants:
 *   - Callers invoke ONLY on terminal 403 denials — NEVER on transient 503 `statement_unavailable`.
 *   - `requireGrantInvalid: true` for grant expired/revoked; `false` for principal/payer denials.
 * Side-effects: IO (DB update, Temporal pauseSchedule, structured log)
 * Links: https://node-template.cognidao.org/knowledge/scheduled-run-grant-contract
 * @internal
 */

import { SYSTEM_ACTOR } from "@cogni/ids/system";
import type { ScheduleControlPort, ScheduleWorkerPort } from "@/ports/server";
import { isScheduleControlNotFoundError } from "@/ports/server";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

export interface AutoPauseDeps {
	readonly scheduleWorkerPort: Pick<
		ScheduleWorkerPort,
		"pauseScheduleByGrantId"
	>;
	readonly scheduleControl: Pick<ScheduleControlPort, "pauseSchedule">;
	readonly log: Parameters<typeof logEvent>[0] & {
		warn: (obj: Record<string, unknown>, msg: string) => void;
	};
	readonly reqId: string;
}

export async function tryAutoPauseScheduleByGrantId(
	deps: AutoPauseDeps,
	input: {
		readonly grantId: string;
		readonly reason: string;
		readonly requireGrantInvalid: boolean;
	},
): Promise<void> {
	try {
		const paused = await deps.scheduleWorkerPort.pauseScheduleByGrantId(
			SYSTEM_ACTOR,
			input.grantId,
			input.reason,
			{ requireGrantInvalid: input.requireGrantInvalid },
		);
		if (!paused?.paused) return;
		try {
			await deps.scheduleControl.pauseSchedule(paused.scheduleId);
		} catch (temporalErr) {
			if (!isScheduleControlNotFoundError(temporalErr)) {
				deps.log.warn(
					{
						grantId: input.grantId,
						scheduleId: paused.scheduleId,
						err: temporalErr,
					},
					"Best-effort Temporal pause failed after DB auto-pause",
				);
			}
		}
		logEvent(deps.log, EVENT_NAMES.SCHEDULE_GRANT_AUTO_PAUSED, {
			reqId: deps.reqId,
			grantId: input.grantId,
			scheduleId: paused.scheduleId,
			reason: input.reason,
		});
	} catch (pauseErr) {
		deps.log.warn(
			{ grantId: input.grantId, reason: input.reason, err: pauseErr },
			"Best-effort schedule auto-pause failed",
		);
	}
}
