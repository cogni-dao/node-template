// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	DrizzleScheduleAdminAdapter,
	DrizzleScheduleUserAdapter,
	DrizzleScheduleWorkerAdapter,
} from "@cogni/db-client";
import { toUserId } from "@cogni/ids";
import { SYSTEM_ACTOR } from "@cogni/ids/system";
import {
	ScheduleAdminPausedError,
	ScheduleNotFoundError,
	SystemScheduleProtectedError,
} from "@cogni/scheduler-core";
import { describe, expect, it, vi } from "vitest";

const USER_ID = toUserId("22222222-2222-4222-8222-222222222222");
const SYS_ID = "00000000-0000-4000-a000-000000000001";
const SCHED_ID = "11111111-1111-4111-8111-111111111111";
const GRANT_ID = "33333333-3333-4333-8333-333333333333";

function queryText(query: unknown): string {
	if (typeof query === "string") return query;
	if (
		typeof query === "object" &&
		query !== null &&
		"queryChunks" in query &&
		Array.isArray((query as { queryChunks: unknown[] }).queryChunks)
	) {
		return (query as { queryChunks: unknown[] }).queryChunks
			.map((c) =>
				typeof c === "string"
					? c
					: typeof c === "object" && c !== null && "value" in c
						? Array.isArray((c as { value: unknown }).value)
							? (c as { value: string[] }).value.join("")
							: String((c as { value: unknown }).value)
						: queryText(c),
			)
			.join(" ");
	}
	return "";
}

function makeTxMock(row: Record<string, unknown>, updatedSets: unknown[] = []) {
	return {
		execute: vi.fn(async () => []),
		insert: () => ({
			values: () => ({
				returning: async () => [row],
			}),
		}),
		select: () => ({
			from: () => ({
				leftJoin: () => ({
					where: () => ({
						limit: async () => [
							{
								schedule: row,
								grantExpiresAt: new Date("2027-01-10T00:00:00.000Z"),
							},
						],
					}),
				}),
			}),
		}),
		update: () => ({
			set: (values: unknown) => {
				updatedSets.push(values);
				return {
					where: () => ({
						returning: async () => [{ ...row, ...(values as object) }],
					}),
				};
			},
		}),
		delete: () => ({ where: async () => undefined }),
	};
}

