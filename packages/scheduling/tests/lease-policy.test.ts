// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	AdminScheduleItemSchema,
	AdminSchedulePauseInputSchema,
	AdminSchedulesListQuerySchema,
	computeScheduleGrantExpiry,
	SCHEDULE_GRANT_DEFAULT_TTL_DAYS,
	SCHEDULE_GRANT_MAX_TTL_DAYS,
	SCHEDULE_GRANT_MAX_TTL_MS,
	ScheduleCreateInputSchema,
	ScheduleResponseSchema,
	ScheduleUpdateInputSchema,
} from "../src/index.js";

describe("schedule lease policy", () => {
	const now = new Date("2026-12-30T00:00:00.000Z");

	it("defaults to 30 days and caps at 30 days", () => {
		expect(SCHEDULE_GRANT_DEFAULT_TTL_DAYS).toBe(30);
		expect(SCHEDULE_GRANT_MAX_TTL_DAYS).toBe(30);
		expect(computeScheduleGrantExpiry({ now }).getTime() - now.getTime()).toBe(
			SCHEDULE_GRANT_MAX_TTL_MS,
		);
		expect(computeScheduleGrantExpiry({ now, ttlDays: 7 }).toISOString()).toBe(
			"2027-01-06T00:00:00.000Z",
		);
	});

	it("rejects out-of-range or non-integer ttlDays", () => {
		expect(() => computeScheduleGrantExpiry({ now, ttlDays: 0 })).toThrow(
			RangeError,
		);
		expect(() => computeScheduleGrantExpiry({ now, ttlDays: 31 })).toThrow(
			RangeError,
		);
		expect(() => computeScheduleGrantExpiry({ now, ttlDays: 1.5 })).toThrow(
			RangeError,
		);
	});
});

describe("admin schedule metadata contracts", () => {
	const validItem = {
		id: "11111111-1111-4111-8111-111111111111",
		ownerUserId: "22222222-2222-4222-8222-222222222222",
		agentSlug: "agent-a",
		ownerClass: "external" as const,
		graphId: "langgraph:cogni",
		modelProviderKey: "platform",
		modelId: "openai/gpt-4o-mini",
		cron: "0 * * * *",
		timezone: "UTC",
		enabled: true,
		pausedAt: null,
		pausedBy: null,
		pausedReason: null,
		nextRunAt: null,
		lastRunAt: null,
		createdAt: "2026-12-30T00:00:00.000Z",
		updatedAt: "2026-12-30T00:00:00.000Z",
		grantId: "33333333-3333-4333-8333-333333333333",
		grantExpiresAt: "2027-01-29T00:00:00.000Z",
		grantRevokedAt: null,
		fundingState: "funded" as const,
		isOrphaned: false,
		orphanReason: null,
		isSystem: false,
	};

	it("strictly forbids tenant content, human PII, and exact financial fields", () => {
		expect(AdminScheduleItemSchema.safeParse(validItem).success).toBe(true);
		for (const forbidden of [
			"input",
			"messages",
			"prompt",
			"transcript",
			"ownerName",
			"email",
			"walletAddress",
			"billingAccountId",
			"balanceCredits",
		]) {
			expect(
				AdminScheduleItemSchema.safeParse({
					...validItem,
					[forbidden]: "secret",
				}).success,
			).toBe(false);
		}
	});

	it("bounds list query limit to 1..100 and requires trimmed pause reason", () => {
		expect(AdminSchedulesListQuerySchema.parse({}).limit).toBe(50);
		expect(
			AdminSchedulesListQuerySchema.safeParse({ limit: 101 }).success,
		).toBe(false);
		expect(
			AdminSchedulePauseInputSchema.safeParse({ reason: "   " }).success,
		).toBe(false);
		expect(
			AdminSchedulePauseInputSchema.parse({ reason: "  runaway cron  " })
				.reason,
		).toBe("runaway cron");
	});

	it("accepts additive billTo, grantTtlDays, renewGrant, and pause metadata fields", () => {
		expect(
			ScheduleCreateInputSchema.safeParse({
				graphId: "langgraph:cogni",
				input: {},
				cron: "0 * * * *",
				timezone: "UTC",
				billTo: "org-ba-1",
				grantTtlDays: 14,
			}).success,
		).toBe(true);
		expect(
			ScheduleCreateInputSchema.safeParse({
				graphId: "langgraph:cogni",
				input: {},
				cron: "0 * * * *",
				timezone: "UTC",
				grantTtlDays: 31,
			}).success,
		).toBe(false);
		expect(
			ScheduleUpdateInputSchema.safeParse({
				renewGrant: true,
				grantTtlDays: 30,
			}).success,
		).toBe(true);
		expect(
			ScheduleResponseSchema.safeParse({
				id: "11111111-1111-4111-8111-111111111111",
				graphId: "langgraph:cogni",
				input: {},
				cron: "0 * * * *",
				timezone: "UTC",
				enabled: false,
				pausedAt: "2026-12-30T00:00:00.000Z",
				pausedReason: "abuse",
				adminPaused: true,
				grantExpiresAt: "2027-01-29T00:00:00.000Z",
				nextRunAt: null,
				lastRunAt: null,
				createdAt: "2026-12-30T00:00:00.000Z",
				updatedAt: "2026-12-30T00:00:00.000Z",
			}).success,
		).toBe(true);
	});
});
