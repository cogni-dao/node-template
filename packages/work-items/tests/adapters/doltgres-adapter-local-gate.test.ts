// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
	createDoltLocalWriteGate,
	DoltgresWorkItemAdapter,
	LOCK_WAIT_MS,
	RESERVE_TIMEOUT_MS,
	WorkItemsBusyError,
} from "../../src/adapters/doltgres/index.js";

function fakePool(opts: { lock?: boolean } = {}) {
	const reserved = {
		unsafe: vi.fn(async (query: string) => {
			if (query.includes("current_database()"))
				return [{ dolt_writer_database: "knowledge_poly" }];
			if (query.includes("pg_try_advisory_lock"))
				return [{ pg_try_advisory_lock: opts.lock ?? true }];
			if (query.includes("pg_advisory_unlock"))
				return [{ pg_advisory_unlock: true }];
			if (query.includes("dolt.status")) return [];
			if (query.includes("active_branch()")) return [{ branch_name: "main" }];
			if (query.includes("dolt.merge_status")) return [{ is_merging: false }];
			return [];
		}),
		release: vi.fn(),
	};
	return {
		unsafe: vi.fn(async () => []),
		reserve: vi.fn(async () => reserved),
		end: vi.fn(async () => undefined),
	} as unknown as Sql;
}

describe("DoltgresWorkItemAdapter localWriteGate and lock diagnostics", () => {
	it("exports 30s LOCK_WAIT_MS and 10s RESERVE_TIMEOUT_MS defaults", () => {
		expect(LOCK_WAIT_MS).toBe(30_000);
		expect(RESERVE_TIMEOUT_MS).toBe(10_000);
	});

	it("waits on shared localWriteGate before reserving and releases cleanly on error/timeout", async () => {
		const gate = createDoltLocalWriteGate();
		const writer = fakePool({ lock: true });
		const reader = {
			options: { max: 1 },
			unsafe: vi.fn(async () => []),
		} as unknown as Sql;
		const warn = vi.fn();
		const adapter = new DoltgresWorkItemAdapter(writer, {
			readClient: reader,
			writerLockProtocol: "database",
			localWriteGate: gate,
			lockWaitMs: 60,
			logger: { info: vi.fn(), warn, error: vi.fn() },
		});

		const releaseHolder = await gate.acquire(100);
		const err = await adapter
			.create(
				{ type: "task", title: "blocked by sibling writer" },
				{ actor: "agent:test" },
			)
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(WorkItemsBusyError);
		expect(err).toMatchObject({ reason: "lock_contended" });
		expect(writer.reserve).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				stage: "lock.acquire",
				reason: "lock_contended",
				source: "local_write_gate",
				lockWaitMs: 60,
				protocol: "database",
				discardSession: false,
			}),
			expect.any(String),
		);
		releaseHolder();

		// Gate is usable again immediately after holder releases.
		const nextRelease = await gate.acquire(50);
		nextRelease();
	});

	it("logs structured warn fields when advisory lock is contended", async () => {
		const writer = fakePool({ lock: false });
		const reader = {
			options: { max: 1 },
			unsafe: vi.fn(async () => []),
		} as unknown as Sql;
		const warn = vi.fn();
		const adapter = new DoltgresWorkItemAdapter(writer, {
			readClient: reader,
			writerLockProtocol: "database",
			lockWaitMs: 0,
			logger: { info: vi.fn(), warn, error: vi.fn() },
		});

		await expect(
			adapter.create(
				{ type: "task", title: "contended lock" },
				{ actor: "agent:test" },
			),
		).rejects.toMatchObject({
			name: "WorkItemsBusyError",
			reason: "lock_contended",
		});
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				stage: "lock.acquire",
				reason: "lock_contended",
				lockWaitMs: 0,
				protocol: "database",
				discardSession: false,
				attempts: 1,
			}),
			expect.any(String),
		);
	});

	it("handles cross-bundle gate timeout errors structurally instead of relying on instanceof", async () => {
		class ForeignGateTimeout extends Error {
			readonly code = "local_write_gate_timeout" as const;
		}
		const writer = fakePool({ lock: true });
		const reader = {
			options: { max: 1 },
			unsafe: vi.fn(async () => []),
		} as unknown as Sql;
		const warn = vi.fn();
		const adapter = new DoltgresWorkItemAdapter(writer, {
			readClient: reader,
			writerLockProtocol: "database",
			lockWaitMs: 25,
			logger: { info: vi.fn(), warn, error: vi.fn() },
			localWriteGate: {
				acquire: async () => {
					throw new ForeignGateTimeout("foreign bundle timeout");
				},
			},
		});
		await expect(
			adapter.create(
				{ type: "task", title: "foreign timeout" },
				{ actor: "agent:test" },
			),
		).rejects.toMatchObject({
			name: "WorkItemsBusyError",
			reason: "lock_contended",
		});
		expect(writer.reserve).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				stage: "lock.acquire",
				reason: "lock_contended",
				source: "local_write_gate",
				lockWaitMs: 25,
				protocol: "database",
				discardSession: false,
			}),
			expect.any(String),
		);
	});
});