describe("DrizzleScheduleUserAdapter lifecycle", () => {
	const baseRow = {
		id: SCHED_ID,
		ownerUserId: USER_ID,
		executionGrantId: GRANT_ID,
		graphId: "langgraph:cogni",
		input: { modelRef: { providerKey: "platform", modelId: "paid" } },
		cron: "0 * * * *",
		timezone: "UTC",
		enabled: false,
		pausedAt: new Date("2026-12-30T00:00:00.000Z"),
		pausedBy: null as string | null,
		pausedReason: "grant_expired" as string | null,
		nextRunAt: null,
		lastRunAt: null,
		createdAt: new Date("2026-12-01T00:00:00.000Z"),
		updatedAt: new Date("2026-12-30T00:00:00.000Z"),
	};

	it("enforces mandatory <=30d grant expiry and invokes admissionHook on create", async () => {
		const tx = makeTxMock({
			...baseRow,
			enabled: true,
			pausedAt: null,
			pausedReason: null,
		});
		const db = {
			transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
		};
		const createGrant = vi.fn(
			async (input: { expiresAt?: Date; billingAccountId: string }) => ({
				id: GRANT_ID,
				userId: USER_ID,
				billingAccountId: input.billingAccountId,
				scopes: ["graph:execute:langgraph:cogni"],
				expiresAt: input.expiresAt ?? null,
				revokedAt: null,
				createdAt: new Date(),
			}),
		);
		const beforeCreate = vi.fn(async () => ({ billingAccountId: "org-ba-9" }));
		const adapter = new DrizzleScheduleUserAdapter(
			db as never,
			{
				createSchedule: vi.fn(),
				resumeSchedule: vi.fn(),
				pauseSchedule: vi.fn(),
				deleteSchedule: vi.fn(),
			} as never,
			{
				createGrant,
				deleteGrant: vi.fn(),
				revokeGrant: vi.fn(),
				renewGrant: vi.fn(),
				ensureGrant: vi.fn(),
			} as never,
			undefined,
			{ beforeCreate },
		);

		const spec = await adapter.createSchedule(USER_ID, "own-ba", {
			nodeId: "node-1",
			graphId: "langgraph:cogni",
			input: baseRow.input,
			cron: "0 * * * *",
			timezone: "UTC",
			billTo: "org-ba-9",
			grantTtlDays: 14,
		});
		expect(beforeCreate).toHaveBeenCalledWith(
			expect.objectContaining({ billTo: "org-ba-9" }),
		);
		const call = createGrant.mock.calls[0]?.[0];
		expect(call?.billingAccountId).toBe("org-ba-9");
		expect(call?.expiresAt).toBeInstanceOf(Date);
		expect(spec.grantExpiresAt).toBeInstanceOf(Date);
	});

	it("blocks owner resume/renew when admin-paused while allowing config edits without resuming", async () => {
		const updatedSets: unknown[] = [];
		const tx = makeTxMock(
			{ ...baseRow, pausedBy: "admin-1", pausedReason: "abuse" },
			updatedSets,
		);
		const db = {
			transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
		};
		const renewGrant = vi.fn();
		const resumeSchedule = vi.fn();
		const adapter = new DrizzleScheduleUserAdapter(
			db as never,
			{
				createSchedule: vi.fn(),
				resumeSchedule,
				pauseSchedule: vi.fn(),
				deleteSchedule: vi.fn(),
			} as never,
			{
				createGrant: vi.fn(),
				deleteGrant: vi.fn(),
				revokeGrant: vi.fn(),
				renewGrant,
				ensureGrant: vi.fn(),
			} as never,
		);

		await expect(
			adapter.updateSchedule(USER_ID, SCHED_ID, { enabled: true }),
		).rejects.toBeInstanceOf(ScheduleAdminPausedError);
		await expect(
			adapter.updateSchedule(USER_ID, SCHED_ID, { renewGrant: true }),
		).rejects.toBeInstanceOf(ScheduleAdminPausedError);
		expect(renewGrant).not.toHaveBeenCalled();
		expect(resumeSchedule).not.toHaveBeenCalled();

		const edited = await adapter.updateSchedule(USER_ID, SCHED_ID, {
			cron: "30 * * * *",
		});
		expect(edited.enabled).toBe(false);
		expect(renewGrant).not.toHaveBeenCalled();
		expect(resumeSchedule).not.toHaveBeenCalled();
	});

	it("renews grant, resumes Temporal unconditionally, and rolls back pause columns on Temporal failure", async () => {
		const updatedSets: Record<string, unknown>[] = [];
		const tx = makeTxMock(baseRow, updatedSets);
		const db = {
			transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
		};
		const renewGrant = vi.fn(async (_u, _g, expiresAt: Date) => ({
			id: GRANT_ID,
			userId: USER_ID,
			billingAccountId: "ba-1",
			scopes: [],
			expiresAt,
			revokedAt: null,
			createdAt: new Date(),
		}));
		const resumeSchedule = vi
			.fn()
			.mockRejectedValueOnce(new Error("temporal down"));
		const adapter = new DrizzleScheduleUserAdapter(
			db as never,
			{
				createSchedule: vi.fn(),
				resumeSchedule,
				pauseSchedule: vi.fn(),
				deleteSchedule: vi.fn(),
			} as never,
			{
				createGrant: vi.fn(),
				deleteGrant: vi.fn(),
				revokeGrant: vi.fn(),
				renewGrant,
				ensureGrant: vi.fn(),
			} as never,
		);

		await expect(
			adapter.updateSchedule(USER_ID, SCHED_ID, { enabled: true }),
		).rejects.toThrow("temporal down");
		expect(renewGrant).toHaveBeenCalledOnce();
		expect(updatedSets[0]).toMatchObject({
			enabled: true,
			pausedAt: null,
			pausedReason: null,
		});
		expect(updatedSets[1]).toMatchObject({
			enabled: false,
			pausedAt: baseRow.pausedAt,
			pausedBy: null,
			pausedReason: "grant_expired",
		});
	});

	it("validates cron before renewing grant and rejects concurrent admin pause on resume", async () => {
		const renewGrant = vi.fn(async (_u, _g, expiresAt: Date) => ({
			id: GRANT_ID,
			userId: USER_ID,
			billingAccountId: "ba-1",
			scopes: [],
			expiresAt,
			revokedAt: null,
			createdAt: new Date(),
		}));
		const txInvalid = makeTxMock(baseRow);
		const adapterInvalid = new DrizzleScheduleUserAdapter(
			{
				transaction: async (fn: (t: unknown) => Promise<unknown>) =>
					fn(txInvalid),
			} as never,
			{
				createSchedule: vi.fn(),
				resumeSchedule: vi.fn(),
				pauseSchedule: vi.fn(),
				deleteSchedule: vi.fn(),
			} as never,
			{
				createGrant: vi.fn(),
				deleteGrant: vi.fn(),
				revokeGrant: vi.fn(),
				renewGrant,
				ensureGrant: vi.fn(),
			} as never,
		);
		await expect(
			adapterInvalid.updateSchedule(USER_ID, SCHED_ID, {
				enabled: true,
				cron: "not a cron",
			}),
		).rejects.toThrow();
		expect(renewGrant).not.toHaveBeenCalled();

		// Simulate concurrent admin pause: UPDATE ... WHERE paused_by IS NULL returns 0 rows, re-read shows pausedBy.
		let reads = 0;
		const txRace = {
			execute: vi.fn(async () => []),
			select: () => ({
				from: () => ({
					leftJoin: () => ({
						where: () => ({
							limit: async () => {
								reads += 1;
								return [
									{
										schedule:
											reads === 1
												? baseRow
												: {
														...baseRow,
														pausedBy: "admin-1",
														pausedReason: "abuse",
													},
										grantExpiresAt: new Date("2027-01-10T00:00:00.000Z"),
									},
								];
							},
						}),
					}),
				}),
			}),
			update: () => ({
				set: () => ({
					where: () => ({
						returning: async () => [],
					}),
				}),
			}),
		};
		const resumeSchedule = vi.fn();
		const adapterRace = new DrizzleScheduleUserAdapter(
			{
				transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(txRace),
			} as never,
			{
				createSchedule: vi.fn(),
				resumeSchedule,
				pauseSchedule: vi.fn(),
				deleteSchedule: vi.fn(),
			} as never,
			{
				createGrant: vi.fn(),
				deleteGrant: vi.fn(),
				revokeGrant: vi.fn(),
				renewGrant,
				ensureGrant: vi.fn(),
			} as never,
		);
		await expect(
			adapterRace.updateSchedule(USER_ID, SCHED_ID, { enabled: true }),
		).rejects.toBeInstanceOf(ScheduleAdminPausedError);
		expect(resumeSchedule).not.toHaveBeenCalled();
	});
});

