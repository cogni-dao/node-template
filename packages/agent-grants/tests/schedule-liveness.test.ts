// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import type { SqlTag } from "../src/postgres";
import { checkSchedulePrincipalLiveness } from "../src/schedule-liveness";

const SYS = "00000000-0000-4000-a000-000000000001";

function mockSql(
	handlers: Array<{ match: string; rows: Record<string, unknown>[] }>,
	throwOn?: string,
): SqlTag {
	return (async (strings: TemplateStringsArray) => {
		const query = strings.join(" ").replace(/\s+/g, " ");
		if (throwOn && query.includes(throwOn)) throw new Error("db boom");
		for (const h of handlers) {
			if (query.includes(h.match)) return h.rows;
		}
		return [];
	}) as unknown as SqlTag;
}

describe("checkSchedulePrincipalLiveness", () => {
	it("passes system and human principals directly", async () => {
		const sqlSys = mockSql([]);
		expect(
			await checkSchedulePrincipalLiveness(sqlSys, {
				userId: SYS,
				systemUserIds: [SYS],
			}),
		).toEqual({ live: true, principalClass: "system" });

		const sqlHuman = mockSql([
			{ match: "FROM agent_principals", rows: [] },
			{ match: "FROM users", rows: [{ present: 1 }] },
		]);
		expect(
			await checkSchedulePrincipalLiveness(sqlHuman, {
				userId: "human-1",
				systemUserIds: [SYS],
			}),
		).toEqual({ live: true, principalClass: "human" });
	});

	it("denies external agent when schedule:manage is missing or expired", async () => {
		const sql = mockSql([
			{ match: "FROM agent_principals", rows: [{ kind: "external" }] },
			{ match: "FROM pg_roles", rows: [{ bypass: true }] },
			{ match: "to_regclass", rows: [{ present: false }] },
			{ match: "FROM agent_roles", rows: [] },
		]);
		expect(
			await checkSchedulePrincipalLiveness(sql, {
				userId: "ext-1",
				systemUserIds: [SYS],
			}),
		).toEqual({
			live: false,
			code: "grant_revoked",
			reason: "schedule_role_revoked",
			principalClass: "external",
		});
	});

	it("denies stopped agent when agent_stops table exists", async () => {
		const sql = mockSql([
			{ match: "FROM agent_principals", rows: [{ kind: "external" }] },
			{ match: "FROM pg_roles", rows: [{ bypass: true }] },
			{ match: "to_regclass", rows: [{ present: true }] },
			{ match: "FROM agent_stops", rows: [{ stopped: 1 }] },
		]);
		expect(
			await checkSchedulePrincipalLiveness(sql, {
				userId: "ext-stopped",
				systemUserIds: [SYS],
			}),
		).toEqual({
			live: false,
			code: "grant_revoked",
			reason: "principal_stopped",
			principalClass: "external",
		});
	});

	it("denies upgraded external agent with zero live v2 credentials and allows live or legacy v1 agents", async () => {
		const inactiveV2 = mockSql([
			{ match: "FROM agent_principals", rows: [{ kind: "external" }] },
			{ match: "FROM pg_roles", rows: [{ bypass: true }] },
			{ match: "to_regclass", rows: [{ present: false }] },
			{ match: "FROM agent_roles", rows: [{ ok: 1 }] },
			{
				match: "ever_confirmed",
				rows: [{ ever_confirmed: true, has_live: false }],
			},
		]);
		expect(
			await checkSchedulePrincipalLiveness(inactiveV2, {
				userId: "ext-dead-v2",
				systemUserIds: [SYS],
			}),
		).toEqual({
			live: false,
			code: "grant_expired",
			reason: "owner_credential_inactive",
			principalClass: "external",
		});

		const legacyV1 = mockSql([
			{ match: "FROM agent_principals", rows: [{ kind: "external" }] },
			{ match: "FROM pg_roles", rows: [{ bypass: true }] },
			{ match: "to_regclass", rows: [{ present: false }] },
			{ match: "FROM agent_roles", rows: [{ ok: 1 }] },
			{
				match: "ever_confirmed",
				rows: [{ ever_confirmed: false, has_live: false }],
			},
		]);
		expect(
			await checkSchedulePrincipalLiveness(legacyV1, {
				userId: "ext-v1",
				systemUserIds: [SYS],
			}),
		).toEqual({ live: true, principalClass: "external" });
	});

	it("fails closed when role lacks BYPASSRLS or DB throws", async () => {
		const nonBypass = mockSql([
			{ match: "FROM agent_principals", rows: [{ kind: "external" }] },
			{ match: "FROM pg_roles", rows: [{ bypass: false }] },
		]);
		await expect(
			checkSchedulePrincipalLiveness(nonBypass, {
				userId: "ext-1",
				systemUserIds: [SYS],
			}),
		).rejects.toThrow("BYPASSRLS");

		const brokenDb = mockSql(
			[
				{ match: "FROM agent_principals", rows: [{ kind: "external" }] },
				{ match: "FROM pg_roles", rows: [{ bypass: true }] },
			],
			"to_regclass",
		);
		await expect(
			checkSchedulePrincipalLiveness(brokenDb, {
				userId: "ext-1",
				systemUserIds: [SYS],
			}),
		).rejects.toThrow("db boom");
	});
});
