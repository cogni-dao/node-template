// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	formatGrantLease,
	formatPauseReason,
} from "@/app/(app)/schedules/presentation";

describe("schedule presentation helpers", () => {
	it("maps known machine pause reasons to plain English and prefixes operator notes", () => {
		expect(formatPauseReason("grant_expired")).toContain("renew for 30 days");
		expect(formatPauseReason("grant_revoked")).toContain("Delete and recreate");
		expect(formatPauseReason("insufficient_credits")).toContain("Add credits");
		expect(formatPauseReason("free_tier_not_eligible")).toContain(
			"paid or connected BYO model",
		);
		expect(formatPauseReason("invalid_schedule_input")).toContain(
			"Update the model",
		);
		expect(formatPauseReason("owner_credential_inactive")).toContain(
			"active key",
		);
		expect(formatPauseReason("runaway cron", true)).toBe(
			"Paused by operator: runaway cron",
		);
		expect(formatPauseReason(null, true)).toBe("Paused by operator.");
		expect(formatPauseReason(null, false)).toBeNull();
	});

	it("formats grant lease countdown and renewal visibility", () => {
		const now = new Date("2026-12-30T00:00:00.000Z");
		expect(formatGrantLease(null, now)).toBeNull();
		expect(formatGrantLease("not-a-date", now)).toBeNull();
		expect(formatGrantLease("2026-12-29T23:59:59.000Z", now)).toEqual({
			label: "Lease expired",
			tone: "expired",
			showRenew: true,
		});
		expect(formatGrantLease("2026-12-30T12:00:00.000Z", now)).toEqual({
			label: "Lease ends in 1d",
			tone: "warning",
			showRenew: true,
		});
		expect(formatGrantLease("2027-01-05T00:00:00.000Z", now)).toEqual({
			label: "Lease ends in 6d",
			tone: "warning",
			showRenew: true,
		});
		expect(formatGrantLease("2027-01-25T00:00:00.000Z", now)).toEqual({
			label: "Lease 26d left",
			tone: "normal",
			showRenew: false,
		});
	});
});