describe("DrizzleScheduleWorkerAdapter and DrizzleScheduleAdminAdapter SQL boundaries", () => {
	it("guards auto-pause SQL with enabled, temporal_schedule_id IS NULL, non-system, and grant invalidity", async () => {
		const captured: string[] = [];
		const tx = {
			execute: vi.fn(async (q: unknown) => {
				captured.push(queryText(q));
				return [{ id: SCHED_ID }];
			}),
		};
		const db = {
			transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
		};
		const worker = new DrizzleScheduleWorkerAdapter(
			db as never,
			undefined,
			SYS_ID,
		);
		const res = await worker.pauseScheduleByGrantId(
			SYSTEM_ACTOR,
			GRANT_ID,
			"grant_expired",
			{
				requireGrantInvalid: true,
			},
		);
		expect(res).toEqual({ scheduleId: SCHED_ID, paused: true });
		const sqlStr = captured.join(" ");
		expect(sqlStr).toContain("enabled = true");
		expect(sqlStr).toContain("temporal_schedule_id IS NULL");
		expect(sqlStr).toContain("owner_user_id <>");
		expect(sqlStr).toContain("EXISTS");
	});

	it("never selects s.input in admin listing SQL and protects cogni_system and governance:* on pause", async () => {
		const queries: string[] = [];
		const db = {
			execute: vi.fn(async (q: unknown) => {
				const text = queryText(q);
				queries.push(text);
				if (text.includes("to_regclass")) return [{ present: false }];
				return [];
			}),
		};
		const deleteSchedule = vi.fn().mockResolvedValue(undefined);
		const admin = new DrizzleScheduleAdminAdapter(
			db as never,
			{ deleteSchedule } as never,
			undefined,
			SYS_ID,
		);
		await admin.listSchedules({ limit: 10 });
		const listSql = queries.find((q) => q.includes("FROM schedules")) ?? "";
		expect(listSql).not.toMatch(/SELECT\s+\*\s+FROM\s+schedules/i);
		expect(listSql).not.toMatch(/s\.input\s*,/);
		expect(listSql).toContain(
			"jsonb_typeof(s.input->'modelRef'->'providerKey') = 'string'",
		);
		expect(listSql).toContain(
			"jsonb_typeof(s.input->'modelRef'->'modelId') = 'string'",
		);
		expect(listSql).toContain("s.input->'modelRef'->>'providerKey'");
		expect(listSql).toContain("s.input->'modelRef'->>'modelId'");
		expect(listSql).toContain("s.created_at::text AS created_at_cursor");

		// Microsecond precision in cursor must not be truncated to ms.
		const microCursor = "2026-12-30 12:34:56.123456+00";
		const pagedQueries: string[] = [];
		const pagedDb = {
			execute: vi.fn(async (q: unknown) => {
				const text = queryText(q);
				pagedQueries.push(text);
				if (text.includes("to_regclass")) return [{ present: false }];
				return [
					{
						id: SCHED_ID,
						owner_user_id: USER_ID,
						owner_name: "u",
						owner_class: "external",
						graph_id: "g",
						model_provider_key: "platform",
						model_id: "paid",
						cron: "* * * * *",
						timezone: "UTC",
						enabled: true,
						paused_at: null,
						paused_by: null,
						paused_reason: null,
						next_run_at: null,
						last_run_at: null,
						created_at: new Date("2026-12-30T12:34:56.123Z"),
						created_at_cursor: microCursor,
						updated_at: new Date("2026-12-30T12:34:56.123Z"),
						grant_id: GRANT_ID,
						grant_expires_at: null,
						grant_revoked_at: null,
						billing_account_id: null,
						balance_credits: null,
						is_system: false,
						is_orphaned: false,
						orphan_reason: null,
					},
					{
						id: "44444444-4444-4444-8444-444444444444",
						owner_user_id: USER_ID,
						owner_name: "u",
						owner_class: "external",
						graph_id: "g",
						model_provider_key: "platform",
						model_id: "paid",
						cron: "* * * * *",
						timezone: "UTC",
						enabled: true,
						paused_at: null,
						paused_by: null,
						paused_reason: null,
						next_run_at: null,
						last_run_at: null,
						created_at: new Date("2026-12-30T12:34:56.123Z"),
						created_at_cursor: "2026-12-30 12:34:56.123400+00",
						updated_at: new Date("2026-12-30T12:34:56.123Z"),
						grant_id: GRANT_ID,
						grant_expires_at: null,
						grant_revoked_at: null,
						billing_account_id: null,
						balance_credits: null,
						is_system: false,
						is_orphaned: false,
						orphan_reason: null,
					},
				];
			}),
		};
		const pagedAdmin = new DrizzleScheduleAdminAdapter(
			pagedDb as never,
			{ deleteSchedule } as never,
			undefined,
			SYS_ID,
		);
		const page1 = await pagedAdmin.listSchedules({ limit: 1 });
		expect(page1.nextCursor).toBeTruthy();
		const decoded = JSON.parse(
			Buffer.from(page1.nextCursor as string, "base64url").toString("utf8"),
		) as { createdAt: string; id: string };
		expect(decoded.createdAt).toBe(microCursor);
		expect(decoded.id).toBe(SCHED_ID);

		// Concurrent delete during admin pause throws ScheduleNotFoundError atomically inside tx.
		const txQueries: string[] = [];
		const vanishDb = {
			execute: vi.fn(async () => [
				{
					id: SCHED_ID,
					owner_user_id: USER_ID,
					execution_grant_id: GRANT_ID,
					temporal_schedule_id: null,
				},
			]),
			transaction: async (
				fn: (tx: {
					execute: (q: unknown) => Promise<unknown[]>;
				}) => Promise<unknown>,
			) =>
				fn({
					execute: vi.fn(async (q: unknown) => {
						txQueries.push(queryText(q));
						return [];
					}),
				}),
		};
		const vanishAdmin = new DrizzleScheduleAdminAdapter(
			vanishDb as never,
			{ deleteSchedule } as never,
			undefined,
			SYS_ID,
		);
		await expect(
			vanishAdmin.pauseSchedule({
				scheduleId: SCHED_ID,
				adminUserId: "admin-1",
				reason: "stop",
			}),
		).rejects.toBeInstanceOf(ScheduleNotFoundError);
		expect(txQueries[0]).toContain("owner_user_id <>");
		expect(txQueries[0]).toContain("NOT LIKE 'governance:%'");

		const protectedDb = {
			execute: vi.fn(async () => [
				{
					id: SCHED_ID,
					owner_user_id: SYS_ID,
					execution_grant_id: GRANT_ID,
					temporal_schedule_id: null,
				},
			]),
		};
		const protectedDeleteSchedule = vi.fn().mockResolvedValue(undefined);
		const protectedAdmin = new DrizzleScheduleAdminAdapter(
			protectedDb as never,
			{ deleteSchedule: protectedDeleteSchedule } as never,
			undefined,
			SYS_ID,
		);
		await expect(
			protectedAdmin.pauseSchedule({
				scheduleId: SCHED_ID,
				adminUserId: "admin-1",
				reason: "stop",
			}),
		).rejects.toBeInstanceOf(SystemScheduleProtectedError);

		const govDb = {
			execute: vi.fn(async () => [
				{
					id: SCHED_ID,
					owner_user_id: USER_ID,
					execution_grant_id: GRANT_ID,
					temporal_schedule_id: "governance:community",
				},
			]),
		};
		const govAdmin = new DrizzleScheduleAdminAdapter(
			govDb as never,
			{ deleteSchedule: protectedDeleteSchedule } as never,
			undefined,
			SYS_ID,
		);
		await expect(
			govAdmin.pauseSchedule({
				scheduleId: SCHED_ID,
				adminUserId: "admin-1",
				reason: "stop",
			}),
		).rejects.toBeInstanceOf(SystemScheduleProtectedError);
		expect(protectedDeleteSchedule).not.toHaveBeenCalled();
	});
});
