// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real Doltgres 0.57.3 acceptance for the deployed work-item mutation flow.
 *
 * node-template owns `@cogni/work-items`' Doltgres adapter, so the real-engine
 * proof belongs here rather than only in a fork (task.5199). Fake-SQL unit
 * tests cannot see Dolt branch semantics; bug.5358 shipped green against them.
 */

import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
	toWorkItemId,
	rankScore,
	compareWorkItems,
	normalizeWorkItemOrder,
	WORK_ITEM_SORT_FIELDS,
	WORK_ITEM_SORT_DIRECTIONS,
	WORK_TEXT_SCAN_MAX_ROWS,
	type WorkItem,
} from "@cogni/work-items";
import {
	compileWorkItemRankPolicy,
	createWeightedRankPolicy,
	DEFAULT_COMPILED_RANK_POLICY,
	DEFAULT_WORK_ITEM_RANK_POLICY,
	rankScoreSql,
} from "../../../../packages/work-items/src/rank-policy";
import {
	DoltgresWorkItemAdapter as WorkspaceDoltgresWorkItemAdapter,
} from "../../../../packages/work-items/src/adapters/doltgres/adapter";
import {
	InvalidCursorError as WorkspaceInvalidCursorError,
	encodeCursor as workspaceEncodeCursor,
	queryIdentity as workspaceQueryIdentity,
} from "../../../../packages/work-items/src/adapters/doltgres/cursor";
import { evaluateMove as workspaceEvaluateMove } from "../../../../packages/work-items/src/gates";
import { acquireDoltWriterLocks } from "@cogni-dao/doltgres-admission";
import postgres, { type Sql } from "postgres";
import {
	DoltBranchSessionRunner,
	DoltgresKnowledgeStoreAdapter,
	DoltgresKnowledgeContributionAdapter,
	createDoltgresEntryResolver,
} from "@cogni/knowledge-store/adapters/doltgres";
import {
	GenericContainer,
	type StartedTestContainer,
	Wait,
} from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	DoltgresWorkItemAdapter,
	WorkItemWriteOutcomeUnknownError,
	WorkItemRevisionConflictError,
	WorkItemsBusyError,
} from "@cogni/work-items/adapters/doltgres";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const MIGRATE_SCRIPT = path.resolve(
	REPO_ROOT,
	"scripts/db/migrate-doltgres.mjs",
);
const MIGRATIONS_DIR = path.resolve(
	REPO_ROOT,
	"app/src/adapters/server/db/doltgres-migrations",
);
const DOLTGRES_IMAGE = "dolthub/doltgresql:0.57.3";
const DB_NAME = "knowledge_node_template_work_items";
const PASSWORD = "doltgres";

describe("Doltgres 0.57.3 work-item acceptance", () => {
	let container: StartedTestContainer;
	let sql: Sql;
	let dbUrl: string;
	const stageLogger = {
		info: (fields: unknown, message?: string) =>
			console.info(message, JSON.stringify(fields)),
		warn: (fields: unknown, message?: string) =>
			console.warn(message, JSON.stringify(fields)),
		error: (fields: unknown, message?: string) =>
			console.error(message, JSON.stringify(fields)),
	};

	beforeAll(async () => {
		container = await new GenericContainer(DOLTGRES_IMAGE)
			.withEnvironment({ DOLTGRES_PASSWORD: PASSWORD })
			.withExposedPorts(5432)
			.withWaitStrategy(
				Wait.forLogMessage(/server (started|listening)/i, 1).withStartupTimeout(
					60_000,
				),
			)
			.start();

		const host = container.getHost();
		const port = container.getMappedPort(5432);
		const baseUrl = `postgresql://postgres:${PASSWORD}@${host}:${port}/postgres`;
		dbUrl = `postgresql://postgres:${PASSWORD}@${host}:${port}/${DB_NAME}`;
		const bootstrap = postgres(baseUrl, { max: 1, fetch_types: false });
		try {
			await bootstrap.unsafe(`CREATE DATABASE ${DB_NAME}`);
		} finally {
			await bootstrap.end({ timeout: 5 });
		}

		execFileSync(process.execPath, [MIGRATE_SCRIPT, MIGRATIONS_DIR], {
			env: {
				...process.env,
				DATABASE_URL: dbUrl,
				NODE_NAME: "node-template-work-items",
			},
			encoding: "utf8",
			stdio: "pipe",
		});
		sql = postgres(dbUrl, { max: 1, fetch_types: false });
	}, 180_000);

	afterAll(async () => {
		if (sql) await sql.end({ timeout: 5 });
		if (container) await container.stop();
	});


	// A seed/protocol failure must never touch the legacy writer, namespace or
	// allocator floor. Both fixtures use this container, but separate migrated DBs.
	async function summaryDatabase(suffix: "precision" | "growth" | "board" | "rank-policy") {
		const slug = `node-template-work-items-summary-${suffix}`;
		const name = `knowledge_${slug.replaceAll("-", "_")}`;
		const bootstrap = postgres(dbUrl, { max: 1, fetch_types: false });
		try {
			await bootstrap.unsafe(`CREATE DATABASE ${name}`);
		} finally {
			await bootstrap.end({ timeout: 5 });
		}
		const url = new URL(dbUrl);
		url.pathname = `/${name}`;
		execFileSync(process.execPath, [MIGRATE_SCRIPT, MIGRATIONS_DIR], {
			env: { ...process.env, DATABASE_URL: url.href, NODE_NAME: slug },
			encoding: "utf8",
			stdio: "pipe",
		});
		return url.href;
	}

	const literal = (value: string) => `'${value.replace(/\0/g, "").replace(/'/g, "''")}'`;

	async function commitSummarySeed(writer: Sql) {
		expect((await writer.unsafe("SELECT active_branch() AS branch"))[0]?.branch).toBe("main");
		await writer.unsafe("SELECT dolt_add('work_items')");
		const rows = await writer.unsafe("SELECT dolt_commit('-m', 'native summary fixture')");
		const hash = rows[0]?.dolt_commit;
		expect(typeof hash).toBe("string");
		expect(hash).toBeTruthy();
		return hash;
	}

	async function verifySummarySeed(reader: Sql, expected: number, hash: unknown) {
		// This independent session is opened only AFTER the writer commits main.
		expect((await reader.unsafe("SELECT active_branch() AS branch"))[0]?.branch).toBe("main");
		expect((await reader.unsafe("SELECT dolt_hashof('HEAD') AS hash"))[0]?.hash).toBe(hash);
		const rows = await reader.unsafe("SELECT COUNT(*) AS count FROM work_items");
		expect(Number(rows[0]?.count)).toBe(expected);
		console.info("work_summary_native_seed", JSON.stringify({ expected, readerCount: Number(rows[0]?.count), branch: "main", hash }));
	}


	it("proves summary projection and native keyset traversal", async () => {
		const url = await summaryDatabase("precision");
		const writer = postgres(url, { max: 1, fetch_types: false });
		const reader = postgres(url, { max: 1, fetch_types: false });
		const observations: { query: string; bytes: number; elapsedMs: number; keys: string[] }[] = [];
		const originalUnsafe = reader.unsafe.bind(reader);
		reader.unsafe = ((query: string) => {
			const start = performance.now();
			return originalUnsafe(query).then((rows) => {
				observations.push({ query, bytes: Buffer.byteLength(JSON.stringify(rows)), elapsedMs: performance.now() - start, keys: Object.keys(rows[0] ?? {}) });
				return rows;
			});
		}) as typeof reader.unsafe;
		const adapter = new DoltgresWorkItemAdapter(writer, { readClient: reader, readConnectionBudget: 2, queryTimeoutMs: 5000, logger: stageLogger });
		const large = "x".repeat(32000);
		try {
			// IDs oppose timestamp order, with ties and adjacent microseconds.
			const fixtures = [
				["task.910005", "123456", "needle"], ["task.910006", "123456", "needle"],
				["task.910003", "123457", "needle"], ["task.910004", "123457", "needle"],
				["task.910001", "123458", "needle"], ["task.910002", "123458", "needle"],
			] as const;
			for (const [id, micros, summary] of fixtures) {
				const stamp = literal(`2026-10-26 00:00:00.${micros}+00`);
				await writer.unsafe(`INSERT INTO work_items (id,type,title,status,node,project_id,summary,outcome,external_refs,spec_refs,labels,created_at,updated_at)
				VALUES (${literal(id)},'task','summary fixture','needs_design','summary-native','proj.native',${literal(summary)},${literal(large)},${literal(JSON.stringify([{ url: `https://example.org/${large}` }]))}::jsonb,${literal(JSON.stringify([large]))}::jsonb,'["native-label"]'::jsonb,${stamp}::timestamptz,${stamp}::timestamptz)`);
			}
			await writer.unsafe("INSERT INTO work_items (id,type,title,status,node,project_id,summary) VALUES ('task.910007','task','decoy','needs_implement','summary-native','proj.other','needle')");
			const hash = await commitSummarySeed(writer);
			await verifySummarySeed(reader, fixtures.length + 1, hash);
			for (const sortBy of ["createdAt", "updatedAt"] as const) {
				for (const sortDirection of ["asc", "desc"] as const) {
					const expected = sortDirection === "asc" ? fixtures : [...fixtures.slice(4), ...fixtures.slice(2, 4), ...fixtures.slice(0, 2)];
					const seen: string[] = [];
					let cursor: string | undefined;
					do {
						const page = await adapter.listSummaries({ node: "summary-native", projectId: toWorkItemId("proj.native"), statuses: ["needs_design"], labels: ["native-label"], text: "needle", sortBy, sortDirection, limit: 1, ...(cursor ? { cursor } : {}) });
						seen.push(...page.items.map((item) => item.id));
						expect(seen.length).toBeLessThanOrEqual(fixtures.length);
						cursor = page.nextCursor;
					} while (cursor);
					expect(seen).toEqual(expected.map(([id]) => id));
				}
			}
			const start = observations.length;
			const page = await adapter.listSummaries({ node: "summary-native", sortBy: "projectId", limit: 1 });
			expect(page.nextCursor).toBeTruthy();
			await adapter.listSummaries({ node: "summary-native", sortBy: "projectId", limit: 1, cursor: page.nextCursor });
			const summaryQueries = observations.slice(start);
			expect(summaryQueries.some((o) => /^SELECT project_id FROM work_items/.test(o.query))).toBe(true);
			for (const o of summaryQueries) {
				expect(o.keys).not.toContain("outcome");
				expect(o.keys).not.toContain("external_refs");
				expect(o.keys).not.toContain("spec_refs");
			}
			expect(page.items[0]).not.toHaveProperty("outcome");
			expect(page.items[0]).not.toHaveProperty("externalRefs");
			const full = await adapter.list({ node: "summary-native", projectId: toWorkItemId("proj.native"), limit: 1 });
			expect(full.items[0]?.outcome).toBe(large);
			expect(full.items[0]?.specRefs).toEqual([large]);
			const query = summaryQueries.find((o) => o.query.includes("FROM (SELECT"))?.query;
			if (!query) throw new Error("summary query missing");
			const plan = await reader.unsafe(`EXPLAIN ${query}`);
			console.info("work_summary_native_plan", JSON.stringify({ image: DOLTGRES_IMAGE, plan }));
		} finally {
			await Promise.all([reader.end({ timeout: 5 }), writer.end({ timeout: 5 })]);
		}
	});

	it("composes every board column in ONE native read with per-column cursor continuity", async () => {
		const url = await summaryDatabase("board");
		const writer = postgres(url, { max: 1, fetch_types: false });
		const reader = postgres(url, { max: 1, fetch_types: false });
		const issued: string[] = [];
		const originalUnsafe = reader.unsafe.bind(reader);
		reader.unsafe = ((query: string) => {
			issued.push(query);
			return originalUnsafe(query);
		}) as typeof reader.unsafe;
		const adapter = new DoltgresWorkItemAdapter(writer, { readClient: reader, readConnectionBudget: 2, queryTimeoutMs: 5000, logger: stageLogger });
		const statuses = ["needs_design", "needs_implement", "needs_merge", "done"] as const;
		const perStatus = { needs_design: 47, needs_implement: 23, needs_merge: 3, done: 0 } as const;
		try {
			const rows: string[] = [];
			for (const status of statuses) {
				for (let i = 0; i < perStatus[status]; i++) {
					// Ties, unscored (NULL rank) rows and long project ids exercise the
					// NULL-last order, id tie-break and the keyRef cursor path.
					const scored = i % 5 !== 0;
					const scores = scored
						? `'${JSON.stringify(Object.fromEntries(["goal", "time", "unblocks", "ease", "confidence", "agent"].map((axis) => [axis, { v: axis === "goal" ? 1 + (i % 5) : 3 }])))}'::JSONB`
						: "NULL";
					rows.push(`('task.${status.length}${String(i).padStart(4, "0")}${statuses.indexOf(status)}','task','board ${status} ${i}','${status}','board-native','proj.${String(i % 3).repeat(600)}',${scores})`);
				}
			}
			await writer.unsafe(`INSERT INTO work_items (id,type,title,status,node,project_id,scores) VALUES ${rows.join(",")}`);
			await writer.unsafe("INSERT INTO work_items (id,type,title,status,node) VALUES ('task.990001','task','decoy','needs_design','board-other')");
			const hash = await commitSummarySeed(writer);
			await verifySummarySeed(reader, rows.length + 1, hash);
			for (const order of [{}, { sortBy: "projectId" as const, sortDirection: "asc" as const }, { sortBy: "createdAt" as const, sortDirection: "desc" as const }]) {
				const filters = { node: "board-native", ...order };
				const before = issued.length;
				const startedAt = performance.now();
				const board = await adapter.listBoardColumns(filters, statuses, 20);
				const elapsedMs = performance.now() - startedAt;
				const boardQueries = issued.slice(before);
				expect(boardQueries).toHaveLength(1);
				expect(boardQueries[0]).toMatch(/^WITH board AS/);
				expect(board.queryCount).toBe(1);
				console.info("work_board_composed_native", JSON.stringify({ image: DOLTGRES_IMAGE, order: normalizeWorkItemOrder(filters), columns: statuses.length, rows: rows.length, elapsedMs, queries: boardQueries.length }));
				for (const [index, status] of statuses.entries()) {
					const column = board.columns[index];
					expect(column?.status).toBe(status);
					// Identical to the per-column read: items and cursor.
					const single = await adapter.listSummaries({ ...filters, statuses: [status], limit: 20 });
					expect(column?.items.map((item) => item.id), `${status} ${JSON.stringify(order)}`).toEqual(single.items.map((item) => item.id));
					expect(column?.pageInfo.hasMore).toBe(perStatus[status] > 20);
					expect(column?.pageInfo.endCursor ?? null).toBe(single.pageInfo.endCursor);
					// Load more through /summaries continues the column exactly once per row.
					const seen = [...(column?.items.map((item) => item.id) ?? [])];
					let cursor = column?.pageInfo.endCursor ?? undefined;
					for (let page = 0; cursor && page < 5; page++) {
						const next = await adapter.listSummaries({ ...filters, statuses: [status], limit: 20, cursor });
						seen.push(...next.items.map((item) => item.id));
						cursor = next.nextCursor;
					}
					expect(cursor).toBeUndefined();
					expect(new Set(seen).size).toBe(seen.length);
					expect(seen).toHaveLength(perStatus[status]);
					const full = await adapter.listSummaries({ ...filters, statuses: [status], limit: 100 });
					expect(seen).toEqual(full.items.map((item) => item.id));
				}
			}
			// Rank filters compose too (outer predicate on the derived key).
			const ranked = await adapter.listBoardColumns({ node: "board-native", rankMin: 2 }, statuses, 20);
			for (const [index, status] of statuses.entries()) {
				const single = await adapter.listSummaries({ node: "board-native", rankMin: 2, statuses: [status], limit: 20 });
				expect(ranked.columns[index]?.items.map((item) => item.id)).toEqual(single.items.map((item) => item.id));
				expect(ranked.columns[index]?.pageInfo.endCursor ?? null).toBe(single.pageInfo.endCursor);
			}
			// Plan capture is evidence only; an engine without EXPLAIN for CTEs must not fail the proof.
			const plan = await originalUnsafe(`EXPLAIN ${issued.find((query) => query.startsWith("WITH board AS"))}`).catch((error: unknown) => ({ explainError: String(error) }));
			console.info("work_board_composed_plan", JSON.stringify({ image: DOLTGRES_IMAGE, plan }));
		} finally {
			await Promise.all([reader.end({ timeout: 5 }), writer.end({ timeout: 5 })]);
		}
	});

	it("observes summary growth on an isolated bounded-body backlog", async () => {
		const url = await summaryDatabase("growth");
		const writer = postgres(url, { max: 1, fetch_types: false });
		let seeded = 0;
		try {
			for (const size of [500, 5000, 50000]) {
				const seedStart = performance.now();
				while (seeded < size) {
					const count = Math.min(500, size - seeded);
					const values = Array.from({ length: count }, (_, i) => `('task.${1000000 + seeded + i}','task','growth fixture','needs_design','summary-growth','small bounded outcome','2026-10-26 00:00:00.123456+00','2026-10-26 00:00:00.123456+00')`).join(",");
					await writer.unsafe(`INSERT INTO work_items (id,type,title,status,node,outcome,created_at,updated_at) VALUES ${values}`);
					seeded += count;
				}
				const hash = await commitSummarySeed(writer);
				const seedElapsedMs = performance.now() - seedStart;
				// Fresh session per tier prevents retaining a pre-seed snapshot.
				const reader = postgres(url, { max: 1, fetch_types: false });
				try {
					await verifySummarySeed(reader, size, hash);
					const observations: { query: string; bytes: number; elapsedMs: number }[] = [];
					const originalUnsafe = reader.unsafe.bind(reader);
					reader.unsafe = ((query: string) => {
						const start = performance.now();
						return originalUnsafe(query).then((rows) => {
							observations.push({ query, bytes: Buffer.byteLength(JSON.stringify(rows)), elapsedMs: performance.now() - start });
							return rows;
						});
					}) as typeof reader.unsafe;
					const adapter = new DoltgresWorkItemAdapter(writer, { readClient: reader, readConnectionBudget: 2, queryTimeoutMs: 5000, logger: stageLogger });
					const start = performance.now();
					const page = await adapter.listSummaries({ node: "summary-growth", sortBy: "createdAt", limit: 10 });
					const elapsedMs = performance.now() - start;
					expect(page.items).toHaveLength(10);
					expect(page.pageInfo.hasMore).toBe(true);
					expect(observations).toHaveLength(1);
					expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(128 * 1024);
					const query = observations[0]?.query;
					if (!query) throw new Error("summary growth query missing");
					const plan = await originalUnsafe(`EXPLAIN ${query}`);
					console.info("work_summary_native_growth", JSON.stringify({ image: DOLTGRES_IMAGE, datasetN: size, seedElapsedMs, elapsedMs, queryCount: observations.length, nativeResultJsonBytes: observations.reduce((sum, read) => sum + read.bytes, 0), nativeQueries: observations, pageJsonBytes: Buffer.byteLength(JSON.stringify(page)), plan }));
				} finally {
					await reader.end({ timeout: 5 });
				}
			}
		} finally {
			await writer.end({ timeout: 5 });
		}
	}, 180_000);

	it("walks NOW-backed timestamp pages once in both directions", async () => {
		// NOW() stores nanoseconds on this engine, while its text I/O exposes
		// microseconds. Literal six-digit fixtures cannot catch that mismatch.
		const expected = [
			"task.290005",
			"task.290006",
			"task.290003",
			"task.290004",
			"task.290001",
			"task.290002",
		];
		const reader = postgres(dbUrl, { max: 1, fetch_types: false });
		const adapter = new DoltgresWorkItemAdapter(sql, {
			readClient: reader,
			readConnectionBudget: 2,
			queryTimeoutMs: 5000,
			logger: stageLogger,
		});
		try {
			for (let i = 0; i < expected.length; i += 2) {
				// Each statement has one NOW value. IDs deliberately oppose time;
				// each timestamp tie must still use id ASC in either direction.
				await sql.unsafe(
					`INSERT INTO work_items (id,type,title,status,node,created_at,updated_at) VALUES ('${expected[i]}','task','${i === 4 ? "needle" : "absent"}','needs_design','timestamp-native',NOW(),NOW()),('${expected[i + 1]}','task','${i === 4 ? "needle" : "absent"}','needs_design','timestamp-native',NOW(),NOW())`
				);
			}
			const precision = await sql.unsafe(
				"SELECT id, created_at > CAST(CAST(created_at AS TEXT) AS TIMESTAMP WITH TIME ZONE) AS hidden_created_nanoseconds, updated_at > CAST(CAST(updated_at AS TEXT) AS TIMESTAMP WITH TIME ZONE) AS hidden_updated_nanoseconds FROM work_items WHERE node='timestamp-native'"
			);
			expect(
				precision.some((row) => row.hidden_created_nanoseconds === true)
			).toBe(true);
			expect(
				precision.some((row) => row.hidden_updated_nanoseconds === true)
			).toBe(true);
			for (const sortBy of ["createdAt", "updatedAt"] as const) {
				for (const sortDirection of WORK_ITEM_SORT_DIRECTIONS) {
					const ordered =
						sortDirection === "asc"
							? expected
							: [
									...expected.slice(4, 6),
									...expected.slice(2, 4),
									...expected.slice(0, 2),
								];
					const seen: string[] = [];
					let cursor: string | undefined;
					do {
						const page = await adapter.list({
							node: "timestamp-native",
							sortBy,
							sortDirection,
							limit: 1,
							...(cursor ? { cursor } : {}),
						});
						for (const item of page.items) {
							expect(
								seen,
								`${sortBy} ${sortDirection}: repeated boundary`
							).not.toContain(item.id);
							seen.push(item.id);
						}
						expect(seen.length).toBeLessThanOrEqual(expected.length);
						cursor = page.nextCursor;
					} while (cursor);
					expect(seen, `${sortBy} ${sortDirection}`).toEqual(ordered);
					const textFirst = await adapter.list({
						node: "timestamp-native",
						sortBy,
						sortDirection,
						text: "needle",
						limit: 1,
					});
					expect(textFirst.items.map((item) => item.id)).toEqual([
						"task.290001",
					]);
					expect(textFirst.pageInfo.hasMore).toBe(true);
					if (!textFirst.nextCursor) throw new Error("missing text cursor");
					const textLast = await adapter.list({
						node: "timestamp-native",
						sortBy,
						sortDirection,
						text: "needle",
						limit: 1,
						cursor: textFirst.nextCursor,
					});
					expect(textLast.items.map((item) => item.id)).toEqual([
						"task.290002",
					]);
					expect(textLast.pageInfo.hasMore).toBe(false);
				}
			}
		} finally {
			await reader.end({ timeout: 5 });
			await sql.unsafe("DELETE FROM work_items WHERE node='timestamp-native'");
		}
	});

	it("globally ranks native JSON before limiting, roundtrips every order, and measures plans at 15625 rows", async () => {
		const fixtures: {
			id: string;
			scores: Record<string, { v: number; ev?: string }> | null;
		}[] = [];
		for (let goal = 1; goal <= 5; goal++)
			for (let time = 1; time <= 5; time++)
				for (let unblocks = 1; unblocks <= 5; unblocks++)
					for (let ease = 1; ease <= 5; ease++)
						for (let confidence = 1; confidence <= 5; confidence++)
							for (let agent = 1; agent <= 5; agent++) {
								fixtures.push({
									id: `task.${100000 + fixtures.length}`,
									scores: Object.fromEntries(
										Object.entries({
											goal,
											time,
											unblocks,
											ease,
											confidence,
											agent,
										}).map(([axis, v]) => [
											axis,
											{ v, ev: "https://example.org/native-fixture" },
										]),
									),
								});
							}
		try {
		// Bounded seed batches, not 15625 version-control branch mutations.
		for (let offset = 0; offset < fixtures.length; offset += 250) {
			const batch = fixtures.slice(offset, offset + 250);
			await sql.unsafe(
				`INSERT INTO work_items (id,type,title,status,node,priority,rank,scores,created_at,updated_at) VALUES ${batch.map((f, i) => `('${f.id}','task','native rank ${f.id}','needs_implement','rank-native',${offset + i < 500 ? 0 : 4},${offset + i},'${JSON.stringify(f.scores)}'::JSONB,'2026-10-26 00:00:00.123456+00','2026-10-26 00:00:00.123456+00')`).join(",")}`,
			);
		}
		// Test the ACTUAL private policy emitter against native JSON, including every valid 5^6 combination.
		const values = await sql.unsafe(
			`SELECT id, ${rankScoreSql()} AS native_rank FROM work_items WHERE node='rank-native'`,
		);
		const expected = new Map(fixtures.map((f) => [f.id, rankScore(f.scores)]));
		for (const row of values)
			expect(Number(row.native_rank), String(row.id)).toBe(
				expected.get(String(row.id)),
			);
		expect(values).toHaveLength(15625);
		const invalids = [
			"null",
			"[]",
			"true",
			"{}",
			'{"goal":{"v":"5"}}',
			'{"goal":{"v":1e100},"agent":{"v":5}}',
		];
		const valid = fixtures[fixtures.length - 1]?.scores;
		if (!valid) throw new Error("valid fixture missing");
		for (const invalid of [0, 6, 1.5, "5", true, null, {}, []])
			invalids.push(JSON.stringify({ ...valid, goal: { v: invalid } }));
		for (const [i, json] of invalids.entries()) {
			const rows = await sql.unsafe(
				`SELECT ${rankScoreSql()} AS native_rank FROM (SELECT '${json}'::JSONB AS scores) AS historical`,
			);
			expect(rows[0]?.native_rank, `invalid fixture ${i}`).toBeNull();
		}
		// 1e1000 cannot exist in this engine's JSONB storage. Check that input
		// boundary separately rather than attributing its rejection to rank SQL.
		await expect(sql.unsafe(`SELECT '{"goal":{"v":1e1000},"agent":{"v":5}}'::JSONB`)).rejects.toThrow(/invalid input syntax for type json/);
		console.info("rank_query_native_parity", JSON.stringify({image:DOLTGRES_IMAGE,validCombinations:values.length,invalidFixtures:invalids.length,unrepresentableJsonRejected:true}));
		const queries: string[] = [];
		const readSql = postgres(dbUrl, { max: 1, fetch_types: false });
		const tracedRead = new Proxy(readSql, {
			get(target, key) {
				if (key === "unsafe")
					return (query: string) => {
						queries.push(query);
						return target.unsafe(query);
					};
				return Reflect.get(target, key);
			},
		});
		const adapter = new DoltgresWorkItemAdapter(sql, {
			readClient: tracedRead,
			readConnectionBudget: 2,
			queryTimeoutMs: 5000,
			logger: stageLogger,
		});
		try {
			const measured = async (mode: string, limit: number) => {
				const start = performance.now();
				const page = await adapter.list({ node: "rank-native", limit });
				const elapsedMs = performance.now() - start;
				console.info(
					"rank_query_native_measurement",
					JSON.stringify({
						image: DOLTGRES_IMAGE,
						datasetN: fixtures.length,
						mode,
						limit,
						elapsedMs,
						queryCount: queries.length,
					}),
				);
				expect(elapsedMs).toBeLessThan(5000);
				return page;
			};
			const firstAdapterRead = await measured("first-adapter-read-after-parity", 5);
			expect(firstAdapterRead.items.map((item) => rankScore(item.scores))).toEqual([
				15, 15, 15, 15, 15,
			]);
			const legacy = await sql.unsafe(
				"SELECT id FROM work_items WHERE node='rank-native' ORDER BY priority ASC,rank ASC LIMIT 500",
			);
			expect(legacy.map((row) => row.id)).not.toContain(firstAdapterRead.items[0]?.id);
			await measured("repeat-adapter-read", 5);
			const query = queries[0];
			if (!query) throw new Error("query missing");
			const plan = await sql.unsafe(`EXPLAIN ${query}`);
			console.info(
				"rank_query_native_explain",
				JSON.stringify({ image: DOLTGRES_IMAGE, rows: fixtures.length, plan }),
			);
			expect(plan.length).toBeGreaterThan(0);
			const all: WorkItem[] = [];
			let cursor: string | undefined;
			do {
				const page = await adapter.list({
					node: "rank-native",
					limit: 500,
					...(cursor ? { cursor } : {}),
				});
				all.push(...page.items);
				cursor = page.nextCursor;
			} while (cursor);
			expect(all).toHaveLength(15625);
			expect(new Set(all.map((item) => item.id)).size).toBe(15625);
			expect(all.map((item) => item.id)).toEqual(
				[...all]
					.sort((a, b) => compareWorkItems(a, b, normalizeWorkItemOrder()))
					.map((item) => item.id),
			);
			// Small tied/unknown shelf exercises every override and both directions without 10 full large scans.
			const ids = all
				.slice(0, 3)
				.concat(all.slice(-3))
				.map((item) => item.id);
			await sql.unsafe(
				`UPDATE work_items SET scores=NULL,priority=NULL,rank=NULL WHERE id='${ids[0]}'`,
			);
			const shelf = (await adapter.list({ ids, limit: 50 })).items;
			for (const sortBy of WORK_ITEM_SORT_FIELDS)
				for (const sortDirection of WORK_ITEM_SORT_DIRECTIONS) {
					const order = { sortBy, sortDirection };
					const seen: WorkItem[] = [];
					let next: string | undefined;
					do {
						const page = await adapter.list({
							ids,
							limit: 2,
							...order,
							...(next ? { cursor: next } : {}),
						});
						seen.push(...page.items);
						next = page.nextCursor;
					} while (next);
					expect(
						seen.map((item) => item.id),
						JSON.stringify(order),
					).toEqual(
						[...shelf]
							.sort((a, b) => compareWorkItems(a, b, order))
							.map((item) => item.id),
					);
				}
			const first = await adapter.list({ ids, limit: 1 });
			await expect(
				adapter.list({
					ids,
					limit: 1,
					sortBy: "priority",
					cursor: first.nextCursor,
				}),
			).rejects.toMatchObject({ name: "InvalidCursorError" });
			// Sparse text matches straddle multiple bounded batches, including out-of-line TEXT.
			for (let i = 0; i < 503; i++)
				await sql.unsafe(
					`INSERT INTO work_items (id,type,title,status,node,summary) VALUES ('task.${200000 + i}','task','text ${i}','needs_design','text-native','${"x".repeat(8000)} ${i === 8 || i === 502 ? "needle" : "absent"}')`,
				);
			const textStart = performance.now();
			const before = queries.length;
			const textPage = await adapter.list({
				node: "text-native",
				text: "NEEDLE",
				limit: 1,
			});
			expect(textPage.items.map((item) => item.id)).toEqual(["task.200008"]);
			expect(textPage.pageInfo.hasMore).toBe(true);
			const textNext = await adapter.list({
				node: "text-native",
				text: "needle",
				limit: 1,
				cursor: textPage.nextCursor,
			});
			expect(textNext.items.map((item) => item.id)).toEqual(["task.200502"]);
			expect(textNext.pageInfo.hasMore).toBe(false);
			expect(queries.slice(before).length).toBeGreaterThanOrEqual(3);
			console.info(
				"rank_query_sparse_text",
				JSON.stringify({
					image: DOLTGRES_IMAGE,
					datasetN: 503,
					limit: 1,
					elapsedMs: performance.now() - textStart,
					batches: queries.length - before,
				}),
			);
			for (const issued of queries)
				// 499 = the second text batch cut short at the 1000-row scan cap (task.0055).
				expect(issued).toMatch(/ LIMIT (2|3|6|51|499|501)$/);
		} finally {
			await readSql.end({ timeout: 5 });
		}
		} finally {
			// Cleanup also runs when seed/JSON qualification fails before reader setup.
			await sql.unsafe("DELETE FROM work_items WHERE node IN ('rank-native','text-native')");
		}
	});


	it("filters bounded native pages against a 5000-row backlog", async () => {
		const readSql = postgres(dbUrl, { max: 1, fetch_types: false });
		const issued: string[] = [];
		let lateStart: number | undefined;
		const unsafe = readSql.unsafe.bind(readSql);
		readSql.unsafe = ((query: string) => {
			issued.push(query);
			if (lateStart !== undefined)
				console.info("rank_query_late_text_batch", JSON.stringify({ batch: issued.length, elapsedMs: performance.now() - lateStart }));
			return unsafe(query);
		}) as typeof readSql.unsafe;
		try {
			// Add a known filtered shelf to the 5,000-row native backlog. Rank 15
			// and rank 10 sit exactly on the two bounds; decoys isolate each filter.
			const scoresFor = (time: number, unblocks: number) =>
				JSON.stringify(
					Object.fromEntries(
						Object.entries({
							goal: 5,
							time,
							unblocks,
							ease: 5,
							confidence: 5,
							agent: 5,
						}).map(([axis, v]) => [axis, { v }]),
					),
				);
			const high = scoresFor(5, 5); // 15
			const low = scoresFor(4, 1); // 10
			const below = scoresFor(3, 1); // 9
			const matchingIds = Array.from(
				{ length: 21 },
				(_, i) => `task.${300000 + i}`,
			);
			const rows = matchingIds.map(
				(id, i) =>
					`('${id}','task','scale needle','needs_implement','scale-native','proj.${i % 2 ? "beta" : "alpha"}','${i < 10 ? high : low}'::JSONB)`,
			);
			rows.push(
				`('task.300021','task','scale needle','needs_implement','scale-native','proj.alpha','${below}'::JSONB)`,
				`('task.300022','task','scale needle','needs_implement','scale-native','proj.alpha',NULL)`,
				`('task.300023','task','scale needle','needs_implement','scale-native','proj.other','${high}'::JSONB)`,
				`('task.300024','bug','scale needle','needs_implement','scale-native','proj.alpha','${high}'::JSONB)`,
				`('task.300025','task','scale needle','needs_design','scale-native','proj.alpha','${high}'::JSONB)`,
				`('task.300026','task','scale absent','needs_implement','scale-native','proj.alpha','${high}'::JSONB)`,
			);
			for (let i = 27; i < 5000; i++)
				rows.push(
					`('task.${300000 + i}','task','${i === 4999 ? "last-only-needle" : "filler"}','needs_implement','scale-native','proj.other','${high}'::JSONB)`,
				);
			for (let offset = 0; offset < rows.length; offset += 250)
				await sql.unsafe(
					`INSERT INTO work_items (id,type,title,status,node,project_id,scores) VALUES ${rows.slice(offset, offset + 250).join(",")}`,
				);
			const filteredAdapter = new DoltgresWorkItemAdapter(sql, {
				readClient: readSql,
				readConnectionBudget: 2,
				queryTimeoutMs: 5000,
				logger: stageLogger,
			});
			const broad = { node: "scale-native", statuses: ["needs_implement"] as const, rankMin: 4, limit: 10 };
			// TEXT_SCAN_BOUNDED (task.0055): one request scans at most
			// WORK_TEXT_SCAN_MAX_ROWS rows; sparse matches arrive through
			// continuation pages (an empty page with a cursor is progress).
			const pages: Awaited<ReturnType<typeof filteredAdapter.list>>[] = [];
			let cursor: string | undefined;
			let lateElapsed = 0;
			for (let request = 0; request < 6; request++) {
				const callStart = issued.length;
				lateStart = performance.now();
				let page: Awaited<ReturnType<typeof filteredAdapter.list>>;
				try {
					page = await filteredAdapter.list({ ...broad, text: "LAST-ONLY-NEEDLE", ...(cursor && { cursor }) });
				} finally {
					const elapsed = performance.now() - lateStart;
					lateElapsed = Math.max(lateElapsed, elapsed);
					console.info("rank_query_late_text_phase", JSON.stringify({ request, elapsedMs: elapsed, datasetN: 5000, queriesStarted: issued.length - callStart, order: normalizeWorkItemOrder(broad) }));
					lateStart = undefined;
				}
				pages.push(page);
				const limits = issued.slice(callStart).map((query) => Number(query.match(/ LIMIT (\d+)$/)?.[1]));
				for (const nativeLimit of limits) {
					expect(nativeLimit).toBeGreaterThan(0);
					expect(nativeLimit).toBeLessThanOrEqual(501);
				}
				expect(page.pageInfo.rowsScanned).toBeLessThanOrEqual(WORK_TEXT_SCAN_MAX_ROWS);
				if (!page.pageInfo.hasMore) break;
				expect(page.pageInfo.endCursor).toEqual(expect.any(String));
				cursor = page.pageInfo.endCursor ?? undefined;
			}
			expect(pages[0]?.items).toEqual([]);
			expect(pages[0]?.pageInfo).toMatchObject({ hasMore: true, rowsScanned: WORK_TEXT_SCAN_MAX_ROWS });
			const late = pages.at(-1) as (typeof pages)[number];
			expect(pages.flatMap((page) => page.items.map((item) => item.id))).toEqual(["task.304999"]);
			expect(late.pageInfo.hasMore).toBe(false);
			expect(late.nextCursor).toBeUndefined();
			expect(lateElapsed).toBeLessThan(5000);
			expect(issued.length).toBeGreaterThan(1);
			console.info("rank_query_late_text", JSON.stringify({ maxRequestMs: lateElapsed, datasetN: 5000, queries: issued.length, requests: pages.length, resultCount: 1 }));
			const broadFirst = await filteredAdapter.list(broad);
			expect(broadFirst.items.map((item) => item.id)).toEqual(matchingIds.slice(0, 10));
			if (!broadFirst.nextCursor) throw new Error("missing broad cursor");
			const broadNext = await filteredAdapter.list({ ...broad, cursor: broadFirst.nextCursor });
			expect(broadNext.items).toHaveLength(10);
			expect(broadNext.items.every((item) => !broadFirst.items.some((first) => first.id === item.id))).toBe(true);
			await sql.unsafe(`UPDATE work_items SET labels='["area:web", "goal:work", "part,one"]'::JSONB WHERE id='task.300000'`);
			const labelFilter = { node: "scale-native", projectIds: [toWorkItemId("proj.alpha")], limit: 10 };
			expect((await filteredAdapter.list({ ...labelFilter, text: "part,one" })).items.map((item) => item.id)).toEqual(["task.300000"]);
			expect((await filteredAdapter.list({ ...labelFilter, text: "web,goal" })).items).toHaveLength(0);
			expect((await filteredAdapter.list({ ...labelFilter, text: "task.300000" })).items.map((item) => item.id)).toEqual(["task.300000"]);
			const filter = {
				node: "scale-native",
				types: ["task"] as const,
				statuses: ["needs_implement"] as const,
				projectIds: [toWorkItemId("proj.alpha"), toWorkItemId("proj.beta")],
				text: "scale needle",
				rankMin: 10,
				rankMax: 15,
				limit: 10,
			};
			const page1 = await filteredAdapter.list(filter);
			if (!page1.nextCursor) throw new Error("missing first scale cursor");
			const page2 = await filteredAdapter.list({
				...filter,
				cursor: page1.nextCursor,
			});
			if (!page2.nextCursor) throw new Error("missing second scale cursor");
			const page3 = await filteredAdapter.list({
				...filter,
				cursor: page2.nextCursor,
			});
			expect(page1.items.map((item) => item.id)).toEqual(
				matchingIds.slice(0, 10),
			);
			expect(page2.items.map((item) => item.id)).toEqual(
				matchingIds.slice(10, 20),
			);
			expect(page3.items.map((item) => item.id)).toEqual(matchingIds.slice(20));
			expect([
				page1.pageInfo.hasMore,
				page2.pageInfo.hasMore,
				page3.pageInfo.hasMore,
			]).toEqual([true, true, false]);
			const back = await filteredAdapter.list({
				...filter,
				cursor: page1.nextCursor,
			});
			expect(back.items.map((item) => item.id)).toEqual(
				matchingIds.slice(10, 20),
			);
			const exactHigh = await filteredAdapter.list({
				...filter,
				rankMin: 15,
				rankMax: 15,
				limit: 50,
			});
			const exactLow = await filteredAdapter.list({
				...filter,
				rankMin: 10,
				rankMax: 10,
				limit: 50,
			});
			expect(exactHigh.items.map((item) => item.id)).toEqual(
				matchingIds.slice(0, 10),
			);
			expect(exactLow.items.map((item) => item.id)).toEqual(
				matchingIds.slice(10),
			);
			const unbounded = await filteredAdapter.list({
				...filter,
				rankMin: undefined,
				rankMax: undefined,
				limit: 50,
			});
			expect(unbounded.items.map((item) => item.id)).toEqual([
				...matchingIds,
				"task.300021",
				"task.300022",
			]);
			for (const changed of [
				{ rankMin: 11 },
				{ rankMax: 14 },
				{ projectIds: [toWorkItemId("proj.alpha")] },
				{ statuses: ["needs_design"] as const },
				{ text: "scale absent" },
			])
				await expect(
					filteredAdapter.list({
						...filter,
						...changed,
						cursor: page1.nextCursor,
					}),
				).rejects.toMatchObject({ name: "InvalidCursorError" });
		} finally {
			try {
				await readSql.end({ timeout: 5 });
			} finally {
				await sql.unsafe("DELETE FROM work_items WHERE node='scale-native'");
			}
		}
	});

	it.each([
		"native",
		"admission",
	] as const)("expires a sparse text list across batches including %s waiting without partial success", async (mode) => {
		const writer = postgres(dbUrl, { max: 1, fetch_types: false });
		const reader = postgres(dbUrl, { max: 1, fetch_types: false });
		const unsafe = reader.unsafe.bind(reader);
		const end = reader.end.bind(reader);
		const native: Promise<unknown>[] = [];
		let batches = 0,
			ended = 0,
			settled = 0;
		let signalFirst!: () => void;
		const firstStarted = new Promise<void>((resolve) => {
			signalFirst = resolve;
		});
		reader.unsafe = ((query: string) => {
			const isList = query.includes("node IN ('deadline-native')");
			if (isList) {
				batches++;
				signalFirst();
			}
			const delay = isList ? (batches === 1 ? 0.15 : 0.7) : 0.7;
			// Execute the actual adapter query; real native pg_sleep delays its settlement.
			// The result includes a match on batch 1, so a timeout must discard it.
			const pending = (async () => {
				const rows = await unsafe(query);
				await unsafe(`SELECT pg_sleep(${delay}) /* rank_text_deadline_probe */`);
				return rows;
			})().finally(() => {
				settled++;
			});
			native.push(pending);
			return pending;
		}) as typeof reader.unsafe;
		reader.end = (async (options) => {
			ended++;
			await end(options);
		}) as typeof reader.end;
		try {
			await sql.unsafe(
				`INSERT INTO work_items (id,type,title,status,node) VALUES ${Array.from({ length: 503 }, (_, i) => `('task.${300000 + i}','task','${i === 0 || i === 502 ? "needle" : "absent"}','needs_design','deadline-native')`).join(",")}`,
			);
			const adapter = new DoltgresWorkItemAdapter(writer, {
				readClient: reader,
				readConnectionBudget: 2,
				queryTimeoutMs: 500,
			});
			const list = adapter.list({
				node: "deadline-native",
				text: "needle",
				limit: 1,
			});
			const rejected = expect(list).rejects.toBeInstanceOf(WorkItemsBusyError);
			await firstStarted;
			const queued =
				mode === "admission"
					? adapter.get(toWorkItemId("task.300000")).catch((error) => error)
					: undefined;
			await rejected;
			expect(batches).toBe(mode === "native" ? 2 : 1);
			expect(ended).toBe(0); // A pending native operation retains its generation.
			const captured = batches;
			await Promise.allSettled(native);
			await queued;
			expect(settled).toBe(native.length);
			expect(batches).toBe(captured); // No later text batch dispatch after expiry.
			await expect.poll(() => ended).toBe(1);
			console.info(
				"rank_query_text_deadline",
				JSON.stringify({
					image: DOLTGRES_IMAGE,
					mode,
					batches,
					settled,
					ended,
					queryTimeoutMs: 500,
				}),
			);
		} finally {
			await Promise.allSettled(native);
			await Promise.allSettled([writer.end({ timeout: 5 }), end({ timeout: 5 })]);
			await sql.unsafe("DELETE FROM work_items WHERE node='deadline-native'");
		}
	});

	it("creates, lists, patches, and retains versioned content through Dolt branches", async () => {
		const createWorkItemClient = () =>
			postgres(dbUrl, { max: 1, fetch_types: false });
		// An EXPLICIT read pool, so `recreateClient` below stays a pure
		// write-pool factory and `sql` keeps tracking the write pool — which the
		// pool-death scenario further down depends on. The 0.1.7 derivation path
		// (no readClient, pool built from recreateClient) is covered in the unit
		// lane; mixing it in here would mean `sql` sometimes pointed at the read
		// pool and the pool-death assertions would kill the wrong connection.
		const readSql = createWorkItemClient();
		const createAdapter = () =>
			new DoltgresWorkItemAdapter(sql, {
				logger: stageLogger,
				lockWaitMs: 250,
				lockRetryMs: 25,
				queryTimeoutMs: 5_000,
				readClient: readSql,
				recreateReadClient: createWorkItemClient,
				recreateClient: () => {
					sql = createWorkItemClient();
					return sql;
				},
			});
		let adapter = createAdapter();
		const id = toWorkItemId("task.9501");
		const principalId = "doltgres-acceptance-agent";
		const searchId = toWorkItemId("task.9500");

		await adapter.create(
			{
				id: searchId,
				type: "task",
				title: "Out-of-line text search",
				summary: `prefix ${"x".repeat(8_000)} panic-proof-needle`,
			},
			{ actor: principalId },
		);
		await expect(
			adapter.list({ text: "PANIC-PROOF-NEEDLE" }),
		).resolves.toMatchObject({
			items: [expect.objectContaining({ id: searchId })],
		});

		const created = await adapter.create(
			{ id, type: "task", title: "Doltgres acceptance" },
			{ actor: principalId },
		);
		expect(created.id).toBe(id);
		expect((await adapter.list({ ids: [id] })).items).toHaveLength(1);

		const patched = await adapter.patch(
			{ reason: "test change", id, set: { title: "Doltgres accepted" } },
			{ actor: principalId },
		);
		expect(patched.title).toBe("Doltgres accepted");

		// bug.5358's core guarantee, against a REAL held lock: a write holding
		// the global work-items lock must not take reads down with it. Before
		// 0.1.7 this same lock made `get` reject with WorkItemsBusyError, because
		// reads shared the write lane. The write lane still fails closed — the
		// `patch` below proves that on the same held lock.
		const blocker = createWorkItemClient();
		try {
			await blocker.unsafe("SELECT pg_advisory_lock(5001001)");
			await expect(adapter.get(id)).resolves.toMatchObject({ id });
			await expect(
				adapter.patch({ reason: "test change", id, set: { title: "blocked" } }, { actor: principalId }),
			).rejects.toBeInstanceOf(WorkItemsBusyError);
		} finally {
			await blocker
				.unsafe("SELECT pg_advisory_unlock(5001001)")
				.catch(() => undefined);
			await blocker.end({ timeout: 0 });
		}

		// The common scope used by knowledge and work items must cover the
		// whole write, even while a different client holds a database-only guard.
		const scopedBlocker = createWorkItemClient();
		await scopedBlocker.unsafe("SELECT 1");
		const scopedSession = await scopedBlocker.reserve();
		const writerGuard = await acquireDoltWriterLocks(scopedSession, {
			protocol: "database",
		});
		try {
			await expect(adapter.get(id)).resolves.toMatchObject({ id });
			await expect(
				adapter.patch({ reason: "test change", id, set: { title: "scoped blocked" } }, { actor: principalId }),
			).rejects.toBeInstanceOf(WorkItemsBusyError);
		} finally {
			await writerGuard.release();
			scopedSession.release();
			await scopedBlocker.end({ timeout: 0 });
		}

		const maintenance = createWorkItemClient();
		try {
			await maintenance.unsafe(
				"SELECT dolt_checkout('-b', 'work-item-op/acceptance-orphan', 'main')",
			);
			await maintenance.unsafe("SELECT dolt_checkout('main')");
		} finally {
			await maintenance.end({ timeout: 0 });
		}

		const oldPool = sql;
		const oldPid = Number(
			(await oldPool.unsafe("SELECT pg_backend_pid() AS pid"))[0]?.pid,
		);
		const lockHolder = createWorkItemClient();
		try {
			await lockHolder.unsafe("SELECT pg_advisory_lock(9501002)");
			const blockedQuery = oldPool.unsafe("SELECT pg_advisory_lock(9501002)");
			const blockedResult = blockedQuery.then(
				() => undefined,
				(error) => error,
			);
			await new Promise((resolve) => setTimeout(resolve, 50));
			// Only a write can observe this write-pool transport loss. It must
			// quarantine its native capacity while the independent reader serves.
			const recoveryAttempt = adapter.patch(
				{ reason: "test change", id, set: { title: "pool death" } },
				{ actor: principalId },
			);
			const destroyTimer = setTimeout(() => {
				void oldPool.end({ timeout: 0 });
			}, 100);
			await expect(blockedResult).resolves.toBeInstanceOf(Error);
			await expect(recoveryAttempt).rejects.toBeInstanceOf(WorkItemsBusyError);
			clearTimeout(destroyTimer);
		} finally {
			await oldPool.end({ timeout: 0 });
			await lockHolder
				.unsafe("SELECT pg_advisory_unlock(9501002)")
				.catch(() => undefined);
			await lockHolder.end({ timeout: 0 });
		}
		// bug.0042: the adapter's own probe never reached the server — it queued
		// behind a foreign statement when the pool died — so it owns no native
		// state. The failure stays retryable and nothing is held; the adapter
		// replaced its writer pool, so the very next write is admitted.
		expect(adapter.writerHealth()).toEqual({ state: "available" });
		await expect(
			adapter.patch({ reason: "test change", id, set: { title: "fresh writer" } }, { actor: principalId }),
		).resolves.toMatchObject({ id, title: "fresh writer" });
		// The test still waits for the old native session to depart before it
		// rebuilds the adapter for the remaining scenarios.
		await expect
			.poll(
				async () =>
					(
						await readSql.unsafe(
							`SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid = ${oldPid}`,
						)
					).length,
				{ timeout: 3_000 },
			)
			.toBe(0);
		sql = createWorkItemClient();
		adapter = createAdapter();

		// Reads kept serving throughout — including while the write pool was
		// dead, which is the bug.5358 guarantee.
		await expect(adapter.get(id)).resolves.toMatchObject({ id });
		// ...and an explicit replacement after native absence sweeps the
		// orphan branch. Sweeping is a branch mutation, so it belongs to the
		// write plane (COMMAND_QUERY_SEPARATION); a read used to do it here only
		// because a read used to take the write lock.
		await expect(
			adapter.patch({ reason: "test change", id, set: { title: "Doltgres accepted" } }, { actor: principalId }),
		).resolves.toMatchObject({ id, title: "Doltgres accepted" });
		const verifier = createWorkItemClient();
		try {
			await expect(
				verifier.unsafe(
					"SELECT name FROM dolt.branches WHERE name = 'work-item-op/acceptance-orphan'",
				),
			).resolves.toHaveLength(0);
		} finally {
			await verifier.end({ timeout: 0 });
		}

		await expect(adapter.delete(id, { actor: principalId })).rejects.toMatchObject({
			name: "WorkItemDeletionRetiredError",
		});
		await adapter.patch({ reason: "test change", id, set: { status: "cancelled" } }, { actor: principalId });
		await adapter.patch(
			{ reason: "test change", id: searchId, set: { status: "cancelled" } },
			{ actor: principalId },
		);
		await expect(adapter.get(id)).resolves.toMatchObject({
			id,
			status: "cancelled",
		});
		await readSql.end({ timeout: 0 });
	}, 60_000);

	// task.5284 (story.5096): `patch` honors `expectedRevision` as a real
	// compare-and-set. Since bug.0019 the adapter does not gate on creator
	// equality: any principal the door admitted may patch any field, and the
	// creator column stays unchanged. Refusals leave `main` untouched.
	it("compare-and-sets patch on expectedRevision and admits a non-creator principal on any field", async () => {
		const casSql = postgres(dbUrl, { max: 1, fetch_types: false });
		const casReadSql = postgres(dbUrl, { max: 1, fetch_types: false });
		const adapter = new DoltgresWorkItemAdapter(casSql, {
			readClient: casReadSql,
			logger: stageLogger,
			lockWaitMs: 250,
			lockRetryMs: 25,
			queryTimeoutMs: 5_000,
		});
		const id = toWorkItemId("task.9503");
		const creator = "doltgres-cas-creator";
		const collaborator = "doltgres-cas-collaborator";
		const mainHash = async () =>
			String(
				(await casSql.unsafe("SELECT dolt_hashof('main') AS hash"))[0]?.hash ?? "",
			);
		try {
			const created = await adapter.create(
				{ id, type: "task", title: "CAS me", priority: 3, rank: 9 },
				{ actor: creator },
			);
			// Matching expectedRevision lands and bumps the revision by one.
			const casPatched = await adapter.patch(
				{ reason: "test change", id, expectedRevision: created.revision, set: { title: "CAS landed" } },
				{ actor: creator },
			);
			expect(casPatched).toMatchObject({
				id,
				title: "CAS landed",
				revision: created.revision + 1,
			});

			// Stale expectedRevision: conflict, nothing written.
			const beforeStale = await mainHash();
			await expect(
				adapter.patch(
					{ reason: "test change", id, expectedRevision: created.revision, set: { title: "stale" } },
					{ actor: creator },
				),
			).rejects.toBeInstanceOf(WorkItemRevisionConflictError);
			expect(await mainHash()).toBe(beforeStale);
			await expect(adapter.get(id)).resolves.toMatchObject({
				title: "CAS landed",
				revision: casPatched.revision,
			});

			// A non-creator may set the triage fields, attributed to itself.
			const triaged = await adapter.patch(
				{
					reason: "test change",
					id,
					expectedRevision: casPatched.revision,
					set: { priority: 0, rank: 1, labels: ["triaged"] },
				},
				{ actor: collaborator },
			);
			expect(triaged).toMatchObject({
				priority: 0,
				rank: 1,
				labels: ["triaged"],
				revision: casPatched.revision + 1,
			});
			await expect(
				casSql.unsafe(
					`SELECT commit_hash FROM dolt.commits WHERE message = 'work-items: patch ${id} by actor:${collaborator}\nReason: test change'`,
				),
			).resolves.toHaveLength(1);

			// ...and so may a non-creator naming any other field (bug.0019): the
			// door's authorize() decided; the creator stays attribution.
			await expect(
				adapter.patch(
					{ reason: "test change", id, set: { priority: 5, title: "renamed by collaborator" } },
					{ actor: collaborator },
				),
			).resolves.toMatchObject({
				priority: 5,
				title: "renamed by collaborator",
				revision: triaged.revision + 1,
			});

			// The creator's unconditioned patch is unchanged.
			await expect(
				adapter.patch({ reason: "test change", id, set: { title: "creator unconditioned" } }, { actor: creator }),
			).resolves.toMatchObject({
				title: "creator unconditioned",
				revision: triaged.revision + 2,
			});
			await expect(
				casSql.unsafe(
					"SELECT name FROM dolt.branches WHERE name LIKE 'work-item-op/%'",
				),
			).resolves.toHaveLength(0);
		} finally {
			await casReadSql.end({ timeout: 0 });
			await casSql.end({ timeout: 0 });
		}
	}, 60_000);

	it("stores moves with a baseline pinned once, through the real work_items column (story.0033)", async () => {
		const movesSql = postgres(dbUrl, { max: 1, fetch_types: false });
		const movesReadSql = postgres(dbUrl, { max: 1, fetch_types: false });
		const OBS_1 = "11111111-1111-4111-8111-111111111111";
		const OBS_2 = "22222222-2222-4222-8222-222222222222";
		const observations = [OBS_1, OBS_2];
		const baselineCalls: string[] = [];
		const adapter = new DoltgresWorkItemAdapter(movesSql, {
			readClient: movesReadSql,
			logger: stageLogger,
			lockWaitMs: 250,
			lockRetryMs: 25,
			queryTimeoutMs: 5_000,
			entryResolver: {
				resolve: async (refs, rule) => {
					expect(rule).toBe("metric");
					return refs.map((ref) => ({
						id: ref.id,
						commit: "a".repeat(32),
						plane: "main" as const,
					}));
				},
			},
			metricBaseline: {
				latestObservationId: async (metricId) => {
					baselineCalls.push(metricId);
					return observations.shift() ?? null;
				},
			},
		});
		const id = toWorkItemId("task.9507");
		const principal = "doltgres-moves-writer";
		try {
			await adapter.create({ id, type: "task", title: "Move a metric" }, { actor: principal });
			await expect(adapter.get(id)).resolves.not.toHaveProperty("moves");

			const first = await adapter.patch(
				{
					id,
					reason: "this change should raise the ratio",
					set: { moves: [{ metricId: "convergence-ratio", direction: "up" }] },
				},
				{ actor: principal },
			);
			expect(first.moves).toEqual([
				{ metricId: "convergence-ratio", direction: "up", baselineObservationId: OBS_1 },
			]);
			await expect(adapter.get(id)).resolves.toMatchObject({ moves: first.moves });

			// A direction change keeps the pinned baseline; no new baseline read.
			const second = await adapter.patch(
				{
					id,
					reason: "direction corrected",
					set: { moves: [{ metricId: "convergence-ratio", direction: "down" }] },
				},
				{ actor: principal },
			);
			expect(second.moves).toEqual([
				{ metricId: "convergence-ratio", direction: "down", baselineObservationId: OBS_1 },
			]);
			expect(baselineCalls).toEqual(["convergence-ratio"]);

			// [] clears it; adding the metric back pins a new baseline.
			await expect(
				adapter.patch({ id, reason: "moves nothing after all", set: { moves: [] } }, { actor: principal }),
			).resolves.toMatchObject({ moves: [] });
			const third = await adapter.patch(
				{
					id,
					reason: "moves it again",
					set: { moves: [{ metricId: "convergence-ratio", direction: "up" }] },
				},
				{ actor: principal },
			);
			expect(third.moves).toEqual([
				{ metricId: "convergence-ratio", direction: "up", baselineObservationId: OBS_2 },
			]);
			// A create names its metric when it is filed: validated, baselined once (none left: null), stored.
			const filedId = toWorkItemId("task.9508");
			const filed = await adapter.create(
				{
					id: filedId,
					type: "task",
					title: "Filed with a metric",
					moves: [{ metricId: "deploy-first-try-7d", direction: "up" }],
				},
				{ actor: principal },
			);
			expect(filed.moves).toEqual([
				{ metricId: "deploy-first-try-7d", direction: "up", baselineObservationId: null },
			]);
			await expect(adapter.get(filedId)).resolves.toMatchObject({ moves: filed.moves });
			await expect(
				movesSql.unsafe("SELECT name FROM dolt.branches WHERE name LIKE 'work-item-op/%'"),
			).resolves.toHaveLength(0);
		} finally {
			await movesReadSql.end({ timeout: 0 });
			await movesSql.end({ timeout: 0 });
		}
	}, 60_000);

	it("inserts, lists and reads the latest review artifact of each kind through the real work_item_artifacts table (task.0028)", async () => {
		const writerSql = postgres(dbUrl, { max: 1, fetch_types: false });
		const readerSql = postgres(dbUrl, { max: 1, fetch_types: false });
		const adapter = new DoltgresWorkItemAdapter(writerSql, {
			readClient: readerSql,
			logger: stageLogger,
			lockWaitMs: 250,
			lockRetryMs: 25,
			queryTimeoutMs: 5_000,
		});
		// An id no other case in this shared database creates (task.9508 belongs to the moves case).
		const itemId = "task.9530";
		const pr = "https://github.com/cogni-dao/node-template/pull/352";
		const rows = [
			{
				tweak: "ARTIFACTS ROUTE",
				human: "\u2014",
				ai: "\u{1F7E2}",
				loki: "\u{1F7E2}",
				trace: "\u2014",
				overall: "\u{1F7E2} PASS",
			},
			{
				tweak: "ITEM READ",
				human: "\u{1F7E1}",
				ai: "\u{1F7E1}",
				loki: "\u{1F7E1}",
				trace: "\u2014",
				overall: "\u{1F7E1} UNPROVEN",
				reason: "no storageState; it's \"quoted\"",
			},
		];
		try {
			await adapter.create(
				{ id: toWorkItemId(itemId), type: "task", title: "Review me" },
				{ actor: "artifact-creator" },
			);
			// Triage: no url, a one-line note; the item's revision is stamped by the server (0 at create).
			const triage = await adapter.artifacts.insert({
				itemId,
				kind: "triage",
				subject: `work:${itemId}`,
				verdict: "implement",
				note: "Measurement gap: no KPI reads artifacts yet",
				attribution: { actor: "artifact-router" },
			});
			expect(triage).toMatchObject({ seq: 1, itemRevision: 0, kind: "triage", verdict: "implement" });
			expect(triage.url).toBeUndefined();
			await adapter.patch(
				{
					reason: "Move the item so the next artifact stamps a later revision.",
					id: toWorkItemId(itemId),
					set: { title: "Review me, revised" },
				},
				{ actor: "artifact-creator" },
			);
			// A review with a body and no url (an inbox has no comment surface); the revision follows the patch.
			const review = await adapter.artifacts.insert({
				itemId,
				kind: "implementation_review",
				subject: `${pr}@${"a".repeat(40)}`,
				verdict: "request_changes",
				body: "Full review: it's \"two\" findings.\nSecond line \u{1F534}",
				note: "Rename the route",
				attribution: { actor: "artifact-reviewer" },
			});
			expect(review).toMatchObject({
				itemId,
				seq: 2,
				itemRevision: 1,
				kind: "implementation_review",
				verdict: "request_changes",
				author: "artifact-reviewer",
				note: "Rename the route",
				body: "Full review: it's \"two\" findings.\nSecond line \u{1F534}",
			});
			expect(review.rows).toBeUndefined();
			expect(review.url).toBeUndefined();
			expect(review.id).toMatch(/^wia-/);
			const first = await adapter.artifacts.insert({
				itemId,
				kind: "validation",
				subject: `${pr}@${"a".repeat(40)}`,
				verdict: "fail",
				rows: [{ ...rows[0]!, overall: "\u{1F534} FAIL", ai: "\u{1F534}" }] as never,
				url: `${pr}#issuecomment-2`,
				attribution: { actor: "artifact-validator" },
			});
			const second = await adapter.artifacts.insert({
				itemId,
				kind: "validation",
				subject: `${pr}@${"b".repeat(40)}`,
				verdict: "notes",
				rows: rows as never,
				url: `${pr}#issuecomment-3`,
				attribution: { actor: "artifact-validator" },
			});
			// The sequence is per item and gapless: 1, 2, 3, 4.
			expect([triage.seq, review.seq, first.seq, second.seq]).toEqual([1, 2, 3, 4]);
			// Emoji jsonb comes back losslessly, quotes included, through RETURNING and a read.
			expect(second.rows).toEqual(rows);
			// An approve then a request_changes at the SAME item revision: the later seq decides, not the clock.
			const inbox = `knowledge:contrib-artifact-case@${"0".repeat(32)}`;
			const approved = await adapter.artifacts.insert({
				itemId,
				kind: "design_review",
				subject: inbox,
				verdict: "approve",
				body: "Looks right.",
				attribution: { actor: "artifact-reviewer" },
			});
			const changed = await adapter.artifacts.insert({
				itemId,
				kind: "design_review",
				subject: inbox,
				verdict: "request_changes",
				body: "One more thing.",
				attribution: { actor: "artifact-reviewer" },
			});
			expect([approved.seq, changed.seq]).toEqual([5, 6]);
			expect(changed.itemRevision).toBe(approved.itemRevision);

			const listed = await adapter.artifacts.list(itemId);
			expect(listed.map((a) => a.seq)).toEqual([6, 5, 4, 3, 2, 1]);
			expect(listed.map((a) => a.id)).toEqual([
				changed.id,
				approved.id,
				second.id,
				first.id,
				review.id,
				triage.id,
			]);
			expect(listed.find((a) => a.id === second.id)?.rows).toEqual(rows);
			// The list carries the body.
			expect(listed.find((a) => a.id === review.id)?.body).toBe(review.body);

			// One query returns the newest of each kind that exists; kinds with none are absent.
			const latest = await adapter.artifacts.latest(itemId);
			expect(latest.map((a) => a.kind).sort()).toEqual([
				"design_review",
				"implementation_review",
				"triage",
				"validation",
			]);
			expect(latest.find((a) => a.kind === "design_review")).toMatchObject({
				id: changed.id,
				verdict: "request_changes",
				seq: 6,
			});
			expect(latest.find((a) => a.kind === "validation")?.id).toBe(second.id);
			// The item read's query never selects the review body.
			for (const artifact of latest) expect(artifact.body).toBeUndefined();
			expect(latest.find((a) => a.kind === "implementation_review")).toMatchObject({
				note: "Rename the route",
				itemRevision: 1,
			});
			expect(await adapter.artifacts.latest("task.9998")).toEqual([]);

			// story.0058, refs first: highest seq first, below a cursor, never a review body; a validation keeps its rows for passGrade.
			const refs = await adapter.artifacts.refs(itemId, { limit: 3 });
			expect(refs.map((a) => a.seq)).toEqual([6, 5, 4]);
			for (const ref of refs) expect(ref.body).toBeUndefined();
			expect(refs.find((a) => a.id === second.id)?.rows).toEqual(rows);
			const olderRefs = await adapter.artifacts.refs(itemId, { before: 4, limit: 21 });
			expect(olderRefs.map((a) => a.seq)).toEqual([3, 2, 1]);
			expect(olderRefs.find((a) => a.id === review.id)?.rows).toBeUndefined();
			// One artifact in full, only through its own item.
			expect(await adapter.artifacts.get(itemId, review.id)).toMatchObject({ body: review.body });
			expect(await adapter.artifacts.get("task.9998", review.id)).toBeNull();
			// History pages by (date, commit): page sizes cut exactly, the cursor continues strictly older, a foreign cursor throws.
			const all = await adapter.history(toWorkItemId(itemId));
			expect(all.length).toBeGreaterThanOrEqual(2);
			const head = await adapter.historyPage(toWorkItemId(itemId), { limit: 1 });
			expect(head.entries.map((e) => e.commit)).toEqual([all[0]!.commit]);
			expect(head.nextCursor).toBe(all[0]!.commit);
			const rest = await adapter.historyPage(toWorkItemId(itemId), { cursor: head.nextCursor!, limit: 20 });
			expect(rest.entries.map((e) => e.commit)).toEqual(all.slice(1).map((e) => e.commit));
			expect(rest.nextCursor).toBeNull();
			await expect(
				adapter.historyPage(toWorkItemId(itemId), { cursor: "0".repeat(32), limit: 20 }),
			).rejects.toMatchObject({ name: "HistoryCursorUnknownError" });

			// Insert-only on the real engine: every artifact is one Dolt commit with its actor, reason and id;
			// recording moved nothing on the item beyond the one patch above.
			const log = await writerSql.unsafe(
				// The Artifact: line is followed by the Seq: line, so the pattern must not end at the id.
				`SELECT message FROM dolt_log WHERE message LIKE '%Artifact: ${second.id}%'`,
			);
			expect(log).toHaveLength(1);
			expect(String(log[0]?.message)).toBe(
				`work-items: artifact ${itemId} by actor:artifact-validator\nReason: Record validation artifact with verdict notes\nArtifact: ${second.id}\nSeq: 4`,
			);
			await expect(adapter.get(toWorkItemId(itemId))).resolves.toMatchObject({
				revision: 1,
				title: "Review me, revised",
				status: "needs_triage",
			});
			expect(await writerSql.unsafe("SELECT * FROM dolt_status")).toHaveLength(0);
		} finally {
			await Promise.all([
				writerSql.end({ timeout: 0 }),
				readerSql.end({ timeout: 0 }),
			]);
		}
	}, 60_000);

	it("resolves the metric rule on real Doltgres: main only, AS OF a pinned hash, spec present and not deprecated (story.0033)", async () => {
		const ksSql = postgres(dbUrl, { max: 1, fetch_types: false });
		try {
			const row = (id: string, status: string, spec: string | null) =>
				`(${literal(id)}, 'strategy', ${literal(id)}, 'body', 'guide', 'agent', ${literal(status)}, ${
					spec === null ? "NULL" : `${literal(spec)}::jsonb`
				})`;
			await ksSql.unsafe(
				`INSERT INTO knowledge (id, domain, title, content, entry_type, source_type, status, metric_spec) VALUES ${[
					row("moves-live-metric", "established", '{"calculatorId":"work.count@1"}'),
					row("moves-draft-metric", "draft", '{"calculatorId":"work.count@1"}'),
					row("moves-old-metric", "deprecated", '{"calculatorId":"work.count@1"}'),
					row("moves-plain-atom", "established", null),
				].join(", ")}`,
			);
			await ksSql.unsafe("SELECT dolt_add('knowledge')");
			await ksSql.unsafe("SELECT dolt_commit('-m', 'metric rule fixtures')");
			const mainHash = String(
				(await ksSql.unsafe("SELECT dolt_hashof('main') AS hash"))[0]?.hash ?? "",
			);
			const resolver = createDoltgresEntryResolver(ksSql);
			const signal = new AbortController().signal;

			await expect(
				resolver.resolve(
					[{ id: "moves-live-metric" }, { id: "moves-draft-metric" }],
					"metric",
					signal,
				),
			).resolves.toEqual([
				{ id: "moves-live-metric", commit: mainHash, plane: "main" },
				{ id: "moves-draft-metric", commit: mainHash, plane: "main" },
			]);
			// No spec, deprecated and absent all read as unresolved, by id.
			const refused = resolver.resolve(
				[
					{ id: "moves-live-metric" },
					{ id: "moves-plain-atom" },
					{ id: "moves-old-metric" },
					{ id: "moves-ghost" },
				],
				"metric",
				signal,
			);
			await expect(refused).rejects.toMatchObject({
				name: "EntryUnresolvedError",
				ids: ["moves-plain-atom", "moves-old-metric", "moves-ghost"],
			});
			// The same atom still resolves under the cite rule: only the metric rule needs a spec.
			await expect(
				resolver.resolve([{ id: "moves-plain-atom" }], "cite", signal),
			).resolves.toHaveLength(1);
		} finally {
			await ksSql.end({ timeout: 0 });
		}
	}, 60_000);

	it("serves reads past an unprovable operation branch and quarantines it so writes recover", async () => {
		const branch = "work-item-op/component-unreachable";
		const maintenance = postgres(dbUrl, { max: 1, fetch_types: false });
		try {
			await maintenance.unsafe(
				`SELECT dolt_checkout('-b', '${branch}', 'main')`,
			);
			await maintenance.unsafe(
				"INSERT INTO work_items (id, type, title, status, node, created_by_principal_id) VALUES ('task.9599', 'task', 'Unreachable evidence', 'needs_implement', 'shared', 'component-agent')",
			);
			await maintenance.unsafe(
				"SELECT dolt_commit('-Am', 'component unreachable evidence')",
			);
			await maintenance.unsafe("SELECT dolt_checkout('main')");

			const adapter = new DoltgresWorkItemAdapter(sql, {
				recreateReadClient: () =>
					postgres(dbUrl, { max: 2, fetch_types: false }),
				logger: stageLogger,
				lockWaitMs: 250,
				lockRetryMs: 25,
			});
			// bug.5358: an unprovable branch must not take reads down. The read is
			// served from committed `main` — which does not carry task.9599, so null
			// is the correct answer — while the evidence branch stays untouched.
			// Reads still fail closed on lock contention and on a destroyed
			// connection; both are asserted above. Only branch-proof residue is
			// tolerated.
			await expect(adapter.get(toWorkItemId("task.9599"))).resolves.toBeNull();
			await expect(
				maintenance.unsafe(
					`SELECT name FROM dolt.branches WHERE name = '${branch}'`,
				),
			).resolves.toHaveLength(1);

			// CONTRACT CHANGE, deliberate (bug.5358). This case previously asserted
			// that the write stays 503 forever. That is what made operator
			// production unwritable: nothing deletes this ref, the sweep re-walks
			// `dolt.branches` on every request, and no restart clears it — 88
			// consecutive write 503s over two hours while reads stayed 200.
			//
			// The safety property is unchanged: the write still does not build on
			// unproven evidence. Instead the ref is RENAMED out of the swept
			// namespace, so its commits survive byte-for-byte for a human to
			// merge, and the write then proceeds. Here it proceeds to a genuine
			// "not found", because committed `main` does not carry task.9599 —
			// which is exactly the point: the branch no longer decides the
			// outcome.
			await expect(
				adapter.patch(
					{
						reason: "test change",
						id: toWorkItemId("task.9599"),
						set: { title: "must not land" },
					},
					{ actor: "component-agent" },
				),
			).rejects.toThrow(/Work item not found/);
			// Parked, never deleted: gone from the op namespace, present under
			// quarantine with its row intact.
			await expect(
				maintenance.unsafe(
					`SELECT name FROM dolt.branches WHERE name = '${branch}'`,
				),
			).resolves.toHaveLength(0);
			const quarantined = `work-item-quarantine/${branch.slice(
				"work-item-op/".length,
			)}`;
			await expect(
				maintenance.unsafe(
					`SELECT name FROM dolt.branches WHERE name = '${quarantined}'`,
				),
			).resolves.toHaveLength(1);
			// Proving the ROW survived is the point of quarantine. Doltgres is
			// Postgres dialect, so MySQL backtick branch-qualification does not
			// parse; check the branch out on the maintenance session instead.
			await maintenance.unsafe(`SELECT dolt_checkout('${quarantined}')`);
			await expect(
				maintenance.unsafe("SELECT id FROM work_items WHERE id = 'task.9599'"),
			).resolves.toHaveLength(1);
			await maintenance.unsafe("SELECT dolt_checkout('main')");

			// `branch` no longer exists — quarantine renamed it — so drop the
			// quarantined ref to prove a clean store still reads null.
			await maintenance.unsafe(`SELECT dolt_branch('-D', '${quarantined}')`);
			await expect(adapter.get(toWorkItemId("task.9599"))).resolves.toBeNull();
		} finally {
			await maintenance
				.unsafe("SELECT dolt_checkout('main')")
				.catch(() => undefined);
			await maintenance
				.unsafe(`SELECT dolt_branch('-D', '${branch}')`)
				.catch(() => undefined);
			await maintenance
				.unsafe(
					`SELECT dolt_branch('-D', 'work-item-quarantine/${branch.slice("work-item-op/".length)}')`,
				)
				.catch(() => undefined);
			await maintenance.end({ timeout: 0 });
		}
	}, 60_000);

	it("commits only work_items while preserving and deterministically cleaning dirty knowledge", async () => {
		const adapter = new DoltgresWorkItemAdapter(sql, {
			recreateReadClient: () => postgres(dbUrl, { max: 2, fetch_types: false }),
			logger: stageLogger,
			lockWaitMs: 250,
			lockRetryMs: 25,
			queryTimeoutMs: 5_000,
		});
		const id = toWorkItemId("task.9502");
		const knowledgeId = "component-dirty-knowledge";
		const knowledgeBranch = "knowledge-component-dirty";
		const principalId = "doltgres-scoped-staging-agent";
		const knowledgeSql = postgres(dbUrl, { max: 1, fetch_types: false });
		let knowledgeSession:
			| Awaited<ReturnType<typeof knowledgeSql.reserve>>
			| undefined;
		let workItemCreated = false;
		let before = "";
		let beforeBranches: ReadonlyArray<Record<string, unknown>> = [];
		let beforeStatus: ReadonlyArray<Record<string, unknown>> = [];

		try {
			const beforeRows = await sql.unsafe("SELECT dolt_hashof('main') AS hash");
			before = String(beforeRows[0]?.hash ?? "");
			expect(before).not.toBe("");
			beforeBranches = await sql.unsafe(
				"SELECT name, hash FROM dolt.branches ORDER BY name",
			);
			beforeStatus = await sql.unsafe(
				"SELECT table_name, staged FROM dolt.status ORDER BY table_name",
			);
			// Pin checkout, dirty write, assertions, and cleanup to one Dolt session.
			// A max:1 pool limits concurrency but does not itself reserve a session.
			await knowledgeSql.unsafe("SELECT 1 AS knowledge_ready");
			knowledgeSession = await knowledgeSql.reserve();
			await knowledgeSession.unsafe(
				`SELECT dolt_checkout('-b', '${knowledgeBranch}', 'main')`,
			);
			await knowledgeSession.unsafe(
				`INSERT INTO knowledge (id, domain, title, content, source_type) VALUES ('${knowledgeId}', 'shared', 'Dirty fixture', 'Must remain outside work-item commit', 'agent')`,
			);

			await adapter.create(
				{ id, type: "task", title: "Scoped staging acceptance" },
				{ actor: principalId },
			);
			workItemCreated = true;

			const afterRows = await sql.unsafe("SELECT dolt_hashof('main') AS hash");
			const after = String(afterRows[0]?.hash ?? "");
			expect(after).not.toBe(before);
			await expect(
				sql.unsafe(
					`SELECT * FROM dolt_diff('${before}', '${after}', 'knowledge')`,
				),
			).resolves.toHaveLength(0);
			await expect(
				knowledgeSession.unsafe(
					`SELECT table_name FROM dolt.status WHERE table_name = 'public.knowledge'`,
				),
			).resolves.toHaveLength(1);
			await expect(
				knowledgeSession.unsafe(
					`SELECT id FROM knowledge WHERE id = '${knowledgeId}'`,
				),
			).resolves.toHaveLength(1);
		} finally {
			if (workItemCreated) {
				await adapter
					.patch({ reason: "test change", id, set: { status: "cancelled" } }, { actor: principalId })
					.catch(() => undefined);
			}
			if (knowledgeSession) {
				await knowledgeSession
					.unsafe("SELECT dolt_reset('--hard', 'HEAD')")
					.catch(() => undefined);
				await knowledgeSession
					.unsafe("SELECT dolt_checkout('main')")
					.catch(() => undefined);
				await knowledgeSession
					.unsafe(`SELECT dolt_branch('-D', '${knowledgeBranch}')`)
					.catch(() => undefined);
				knowledgeSession.release();
			}
			await knowledgeSql.end({ timeout: 0 });
			await sql.unsafe("SELECT dolt_checkout('main')").catch(() => undefined);
			if (before) {
				await sql.unsafe(`SELECT dolt_reset('--hard', '${before}')`);
			}
			await expect(
				sql.unsafe("SELECT dolt_hashof('main') AS hash"),
			).resolves.toEqual([{ hash: before }]);
			await expect(
				sql.unsafe("SELECT name, hash FROM dolt.branches ORDER BY name"),
			).resolves.toEqual(beforeBranches);
			await expect(
				sql.unsafe(
					"SELECT table_name, staged FROM dolt.status ORDER BY table_name",
				),
			).resolves.toEqual(beforeStatus);
		}
	}, 60_000);
	it("a timed-out GET preserves healthy old and new readers while draining its own generation", async () => {
		const clients: Sql[] = [];
		const nativeReads: PromiseLike<unknown>[] = [];
		const createReader = () => {
			const client = postgres(dbUrl, { max: 2, fetch_types: false });
			const unsafe = client.unsafe.bind(client);
			client.unsafe = ((query: string) => {
				const pending = query.includes("task.9001")
					? unsafe("SELECT pg_sleep(3)").then(() => [])
					: query.includes("task.9002")
						? unsafe("SELECT pg_sleep(0.5)").then(() => [])
						: unsafe(query);
				nativeReads.push(pending);
				return pending;
			}) as typeof client.unsafe;
			clients.push(client);
			return client;
		};
		const writer = postgres(dbUrl, { max: 1, fetch_types: false });
		const reader = createReader();
		try {
			await reader.unsafe("SELECT 1");
			const adapter = new DoltgresWorkItemAdapter(writer, {
				readClient: reader,
				recreateReadClient: createReader,
				queryTimeoutMs: 1_000,
				readConnectionBudget: 4,
			});
			const first = adapter
				.get(toWorkItemId("task.9001"))
				.catch((error) => error);
			await new Promise((resolve) => setTimeout(resolve, 600));
			const healthyOld = adapter.get(toWorkItemId("task.9002"));
			expect(await first).toBeInstanceOf(WorkItemsBusyError);
			await expect(adapter.get(toWorkItemId("task.9003"))).resolves.toBeNull();
			await expect(healthyOld).resolves.toBeNull();
			expect(clients).toHaveLength(2);
			// The expired read does not destroy siblings or poison the replacement.
			await new Promise((resolve) => setTimeout(resolve, 1_100));
			await expect(adapter.get(toWorkItemId("task.9003"))).resolves.toBeNull();
		} finally {
			await Promise.allSettled(nativeReads);
			await Promise.all([
				writer.end({ timeout: 0 }),
				...clients.map((client) => client.end({ timeout: 0 })),
			]);
		}
	}, 5_000);
	it("ends hung reader generations at once and serves reads before their native queries settle (bug.0115)", async () => {
		// Design rule 8: a generation whose only in-flight read passed its deadline is ended at
		// once, so hung native reads never hold the reader lane until restart (poly, 2026-12-19).
		const clients: Sql[] = [];
		const native: Promise<unknown>[] = [];
		let ended = 0;
		const writer = postgres(dbUrl, { max: 1, fetch_types: false });
		const reader = () => {
			const client = postgres(dbUrl, { max: 1, fetch_types: false });
			const unsafe = client.unsafe.bind(client);
			const end = client.end.bind(client);
			client.unsafe = ((query: string) => {
				if (!query.includes("task.9613")) return unsafe(query);
				const pending = unsafe(
					"SELECT pg_sleep(3) /* reader_generation_probe */",
				).then(() => []);
				native.push(pending);
				return pending;
			}) as typeof client.unsafe;
			client.end = (async (options) => {
				await end(options);
				ended++;
			}) as typeof client.end;
			clients.push(client);
			return client;
		};
		try {
			const adapter = new DoltgresWorkItemAdapter(writer, {
				readClient: reader(),
				recreateReadClient: reader,
				readConnectionBudget: 2,
				queryTimeoutMs: 500,
			});
			for (let attempt = 0; attempt < 3; attempt++)
				await expect(
					adapter.get(toWorkItemId("task.9613")),
				).rejects.toBeInstanceOf(WorkItemsBusyError);
			// Each timed-out generation is ended, not held until its pg_sleep returns.
			await expect.poll(() => ended, { timeout: 2_000 }).toBe(3);
			expect(adapter.readerHealth()).toEqual({ state: "available" });
			// The lane serves reads while the abandoned native sleeps could still be running.
			await expect(
				Promise.all(
					Array.from({ length: 8 }, () =>
						adapter.get(toWorkItemId("task.9614")),
					),
				),
			).resolves.toEqual(Array.from({ length: 8 }, () => null));
			expect(clients).toHaveLength(4);
		} finally {
			await Promise.allSettled(native);
			await Promise.allSettled(
				[...clients, writer].map((client) => client.end({ timeout: 0 })),
			);
		}
	}, 6_000);
	it("the legacy end(0) strategy is a sensitive native orphan control", async () => {
		const observer = postgres(dbUrl, { max: 1, fetch_types: false });
		const clients: Sql[] = [];
		const pids: number[] = [];
		const started = Date.now();
		let lastConfirmedSleepAt = started;
		try {
			for (let attempt = 0; attempt < 2; attempt++) {
				const client = postgres(dbUrl, { max: 1, fetch_types: false });
				clients.push(client);
				const pid = Number(
					(await client.unsafe("SELECT pg_backend_pid() AS pid"))[0]?.pid,
				);
				pids.push(pid);
				const pending = client
					.unsafe("SELECT pg_sleep(6)")
					.catch(() => undefined);
				await expect
					.poll(
						async () =>
							(
								await observer.unsafe(
									`SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid = ${pid} AND state = 'active' AND query LIKE '%pg_sleep%'`,
								)
							).length,
						{ timeout: 1_000 },
					)
					.toBe(1);
				lastConfirmedSleepAt = Date.now();
				await client.end({ timeout: 0 });
				await pending;
			}
			const rows = await observer.unsafe(
				`SELECT DISTINCT pid FROM pg_catalog.pg_stat_activity WHERE pid IN (${pids.join(",")})`,
			);
			expect(Date.now() - started).toBeLessThan(5_000);
			expect(rows).toHaveLength(2);
		} finally {
			await new Promise((resolve) =>
				setTimeout(
					resolve,
					Math.max(0, lastConfirmedSleepAt + 6_250 - Date.now()),
				),
			);
			await Promise.allSettled(
				[...clients, observer].map((client) => client.end({ timeout: 0 })),
			);
		}
	}, 12_000);
	it("retains one native writer through caller retries and recovers after actual settlement", async () => {
		const writer = postgres(dbUrl, { max: 1, fetch_types: false });
		const reader = postgres(dbUrl, { max: 1, fetch_types: false });
		const observer = postgres(dbUrl, { max: 1, fetch_types: false });
		const otherDb = postgres(dbUrl.replace(`/${DB_NAME}`, "/postgres"), {
			max: 1,
			fetch_types: false,
		});
		const unsafe = writer.unsafe.bind(writer);
		const reserve = writer.reserve.bind(writer);
		let native: Promise<unknown> | undefined;
		let primed = false;
		let reservations = 0;
		let replacements = 0;
		let mutations = 0;
		writer.unsafe = ((query: string) => {
			if (query === "SELECT 1 AS work_items_ready" && !primed) {
				primed = true;
				native = unsafe("SELECT pg_sleep(2)").then(() => []);
				return native;
			}
			if (/INSERT|UPDATE|DELETE/.test(query)) mutations++;
			return unsafe(query);
		}) as typeof writer.unsafe;
		writer.reserve = (() => {
			reservations++;
			return reserve();
		}) as typeof writer.reserve;
		const adapter = new DoltgresWorkItemAdapter(writer, {
			writerLockProtocol: "database",
			readClient: reader,
			queryTimeoutMs: 250,
			recreateClient: () => {
				replacements++;
				throw new Error("No replacement while native SQL is pending");
			},
		});
		try {
			const pid = Number(
				(await unsafe("SELECT pg_backend_pid() AS pid"))[0]?.pid,
			);
			const abandoned = adapter
				.create(
					{
						id: toWorkItemId("task.9612"),
						type: "task",
						title: "Never resume",
					},
					{ actor: "native-capacity-probe" },
				)
				.catch((error: unknown) => error);
			await expect
				.poll(
					async () =>
						(
							await observer.unsafe(
								`SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid = ${pid} AND state = 'active' AND query LIKE '%pg_sleep%'`,
							)
						).length,
					{ timeout: 1_000 },
				)
				.toBe(1);
			expect(await abandoned).toMatchObject({
				code: "work_items_native_capacity_held",
			});
			for (let retry = 0; retry < 4; retry++)
				await expect(
					adapter.create(
						{ type: "task", title: "Retry cannot allocate" },
						{ actor: "native-capacity-probe" },
					),
				).rejects.toMatchObject({ code: "work_items_native_capacity_held" });
			expect(reservations).toBe(0);
			expect(replacements).toBe(0);
			expect(mutations).toBe(0);
			await expect(adapter.get(toWorkItemId("task.9612"))).resolves.toBeNull();
			await expect(
				otherDb.unsafe("SELECT 1 AS independent_database"),
			).resolves.toEqual([{ independent_database: 1 }]);
			await native;
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(reservations).toBe(0);
			expect(mutations).toBe(0);
			await expect(
				adapter.patch(
					{ reason: "test change", id: toWorkItemId("task.9612"), set: { title: "Fresh request" } },
					{ actor: "native-capacity-probe" },
				),
			).rejects.toThrow(/not found/);
			expect(reservations).toBe(1);
			expect(replacements).toBe(0);
			await expect(
				observer.unsafe("SELECT id FROM work_items WHERE id = 'task.9612'"),
			).resolves.toHaveLength(0);
		} finally {
			await native?.catch(() => undefined);
			await Promise.allSettled(
				[writer, reader, observer, otherDb].map((client) =>
					client.end({ timeout: 0 }),
				),
			);
		}
	}, 6_000);
	it("reconciles finite post-DML abandonment before releasing its database guard", async () => {
		const writer = postgres(dbUrl, { max: 1, fetch_types: false });
		const reader = postgres(dbUrl, { max: 1, fetch_types: false });
		const observer = postgres(dbUrl, { max: 1, fetch_types: false });
		const competitor = postgres(dbUrl, { max: 1, fetch_types: false });
		const reserve = writer.reserve.bind(writer);
		let stalled: Promise<unknown> | undefined;
		let inserts = 0;
		let commits = 0;
		let resets = 0;
		writer.reserve = (async () => {
			const session = await reserve();
			const unsafe = session.unsafe.bind(session);
			session.unsafe = ((query: string) => {
				if (query.startsWith("INSERT INTO work_items")) inserts++;
				if (query.startsWith("SELECT dolt_commit")) commits++;
				if (query === "SELECT dolt_reset('--hard', 'HEAD')") resets++;
				if (query === "SELECT dolt_add('work_items')" && !stalled) {
					stalled = unsafe("SELECT pg_sleep(2)").then(() => []);
					return stalled;
				}
				return unsafe(query);
			}) as typeof session.unsafe;
			return session;
		}) as typeof writer.reserve;
		const adapter = new DoltgresWorkItemAdapter(writer, {
			writerLockProtocol: "database",
			readClient: reader,
			queryTimeoutMs: 500,
		});
		let rival: Awaited<ReturnType<Sql["reserve"]>> | undefined;
		try {
			const error = await adapter
				.create(
					{
						id: toWorkItemId("task.9615"),
						type: "task",
						title: "Must remain uncommitted",
					},
					{ actor: "native-cleanup-probe" },
				)
				.catch((failure: unknown) => failure);
			expect(error).toBeInstanceOf(WorkItemWriteOutcomeUnknownError);
			if (!(error instanceof WorkItemWriteOutcomeUnknownError)) throw error;
			expect(inserts).toBe(1);
			expect(commits).toBe(0);
			expect(resets).toBe(0);
			await competitor.unsafe("SELECT 1");
			rival = await competitor.reserve();
			const rivalSession = rival;
			await expect
				.poll(
					async () => {
						try {
							const guard = await acquireDoltWriterLocks(rivalSession, {
								protocol: "database",
								lockWaitMs: 0,
							});
							await guard.release();
							return true;
						} catch {
							return false;
						}
					},
					{ timeout: 5_000 },
				)
				.toBe(true);
			expect(resets).toBe(1);
			expect(inserts).toBe(1);
			expect(commits).toBe(0);
			await expect(
				writer.unsafe("SELECT active_branch() AS branch_name"),
			).resolves.toEqual([{ branch_name: "main" }]);
			await expect(
				writer.unsafe("SELECT * FROM dolt.status"),
			).resolves.toHaveLength(0);
			await expect(
				observer.unsafe("SELECT id FROM work_items WHERE id = 'task.9615'"),
			).resolves.toHaveLength(0);
			await expect(
				observer.unsafe(
					`SELECT name FROM dolt.branches WHERE name = '${error.branch}'`,
				),
			).resolves.toHaveLength(1);
			expect(error).toMatchObject({
				retryable: false,
				branch: expect.stringMatching(/^work-item-op\//),
			});
		} finally {
			await stalled?.catch(() => undefined);
			rival?.release();
			await Promise.allSettled(
				[writer, reader, observer, competitor].map((client) =>
					client.end({ timeout: 0 }),
				),
			);
		}
	}, 10_000);
	it.each(["checkout", "edit"] as const)(
		"restores a persisted clean contribution after finite %s settles",
		async (stage) => {
			const writer = postgres(dbUrl, { max: 1, fetch_types: false });
			const reader = postgres(dbUrl, { max: 1, fetch_types: false });
			const competitor = postgres(dbUrl, { max: 1, fetch_types: false });
			const runner = new DoltBranchSessionRunner(writer, {
				writerProtocol: "database",
				queryTimeoutMs: 500,
			});
			const contributions = new DoltgresKnowledgeContributionAdapter({
				sql: reader,
				writerSession: runner,
			});
			const store = new DoltgresKnowledgeStoreAdapter({
				sql: reader,
				writerSession: runner,
			});
			const principal = {
				id: `native-persisted-clean-${stage}`,
				kind: "agent" as const,
			};
			const rowId = `native-persisted-clean-entry-${stage}`;
			const domainId = `persisted-clean-native-${stage}`;
			let contribution:
				| Awaited<ReturnType<typeof contributions.create>>
				| undefined;
			let pending: Promise<unknown> | undefined;
			let nativeSettled = false;
			let earlyAdmission = false;
			let armed = false;
			let edits = 0;
			let resets = 0;
			let commits = 0;
			const reserve = writer.reserve.bind(writer);
			const wrapped = new WeakSet<object>();
			writer.reserve = (async () => {
				const session = await reserve();
				if (wrapped.has(session)) return session;
				wrapped.add(session);
				const unsafe = session.unsafe.bind(session);
				session.unsafe = (async (query: string) => {
					if (armed && query.startsWith("SELECT dolt_commit")) commits++;
					if (query === "SELECT dolt_reset('--hard', 'HEAD')") resets++;
					if (
						armed &&
						stage === "checkout" &&
						query.startsWith("SELECT dolt_checkout('contrib/") &&
						!pending
					) {
						const rows = await unsafe(query);
						pending = unsafe("SELECT pg_sleep(2)").then(() => {
							nativeSettled = true;
							return rows;
						});
						return pending;
					}
					if (armed && query.startsWith("UPDATE knowledge SET")) {
						edits++;
						const rows = await unsafe(query);
						if (!pending) {
							pending = unsafe("SELECT pg_sleep(2)").then(() => {
								nativeSettled = true;
								return rows;
							});
							return pending;
						}
						return rows;
					}
					return unsafe(query);
				}) as typeof session.unsafe;
				return session;
			}) as typeof writer.reserve;
			let rival: Awaited<ReturnType<Sql["reserve"]>> | undefined;
			try {
				await store.registerDomain({
					id: domainId,
					name: "Persisted clean native proof",
				});
				contribution = await contributions.create({
					principal,
					message: "Historical committed entry",
					edits: [
						{
							op: "insert",
							entry: {
								id: rowId,
								domain: domainId,
								title: "Keep history",
								content: "Historical content",
							},
						},
					],
				});
				const seedHead = contribution.headCommit;
				expect(seedHead).toMatch(/^[a-z0-9]{32}$/);
				armed = true;
				const error = await contributions
					.appendCommit({
						contributionId: contribution.contributionId,
						principal,
						message: "Finite abandoned edit",
						edits: [
							{
								op: "patch",
								targetRowId: rowId,
								entry: { useWhen: "must be rolled back" },
							},
						],
					})
					.catch((failure: unknown) => failure);
				expect(error).toMatchObject({
					name: "KnowledgeWriteOutcomeUnknownError",
					retryable: false,
				});
				expect(edits).toBe(stage === "edit" ? 1 : 0);
				expect(resets).toBe(0);
				expect(nativeSettled).toBe(false);
				expect(commits).toBe(0);
				await competitor.unsafe("SELECT 1");
				rival = await competitor.reserve();
				const rivalSession = rival;
				await expect
					.poll(
						async () => {
							try {
								const guard = await acquireDoltWriterLocks(rivalSession, {
									protocol: "database",
									lockWaitMs: 0,
								});
								earlyAdmission ||= !nativeSettled;
								await guard.release();
								return true;
							} catch {
								return false;
							}
						},
						{ timeout: 5_000 },
					)
					.toBe(true);
				expect(earlyAdmission).toBe(false);
				expect(nativeSettled).toBe(true);
				expect(resets).toBe(stage === "edit" ? 1 : 0);
				expect(edits).toBe(stage === "edit" ? 1 : 0);
				expect(commits).toBe(0);
				await expect(
					writer.unsafe("SELECT active_branch() AS branch_name"),
				).resolves.toEqual([{ branch_name: "main" }]);
				await expect(
					writer.unsafe("SELECT * FROM dolt.status"),
				).resolves.toHaveLength(0);
				await rival.unsafe(`SELECT dolt_checkout('${contribution.branch}')`);
				await expect(
					rival.unsafe("SELECT dolt_hashof('HEAD') AS hash"),
				).resolves.toEqual([{ hash: seedHead }]);
				await expect(
					rival.unsafe(
						`SELECT title, content, use_when FROM knowledge WHERE id = '${rowId}'`,
					),
				).resolves.toEqual([
					{
						title: "Keep history",
						content: "Historical content",
						use_when: null,
					},
				]);
				await rival.unsafe("SELECT dolt_checkout('main')");
				rival.release();
				rival = undefined;
				const fresh = await contributions.appendCommit({
					contributionId: contribution.contributionId,
					principal,
					message: "Legitimate new intent",
					edits: [
						{
							op: "patch",
							targetRowId: rowId,
							entry: { useWhen: "new committed intent" },
						},
					],
				});
				expect(fresh.commitHash).not.toBe(seedHead);
				expect(edits).toBe(stage === "edit" ? 2 : 1);
				expect(resets).toBe(stage === "edit" ? 1 : 0);
				expect(commits).toBe(2);
				await expect(
					reader.unsafe(
						`SELECT commit_count FROM knowledge_contributions WHERE id = '${contribution.contributionId}'`,
					),
				).resolves.toEqual([{ commit_count: 2 }]);
			} finally {
				await pending?.catch(() => undefined);
				rival?.release();
				if (contribution)
					await contributions
						.close({
							contributionId: contribution.contributionId,
							principal,
							reason: "owned native proof complete",
						})
						.catch(() => undefined);
				await Promise.allSettled(
					[writer, reader, competitor].map((client) =>
						client.end({ timeout: 0 }),
					),
				);
			}
		},
		15_000,
	);
	it.each(["checkout", "content"] as const)(
		"recovers finite initial contribution %s on its proven new branch",
		async (stage) => {
			const writer = postgres(dbUrl, { max: 1, fetch_types: false }),
				reader = postgres(dbUrl, { max: 1, fetch_types: false }),
				competitor = postgres(dbUrl, { max: 1, fetch_types: false });
			const runner = new DoltBranchSessionRunner(writer, {
				writerProtocol: "database",
				queryTimeoutMs: 500,
			});
			const contributions = new DoltgresKnowledgeContributionAdapter({
				sql: reader,
				writerSession: runner,
			});
			const store = new DoltgresKnowledgeStoreAdapter({
				sql: reader,
				writerSession: runner,
			});
			const principal = { id: `native-fresh-${stage}`, kind: "agent" as const },
				domain = `fresh-native-${stage}`,
				rowId = `fresh-native-entry-${stage}`;
			let armed = false,
				nativeSettled = false,
				earlyAdmission = false,
				branch = "",
				edits = 0,
				resets = 0,
				commits = 0;
			let pending: Promise<unknown> | undefined;
			let rival: Awaited<ReturnType<Sql["reserve"]>> | undefined;
			let fresh: Awaited<ReturnType<typeof contributions.create>> | undefined;
			const reserve = writer.reserve.bind(writer),
				wrapped = new WeakSet<object>();
			writer.reserve = (async () => {
				const session = await reserve();
				if (wrapped.has(session)) return session;
				wrapped.add(session);
				const unsafe = session.unsafe.bind(session);
				session.unsafe = (async (query: string) => {
					if (armed && query.startsWith("SELECT dolt_commit(")) commits++;
					if (query === "SELECT dolt_reset('--hard', 'HEAD')") resets++;
					const creating = query.startsWith(
						"SELECT dolt_checkout('-b', 'contrib/",
					);
					if (armed && creating) branch = query.split("'")[3]!;
					if (armed && query.startsWith("INSERT INTO knowledge ")) edits++;
					if (
						armed &&
						!pending &&
						(stage === "checkout"
							? creating
							: query.startsWith("INSERT INTO knowledge "))
					) {
						const rows = await unsafe(query);
						pending = unsafe("SELECT pg_sleep(2)").then(() => {
							nativeSettled = true;
							return rows;
						});
						return pending;
					}
					return unsafe(query);
				}) as typeof session.unsafe;
				return session;
			}) as typeof writer.reserve;
			try {
				await store.registerDomain({
					id: domain,
					name: "Native fresh branch proof",
				});
				const base = String(
					(await reader.unsafe("SELECT dolt_hashof('main') AS hash"))[0]?.hash,
				);
				const input = {
					principal,
					message: "One original contribution intent",
					edits: [
						{
							op: "insert" as const,
							entry: {
								id: rowId,
								domain,
								title: "Fresh intent",
								content: "No uncommitted residue",
							},
						},
					],
				};
				armed = true;
				const error = await contributions.create(input).catch((error) => error);
				expect(error).toMatchObject({
					name: "KnowledgeWriteOutcomeUnknownError",
					retryable: false,
					receipt: { lookup: { branch: expect.stringMatching(/^contrib\//) } },
				});
				expect(branch).toMatch(/^contrib\//);
				expect(edits).toBe(stage === "content" ? 1 : 0);
				expect(resets).toBe(0);
				expect(commits).toBe(0);
				expect(nativeSettled).toBe(false);
				await competitor.unsafe("SELECT 1");
				rival = await competitor.reserve();
				const session = rival;
				await expect
					.poll(
						async () => {
							try {
								const guard = await acquireDoltWriterLocks(session, {
									protocol: "database",
									lockWaitMs: 0,
								});
								earlyAdmission ||= !nativeSettled;
								await guard.release();
								return true;
							} catch {
								return false;
							}
						},
						{ timeout: 5000 },
					)
					.toBe(true);
				expect(earlyAdmission).toBe(false);
				expect(nativeSettled).toBe(true);
				expect(resets).toBe(stage === "content" ? 1 : 0);
				expect(edits).toBe(stage === "content" ? 1 : 0);
				expect(commits).toBe(0);
				await expect(
					writer.unsafe("SELECT active_branch() AS branch"),
				).resolves.toEqual([{ branch: "main" }]);
				await expect(
					writer.unsafe("SELECT * FROM dolt.status"),
				).resolves.toHaveLength(0);
				await expect(
					reader.unsafe(
						`SELECT id FROM knowledge_contributions WHERE branch = '${branch}'`,
					),
				).resolves.toHaveLength(0);
				const guard = await acquireDoltWriterLocks(session, {
					protocol: "database",
					lockWaitMs: 0,
				});
				try {
					await session.unsafe(`SELECT dolt_checkout('${branch}')`);
					await expect(
						session.unsafe("SELECT dolt_hashof('HEAD') AS hash"),
					).resolves.toEqual([{ hash: base }]);
					await expect(
						session.unsafe("SELECT * FROM dolt.status"),
					).resolves.toHaveLength(0);
					await expect(
						session.unsafe(`SELECT id FROM knowledge WHERE id = '${rowId}'`),
					).resolves.toHaveLength(0);
					await session.unsafe("SELECT dolt_checkout('main')");
				} finally {
					await guard.release();
				}
				rival.release();
				rival = undefined;
				armed = false;
				fresh = await contributions.create({
					...input,
					message: "New inspected request after settlement",
				});
				expect(fresh.commitCount).toBe(1);
				expect(fresh.branch).not.toBe(branch);
				expect(edits).toBe(stage === "content" ? 1 : 0);
				expect(commits).toBe(0);
				await expect(
					reader.unsafe(
						`SELECT commit_count FROM knowledge_contributions WHERE id = '${fresh.contributionId}'`,
					),
				).resolves.toEqual([{ commit_count: 1 }]);
			} finally {
				await pending?.catch(() => undefined);
				rival?.release();
				armed = false;
				if (fresh)
					await contributions
						.close({
							contributionId: fresh.contributionId,
							principal,
							reason: "Fresh proof cleanup",
						})
						.catch(() => undefined);
				await Promise.allSettled(
					[writer, reader, competitor].map((client) =>
						client.end({ timeout: 0 }),
					),
				);
			}
		},
		15000,
	);
	it.each(["create", "append", "close"] as const)(
		"recovers finite %s metadata only on its owned operation branch",
		async (stage) => {
			const writer = postgres(dbUrl, { max: 1, fetch_types: false });
			const reader = postgres(dbUrl, { max: 1, fetch_types: false });
			const competitor = postgres(dbUrl, { max: 1, fetch_types: false });
			const runner = new DoltBranchSessionRunner(writer, {
				writerProtocol: "database",
				queryTimeoutMs: 500,
			});
			const contributions = new DoltgresKnowledgeContributionAdapter({
				sql: reader,
				writerSession: runner,
			});
			const store = new DoltgresKnowledgeStoreAdapter({
				sql: reader,
				writerSession: runner,
			});
			const principal = {
				id: `native-metadata-${stage}`,
				kind: "agent" as const,
			};
			const domain = `metadata-native-${stage}`,
				rowId = `metadata-native-entry-${stage}`;
			let armed = false,
				nativeSettled = false,
				earlyAdmission = false,
				metadataCalls = 0,
				edits = 0,
				resets = 0;
			let branch = "",
				metadataBranch = "",
				metadataBase = "";
			let pending: Promise<unknown> | undefined;
			let seed: Awaited<ReturnType<typeof contributions.create>> | undefined;
			let fresh: Awaited<ReturnType<typeof contributions.create>> | undefined;
			let rival: Awaited<ReturnType<Sql["reserve"]>> | undefined;
			const reserve = writer.reserve.bind(writer),
				wrapped = new WeakSet<object>();
			writer.reserve = (async () => {
				const session = await reserve();
				if (wrapped.has(session)) return session;
				wrapped.add(session);
				const unsafe = session.unsafe.bind(session);
				session.unsafe = (async (query: string) => {
					if (query.startsWith("SELECT dolt_checkout('-b', 'contrib/"))
						branch = query.split("'")[3]!;
					if (armed && query.startsWith("UPDATE knowledge SET")) edits++;
					if (query === "SELECT dolt_reset('--hard', 'HEAD')") resets++;
					const targeted =
						stage === "create"
							? query.startsWith("INSERT INTO knowledge_contributions ")
							: stage === "append"
								? query.startsWith(
										"UPDATE knowledge_contributions SET head_commit",
									)
								: query.startsWith(
										"UPDATE knowledge_contributions SET state = 'closed'",
									);
					if (armed && targeted) {
						metadataCalls++;
						metadataBranch = String(
							(await unsafe("SELECT active_branch() AS branch"))[0]?.branch,
						);
						metadataBase = String(
							(await unsafe("SELECT dolt_hashof('HEAD') AS hash"))[0]?.hash,
						);
						const rows = await unsafe(query);
						if (!pending) {
							pending = unsafe("SELECT pg_sleep(2)").then(() => {
								nativeSettled = true;
								return rows;
							});
							return pending;
						}
						return rows;
					}
					return unsafe(query);
				}) as typeof session.unsafe;
				return session;
			}) as typeof writer.reserve;
			const createInput = {
				principal,
				message: "Historical metadata intent",
				edits: [
					{
						op: "insert" as const,
						entry: {
							id: rowId,
							domain,
							title: "Historical entry",
							content: "Keep committed content",
						},
					},
				],
			};
			try {
				await store.registerDomain({
					id: domain,
					name: "Native metadata proof",
				});
				if (stage !== "create") seed = await contributions.create(createInput);
				armed = true;
				const outcome = await (
					stage === "create"
						? contributions.create(createInput)
						: stage === "close"
							? contributions.close({
									contributionId: seed!.contributionId,
									principal,
									reason: "Finite close metadata",
								})
							: contributions.appendCommit({
									contributionId: seed!.contributionId,
									principal,
									message: "Persisted append metadata",
									edits: [
										{
											op: "patch",
											targetRowId: rowId,
											entry: { useWhen: "historical committed append" },
										},
									],
								})
				).catch((error) => error);
				expect(outcome).toMatchObject({
					name: "KnowledgeWriteOutcomeUnknownError",
					retryable: false,
					receipt: { lookup: { branch: expect.stringMatching(/^dolt-op\//) } },
				});
				expect(metadataBranch).toMatch(/^dolt-op\//);
				expect(metadataCalls).toBe(1);
				expect(resets).toBe(0);
				expect(nativeSettled).toBe(false);
				await competitor.unsafe("SELECT 1");
				rival = await competitor.reserve();
				const session = rival;
				await expect
					.poll(
						async () => {
							try {
								const guard = await acquireDoltWriterLocks(session, {
									protocol: "database",
									lockWaitMs: 0,
								});
								earlyAdmission ||= !nativeSettled;
								await guard.release();
								return true;
							} catch {
								return false;
							}
						},
						{ timeout: 5000 },
					)
					.toBe(true);
				expect(earlyAdmission).toBe(false);
				expect(nativeSettled).toBe(true);
				expect(resets).toBe(1);
				expect(metadataCalls).toBe(1);
				await expect(
					writer.unsafe("SELECT active_branch() AS branch"),
				).resolves.toEqual([{ branch: "main" }]);
				await expect(
					writer.unsafe("SELECT * FROM dolt.status"),
				).resolves.toHaveLength(0);
				await expect(
					reader.unsafe(
						`SELECT state, head_commit, commit_count FROM knowledge_contributions WHERE branch = '${branch}'`,
					),
				).resolves.toEqual(
					stage === "create"
						? []
						: [
								{
									state: "open",
									head_commit: seed!.headCommit,
									commit_count: 1,
								},
							],
				);
				const guard = await acquireDoltWriterLocks(session, {
					protocol: "database",
					lockWaitMs: 0,
				});
				try {
					await session.unsafe(`SELECT dolt_checkout('${metadataBranch}')`);
					await expect(
						session.unsafe("SELECT dolt_hashof('HEAD') AS hash"),
					).resolves.toEqual([{ hash: metadataBase }]);
					await expect(
						session.unsafe("SELECT * FROM dolt.status"),
					).resolves.toHaveLength(0);
					await session.unsafe(`SELECT dolt_checkout('${branch}')`);
					const hash = String(
						(await session.unsafe("SELECT dolt_hashof('HEAD') AS hash"))[0]
							?.hash,
					);
					expect(hash).toMatch(/^[a-z0-9]{32}$/);
					if (stage === "append") expect(hash).not.toBe(seed!.headCommit);
					if (stage === "close") expect(hash).toBe(seed!.headCommit);
					await expect(
						session.unsafe(
							`SELECT content, use_when FROM knowledge WHERE id = '${rowId}'`,
						),
					).resolves.toEqual([
						{
							content: "Keep committed content",
							use_when:
								stage === "append" ? "historical committed append" : null,
						},
					]);
					await session.unsafe("SELECT dolt_checkout('main')");
				} finally {
					await guard.release();
				}
				rival.release();
				rival = undefined;
				if (stage === "append") {
					await expect(
						contributions.appendCommit({
							contributionId: seed!.contributionId,
							principal,
							message: "Inspect before replay",
							edits: [
								{
									op: "patch",
									targetRowId: rowId,
									entry: { useWhen: "must not replay" },
								},
							],
						}),
					).rejects.toMatchObject({ name: "ContributionConflictError" });
					expect(edits).toBe(1);
					expect(metadataCalls).toBe(1);
				}
				armed = false;
				fresh = await contributions.create({
					principal,
					message: "Distinct fresh intent after settlement",
				});
				expect(fresh.state).toBe("open");
				expect(metadataCalls).toBe(1);
			} finally {
				await pending?.catch(() => undefined);
				rival?.release();
				armed = false;
				for (const contribution of [seed, fresh])
					if (contribution)
						await contributions
							.close({
								contributionId: contribution.contributionId,
								principal,
								reason: "Native metadata proof cleanup",
							})
							.catch(() => undefined);
				// A create whose metadata never landed retains its historical branch as
				// an inspection receipt; no automatic reset/deletion of that evidence.
				await Promise.allSettled(
					[writer, reader, competitor].map((client) =>
						client.end({ timeout: 0 }),
					),
				);
			}
		},
		15000,
	);
	it("accounts for two admitted producers and waits for their finite native cleanup", async () => {
		const sleepSeconds = 12;
		const queryTimeoutMs = 500;
		// Fixture allocation: two independent max-one producer generations. This
		// is explicit workload accounting, not a server-enforced production cap.
		const fixtureOverlapBudget = 2;
		let stallPrime = true;
		let primeSettled = false;
		let freshCreated = false;
		const clients: Sql[] = [];
		const producerPids: number[] = [];
		const snapshots: unknown[] = [];
		const observer = postgres(dbUrl, { max: 1, fetch_types: false });
		const reader = postgres(dbUrl, { max: 1, fetch_types: false });
		let retirements = 0;
		let recreations = 0;
		let admissions = 0;
		let mutationQueries = 0;
		let lastSleepStartedAt = 0;
		const pause = (ms: number) =>
			new Promise((resolve) => setTimeout(resolve, ms));
		const makeWriter = () => {
			const client = postgres(dbUrl, { max: 1, fetch_types: false });
			const unsafe = client.unsafe.bind(client);
			const end = client.end.bind(client);
			const reserve = client.reserve.bind(client);
			client.unsafe = ((query: string) => {
				if (query === "SELECT 1 AS work_items_ready" && stallPrime) {
					lastSleepStartedAt = Date.now();
					// Real finite engine work at the production pre-guard prime seam.
					return unsafe(`SELECT pg_sleep(${sleepSeconds})`).then(() => {
						primeSettled = true;
						return [];
					});
				}
				if (/INSERT|UPDATE|DELETE|dolt_|advisory/i.test(query))
					mutationQueries++;
				return unsafe(query);
			}) as typeof client.unsafe;
			client.reserve = (async () => {
				admissions++;
				const session = await reserve();
				const execute = session.unsafe.bind(session);
				session.unsafe = ((query: string) => {
					if (/^(INSERT|UPDATE|DELETE)\b/i.test(query)) mutationQueries++;
					return execute(query);
				}) as typeof session.unsafe;
				return session;
			}) as typeof client.reserve;
			client.end = (async (options) => {
				await end(options);
				retirements++;
			}) as typeof client.end;
			clients.push(client);
			return client;
		};
		let writer = makeWriter();
		const adapter = new DoltgresWorkItemAdapter(writer, {
			readClient: reader,
			writerLockProtocol: "database",
			queryTimeoutMs,
			recreateClient: () => {
				recreations++;
				writer = makeWriter();
				return writer;
			},
		});
		const census = async () =>
			observer.unsafe<{ pid: number; state: string; query: string }[]>(
				`SELECT DISTINCT pid, state, query FROM pg_catalog.pg_stat_activity WHERE pid IN (${producerPids.join(",")}) ORDER BY pid`,
			);
		const confirmNativeSleep = async (pid: number) => {
			const deadline = Date.now() + queryTimeoutMs;
			while (Date.now() < deadline) {
				const rows = await census();
				if (
					rows.some(
						(row) =>
							Number(row.pid) === pid &&
							row.state === "active" &&
							row.query.includes("pg_sleep"),
					)
				)
					return;
				await pause(5);
			}
			throw new Error(
				`Native sleep did not start before retirement for PID ${pid}`,
			);
		};
		let child: ReturnType<typeof spawn> | undefined;
		let childDeadline: ReturnType<typeof setTimeout> | undefined;
		let childClosed:
			| Promise<{ code: number | null; signal: string | null }>
			| undefined;
		let firstSleepStartedAt = 0;
		try {
			const observerPid = Number(
				(await observer.unsafe("SELECT pg_backend_pid() AS pid"))[0]?.pid,
			);
			const original = writer;
			const pid = Number(
				(await writer.unsafe("SELECT pg_backend_pid() AS pid"))[0]?.pid,
			);
			expect(Number.isInteger(pid)).toBe(true);
			expect(pid).not.toBe(observerPid);
			producerPids.push(pid);
			for (let wave = 0; wave < 4; wave++) {
				const result = adapter
					.create(
						{
							id: toWorkItemId("task.9610"),
							type: "task",
							title: "Must never execute",
						},
						{ actor: "orphan-budget-probe" },
					)
					.catch((error: unknown) => error);
				if (wave === 0) {
					await confirmNativeSleep(pid);
					firstSleepStartedAt = lastSleepStartedAt;
				}
				expect(await result).toBeInstanceOf(WorkItemsBusyError);
				expect(retirements).toBe(0);
				expect(recreations).toBe(0);
				expect(writer).toBe(original);
				const rows = await census();
				expect(rows).toHaveLength(1);
				expect(Number(rows[0]?.pid)).toBe(pid);
				snapshots.push({ wave, rows });
			}

			// A separate Node process imports the BUILT public adapter, not Vitest's
			// workspace alias. Its independently admitted pool adds one generation;
			// process exit is not native completion, so count its retained query.
			const adapterUrl = pathToFileURL(
				path.join(
					REPO_ROOT,
					"packages/work-items/dist/adapters/doltgres/index.js",
				),
			).href;
			const source = `
	import postgres from 'postgres';
	import { DoltgresWorkItemAdapter, WorkItemsBusyError } from ${JSON.stringify(adapterUrl)};
	const pools = [];
	let retired = 0, recreated = 0, admissions = 0, mutations = 0;
	function makeWriter() {
	  const pool = postgres(process.env.ORPHAN_PROBE_DB_URL, {max: 1, fetch_types: false});
	  const unsafe = pool.unsafe.bind(pool), end = pool.end.bind(pool), reserve = pool.reserve.bind(pool);
	  pool.unsafe = query => query === 'SELECT 1 AS work_items_ready'
	    ? unsafe('SELECT pg_sleep(${sleepSeconds})').then(() => [])
	    : (mutations += /INSERT|UPDATE|DELETE|dolt_|advisory/i.test(query) ? 1 : 0, unsafe(query));
	  pool.reserve = () => { admissions++; return reserve(); };
	  pool.end = async options => { await end(options); retired++; };
	  pools.push(pool); return pool;
	}
	const writer = makeWriter();
	const reader = postgres(process.env.ORPHAN_PROBE_DB_URL, {max: 1, fetch_types: false});
	const adapter = new DoltgresWorkItemAdapter(writer, {readClient: reader, writerLockProtocol: 'database', queryTimeoutMs: ${queryTimeoutMs},
	  recreateClient: () => { recreated++; return makeWriter(); }});
	const pid = Number((await writer.unsafe('SELECT pg_backend_pid() AS pid'))[0].pid);
	process.send({phase: 'ready', pid, processPid: process.pid});
	await new Promise(resolve => process.once('message', resolve));
	const result = await adapter.create({id: 'task.9611', type: 'task', title: 'Must never execute'}, {actor: 'orphan-child'}).catch(error => error);
	process.send({phase: 'result', busy: result instanceof WorkItemsBusyError, retired, recreated, admissions, mutations}, async () => {
	  await Promise.allSettled([...pools, reader].map(pool => pool.end({timeout: 0})));
	  process.exit(0);
	});`;
			child = spawn(
				process.execPath,
				["--input-type=module", "--eval", source],
				{
					cwd: path.join(REPO_ROOT, "app"),
					env: { ...process.env, ORPHAN_PROBE_DB_URL: dbUrl },
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);
			const childProcess = child;
			let diagnostics = "";
			child.stderr?.on("data", (data: Buffer) => {
				diagnostics += data.toString();
			});
			childClosed = new Promise((resolve, reject) => {
				childProcess.once("error", reject);
				childProcess.once("close", (code, signal) => resolve({ code, signal }));
			});
			childDeadline = setTimeout(() => childProcess.kill("SIGKILL"), 6_000);
			const message = (phase: string) =>
				new Promise<Record<string, unknown>>((resolve, reject) => {
					const receive = (value: unknown) => {
						if (
							value &&
							typeof value === "object" &&
							"phase" in value &&
							value.phase === phase
						) {
							childProcess.off("message", receive);
							resolve(value as Record<string, unknown>);
						}
					};
					childProcess.on("message", receive);
					void childClosed?.then(
						() =>
							reject(new Error(`Child exited before ${phase}: ${diagnostics}`)),
						reject,
					);
				});
			const ready = await message("ready");
			expect(ready.processPid).toBe(child.pid);
			expect(ready.processPid).not.toBe(process.pid);
			const childPid = Number(ready.pid);
			expect(Number.isInteger(childPid)).toBe(true);
			expect(childPid).toBeGreaterThan(0);
			expect(childPid).not.toBe(observerPid);
			expect(producerPids).not.toContain(childPid);
			producerPids.push(childPid);
			const resultMessage = message("result");
			// Preserve a setup/invariant failure if the teardown closes IPC before
			// this result is awaited; the original promise still propagates below.
			void resultMessage.catch(() => undefined);
			lastSleepStartedAt = Date.now();
			child.send({ phase: "retry" });
			await confirmNativeSleep(childPid);
			expect(await resultMessage).toMatchObject({
				busy: true,
				retired: 0,
				recreated: 0,
				admissions: 0,
				mutations: 0,
			});
			expect(await childClosed, diagnostics).toEqual({ code: 0, signal: null });
			clearTimeout(childDeadline);
			expect(admissions).toBe(0);
			expect(mutationQueries).toBe(0);
			expect(new Set(producerPids).size).toBe(2);
			const remaining = await census();
			snapshots.push({ phase: "after-child-exit", rows: remaining });
			console.info(
				"native admitted producer overlap",
				JSON.stringify({ fixtureOverlapBudget, producerPids, snapshots }),
			);
			// Reject a timing-induced false pass: no sleep may have finished
			// naturally before the native resource bound is measured.
			expect(Date.now() - firstSleepStartedAt).toBeLessThan(
				(sleepSeconds - 1) * 1_000,
			);
			expect(remaining.length, JSON.stringify(snapshots)).toBeLessThanOrEqual(
				fixtureOverlapBudget,
			);
			expect(remaining).toHaveLength(2);
			await expect
				.poll(
					async () => {
						const rows = await census();
						return (
							rows.some((row) => Number(row.pid) === childPid) ||
							rows.some(
								(row) =>
									row.state === "active" && row.query.includes("pg_sleep"),
							)
						);
					},
					{ timeout: sleepSeconds * 1_000 + 2_000 },
				)
				.toBe(false);
			expect(primeSettled).toBe(true);
			await pause(0);
			stallPrime = false;
			await expect(adapter.get(toWorkItemId("task.9610"))).resolves.toBeNull();
			const fresh = await adapter.create(
				{
					id: toWorkItemId("task.9612"),
					type: "task",
					title: "New intent after actual settlement",
				},
				{ actor: "orphan-budget-probe" },
			);
			freshCreated = true;
			expect(fresh.id).toBe("task.9612");
			expect(admissions).toBe(1);
			expect(mutationQueries).toBe(1);
			expect(retirements).toBe(0);
			expect(recreations).toBe(0);
		} finally {
			if (freshCreated)
				await adapter
					.patch(
						{ reason: "test change", id: toWorkItemId("task.9612"), set: { status: "cancelled" } },
						{ actor: "orphan-budget-probe" },
					)
					.catch(() => undefined);
			if (childDeadline) clearTimeout(childDeadline);
			if (child && child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
			await childClosed?.catch(() => undefined);
			await Promise.allSettled(
				[...clients, reader].map((client) => client.end({ timeout: 0 })),
			);
			// Finite owned work only: let the last sleep finish before closing
			// the auditor; suite teardown then destroys the disposable engine.
			await pause(
				Math.max(
					0,
					lastSleepStartedAt + sleepSeconds * 1_000 + 250 - Date.now(),
				),
			);
			await observer.end({ timeout: 0 });
		}
	}, 30_000);
	it.each(["pre-guard", "merged"] as const)(
		"replaces a sole crashed producer after %s with explicit overlap and canonical recovery",
		async (stage) => {
			const sleepSeconds = 8;
			// Two generations are explicitly admitted for this fixture. This is not
			// a Dolt-native cap or a production deployment allocation certificate.
			const fixtureOverlapBudget = 2;
			const observer = postgres(dbUrl, { max: 1, fetch_types: false });
			const itemId = stage === "merged" ? "task.9622" : "task.9620";
			const freshId = "task.9623";
			const adapterUrl = pathToFileURL(
				path.join(
					REPO_ROOT,
					"packages/work-items/dist/adapters/doltgres/index.js",
				),
			).href;
			const children: Array<ReturnType<typeof start>> = [];
			let sleepStartedAt = 0;
			function start(role: "original" | "replacement") {
				const source = `
import postgres from 'postgres';
import { DoltgresWorkItemAdapter } from ${JSON.stringify(adapterUrl)};
const stage = ${JSON.stringify(stage)}, role = ${JSON.stringify(role)}, itemId = ${JSON.stringify(itemId)};
const writer = postgres(process.env.RESTART_PROBE_DB_URL, {max: 1, fetch_types: false});
const reader = postgres(process.env.RESTART_PROBE_DB_URL, {max: 1, fetch_types: false});
const unsafe = writer.unsafe.bind(writer), reserve = writer.reserve.bind(writer);
let inserts = 0, delayed = false;
writer.unsafe = query => role === 'original' && stage === 'pre-guard' && query === 'SELECT 1 AS work_items_ready'
 ? unsafe('SELECT pg_sleep(${sleepSeconds})').then(() => []) : unsafe(query);
writer.reserve = async () => {
 const session = await reserve(), execute = session.unsafe.bind(session);
 session.unsafe = async query => {
  if (query.startsWith('INSERT INTO work_items')) inserts++;
  const rows = await execute(query);
  if (role === 'original' && stage === 'merged' && query.startsWith('SELECT hash, fast_forward, conflicts, message FROM dolt_merge(') && !delayed) {
   delayed = true;
   return execute('SELECT pg_sleep(${sleepSeconds})').then(() => rows);
  }
  return rows;
 };
 return session;
};
const adapter = new DoltgresWorkItemAdapter(writer, {readClient: reader, writerLockProtocol: 'database', queryTimeoutMs: role === 'original' ? 1000 : 5000});
const wait = phase => new Promise(resolve => { const receive = message => { if (message?.phase === phase) { process.off('message', receive); resolve(); } }; process.on('message', receive); });
const pid = Number((await writer.unsafe('SELECT pg_backend_pid() AS pid'))[0].pid);
process.send({phase: 'ready', pid, processPid: process.pid});
await wait('go');
if (role === 'original') {
 const error = await adapter.create({id: itemId, type: 'task', title: 'One canonical original intent'}, {actor: 'restart-probe'}).catch(error => error);
 process.send({phase: 'outcome', name: error.name, retryable: error.retryable, lookup: error.receipt?.lookup ?? null, inserts});
 await new Promise(() => {});
} else {
 if (stage === 'merged') {
  const item = await adapter.get(itemId);
  process.send({phase: 'lookup', item});
  await wait('admit');
 }
 // A nonretryable landed-intent receipt is resolved by canonical lookup;
 // it is never permission to issue the original DML a second time.
 const retry = stage === 'merged' ? await adapter.get(itemId) : await adapter.create({id: itemId, type: 'task', title: 'One canonical original intent'}, {actor: 'restart-probe'}).catch(error => error);
 if (stage === 'merged') await adapter.create({id: ${JSON.stringify(freshId)}, type: 'task', title: 'Distinct new request'}, {actor: 'restart-probe'});
 const item = await adapter.get(itemId);
 // Test-only quiescence probe: waits for the reserved cleanup to return the
 // max-one writer before process teardown, without cancelling native work.
 await writer.unsafe('SELECT 1');
 process.send({phase: 'result', item, retryName: retry.name ?? null, retryId: retry.id ?? null, inserts}, async () => {
  await Promise.allSettled([writer, reader].map(client => client.end({timeout: 0})));
  process.exit(0);
 });
}`;
				const child = spawn(
					process.execPath,
					["--input-type=module", "--eval", source],
					{
						cwd: path.join(REPO_ROOT, "app"),
						env: { ...process.env, RESTART_PROBE_DB_URL: dbUrl },
						stdio: ["ignore", "ignore", "pipe", "ipc"],
					},
				);
				const buffered = new Map<string, Record<string, unknown>>();
				const listeners = new Map<
					string,
					(value: Record<string, unknown>) => void
				>();
				let diagnostics = "";
				child.stderr?.on("data", (data: Buffer) => {
					diagnostics += data.toString();
				});
				child.on("message", (value) => {
					if (
						!value ||
						typeof value !== "object" ||
						!("phase" in value) ||
						typeof value.phase !== "string"
					)
						return;
					const receive = listeners.get(value.phase);
					if (receive) {
						listeners.delete(value.phase);
						receive(value as Record<string, unknown>);
					} else buffered.set(value.phase, value as Record<string, unknown>);
				});
				const closed = new Promise<{
					code: number | null;
					signal: string | null;
				}>((resolve, reject) => {
					child.once("error", reject);
					child.once("close", (code, signal) => resolve({ code, signal }));
				});
				void closed.catch(() => undefined);
				const deadline = setTimeout(() => child.kill("SIGKILL"), 20_000);
				void closed
					.finally(() => clearTimeout(deadline))
					.catch(() => undefined);
				return {
					child,
					closed,
					wait: (phase: string) => {
						const existing = buffered.get(phase);
						if (existing) {
							buffered.delete(phase);
							return Promise.resolve(existing);
						}
						return new Promise<Record<string, unknown>>((resolve, reject) => {
							listeners.set(phase, resolve);
							void closed.then(
								() =>
									reject(
										new Error(
											`Producer exited before ${phase}: ${diagnostics}`,
										),
									),
								reject,
							);
						});
					},
				};
			}
			try {
				await observer.unsafe("SELECT 1");
				const original = start("original");
				children.push(original);
				const readyA = await original.wait("ready");
				expect(readyA.processPid).toBe(original.child.pid);
				const pidA = Number(readyA.pid);
				expect(Number.isInteger(pidA) && pidA > 0).toBe(true);
				sleepStartedAt = Date.now();
				original.child.send({ phase: "go" });
				await expect
					.poll(
						async () =>
							(
								await observer.unsafe(
									`SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid = ${pidA} AND state = 'active' AND query LIKE '%pg_sleep%'`,
								)
							).length,
						{ timeout: 3_000 },
					)
					.toBe(1);
				const outcome = await original.wait("outcome");
				expect(outcome.inserts).toBe(stage === "merged" ? 1 : 0);
				if (stage === "merged")
					expect(outcome).toMatchObject({
						name: "WorkItemWriteOutcomeUnknownError",
						retryable: false,
						lookup: { itemId },
					});
				else expect(outcome.name).toBe("WorkItemsBusyError");
				original.child.kill("SIGKILL");
				expect(await original.closed).toEqual({
					code: null,
					signal: "SIGKILL",
				});
				const retained = await observer.unsafe(
					`SELECT pid, state, query FROM pg_catalog.pg_stat_activity WHERE pid = ${pidA}`,
				);
				expect(retained).toMatchObject([
					{
						pid: pidA,
						state: "active",
						query: expect.stringContaining("pg_sleep"),
					},
				]);
				// Only now create the replacement OS process; A is never restarted.
				const replacement = start("replacement");
				children.push(replacement);
				const readyB = await replacement.wait("ready");
				expect(readyB.processPid).toBe(replacement.child.pid);
				expect(readyB.processPid).not.toBe(readyA.processPid);
				const pidB = Number(readyB.pid);
				expect(Number.isInteger(pidB) && pidB > 0 && pidB !== pidA).toBe(true);
				const overlap = await observer.unsafe(
					`SELECT DISTINCT pid, state, query FROM pg_catalog.pg_stat_activity WHERE pid IN (${pidA}, ${pidB})`,
				);
				expect(overlap).toHaveLength(fixtureOverlapBudget);
				console.info(
					"native producer replacement overlap",
					JSON.stringify({
						stage,
						fixtureOverlapBudget,
						overlap,
						oldProcessExited: true,
					}),
				);
				replacement.child.send({ phase: "go" });
				if (stage === "merged") {
					const lookup = await replacement.wait("lookup");
					expect(lookup.item).toMatchObject({
						id: itemId,
						title: "One canonical original intent",
						revision: 0,
					});
					// The nonretryable receipt is read back while the old native guard is
					// still counted. Admission waits for actual engine cleanup, not EOF.
					await expect
						.poll(
							async () =>
								(
									await observer.unsafe(
										`SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid = ${pidA}`,
									)
								).length,
							{ timeout: 10_000 },
						)
						.toBe(0);
					replacement.child.send({ phase: "admit" });
				}
				const result = await replacement.wait("result");
				expect(result.item).toMatchObject({ id: itemId, revision: 0 });
				expect(result.inserts).toBe(1);
				expect(result.retryName).toBeNull();
				expect(result.retryId).toBe(itemId);
				expect(await replacement.closed).toEqual({ code: 0, signal: null });
				await expect
					.poll(
						async () =>
							(
								await observer.unsafe(
									`SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid IN (${pidA}, ${pidB})`,
								)
							).length,
						{ timeout: 10_000 },
					)
					.toBe(0);
				await expect(
					observer.unsafe(
						`SELECT id, revision FROM work_items WHERE id = '${itemId}'`,
					),
				).resolves.toEqual([{ id: itemId, revision: 0 }]);
				if (stage === "merged") {
					const lookup = outcome.lookup as { branch: string };
					expect(lookup.branch).toMatch(/^work-item-op\//);
					await expect(
						observer.unsafe(
							`SELECT name FROM dolt.branches WHERE name = '${lookup.branch}'`,
						),
					).resolves.toHaveLength(0);
				}
			} finally {
				for (const producer of children)
					if (
						producer.child.exitCode === null &&
						producer.child.signalCode === null
					)
						producer.child.kill("SIGKILL");
				await Promise.allSettled(children.map((producer) => producer.closed));
				await new Promise((resolve) =>
					setTimeout(
						resolve,
						Math.max(
							0,
							sleepStartedAt + sleepSeconds * 1_000 + 500 - Date.now(),
						),
					),
				);
				await observer.end({ timeout: 0 });
			}
		},
		30_000,
	);
	it("canonical writer recreation rejects an explicit duplicate and admits a distinct fresh create", async () => {
		const observer = postgres(dbUrl, { max: 1, fetch_types: false });
		const reader = postgres(dbUrl, { max: 1, fetch_types: false });
		const writers: Sql[] = [];
		let inserts = 0;
		const recreateClient = () => {
			const pool = postgres(dbUrl, { max: 1, fetch_types: false });
			const reserve = pool.reserve.bind(pool),
				wrapped = new WeakSet<object>();
			pool.reserve = (async () => {
				const session = await reserve();
				if (wrapped.has(session)) return session;
				wrapped.add(session);
				const unsafe = session.unsafe.bind(session);
				session.unsafe = (async (query: string) => {
					if (query.startsWith("INSERT INTO work_items")) inserts++;
					return unsafe(query);
				}) as typeof session.unsafe;
				return session;
			}) as typeof pool.reserve;
			writers.push(pool);
			return pool;
		};
		const initial = recreateClient();
		const adapter = new DoltgresWorkItemAdapter(initial, {
			readClient: reader,
			recreateClient,
			writerLockProtocol: "database",
		});
		const id = toWorkItemId("task.9624"),
			freshId = toWorkItemId("task.9625");
		try {
			await adapter.create(
				{ id, type: "task", title: "Canonical duplicate fixture" },
				{ actor: "native-duplicate-proof" },
			);
			await initial.unsafe("SELECT 1");
			const pidA = Number(
				(await initial.unsafe("SELECT pg_backend_pid() AS pid"))[0]?.pid,
			);
			await expect(
				adapter.create(
					{ id, type: "task", title: "Canonical duplicate fixture" },
					{ actor: "native-duplicate-proof" },
				),
			).rejects.toMatchObject({ name: "WorkItemAlreadyExistsError" });
			// Existing terminal domain-error recovery retires the settled session.
			// Canonical DI supplies this factory; a factoryless constructor remains
			// unavailable after this path. This is not unknown-transport recovery.
			expect(writers).toHaveLength(2);
			const replacement = writers[1]!;
			const pidB = Number(
				(await replacement.unsafe("SELECT pg_backend_pid() AS pid"))[0]?.pid,
			);
			expect(Number.isInteger(pidA) && pidA > 0).toBe(true);
			expect(Number.isInteger(pidB) && pidB > 0 && pidB !== pidA).toBe(true);
			const nativeGenerations = await observer.unsafe(
				`SELECT pid, state, query FROM pg_catalog.pg_stat_activity WHERE pid IN (${pidA}, ${pidB})`,
			);
			expect(nativeGenerations.length).toBeLessThanOrEqual(2);
			console.info(
				"canonical duplicate recovery generations",
				JSON.stringify({
					perPoolBudget: 1,
					admittedGenerations: writers.length,
					nativeGenerations,
				}),
			);
			await expect
				.poll(
					async () =>
						(
							await observer.unsafe(
								`SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid = ${pidA}`,
							)
						).length,
					{ timeout: 5000 },
				)
				.toBe(0);
			await expect(
				adapter.create(
					{
						id: freshId,
						type: "task",
						title: "Distinct request after duplicate",
					},
					{ actor: "native-duplicate-proof" },
				),
			).resolves.toMatchObject({ id: freshId, revision: 0 });
			await replacement.unsafe("SELECT 1");
			expect(writers).toHaveLength(2);
			expect(inserts).toBe(3);
			await expect(
				reader.unsafe(
					`SELECT id, revision FROM work_items WHERE id IN ('${id}', '${freshId}') ORDER BY id`,
				),
			).resolves.toEqual([
				{ id, revision: 0 },
				{ id: freshId, revision: 0 },
			]);
		} finally {
			await Promise.allSettled(
				[...writers, reader, observer].map((client) =>
					client.end({ timeout: 0 }),
				),
			);
		}
	});
	it("knowledge and work-item writers share one database scope throughout a logical write", async () => {
		// Load the actual shipped JS bundles rather than Vitest workspace aliases.
		// Each public package embeds its own helper realm; the native DB mutex must still coordinate them.
		const { DoltBranchSessionRunner, DoltgresKnowledgeStoreAdapter } =
			(await import(
				/* @vite-ignore */ pathToFileURL(
					path.join(
						REPO_ROOT,
						"packages/knowledge-store/dist/adapters/doltgres/index.js",
					),
				).href
			)) as typeof import("@cogni/knowledge-store/adapters/doltgres");
		const { DoltgresWorkItemAdapter, WorkItemsBusyError } = (await import(
			/* @vite-ignore */ pathToFileURL(
				path.join(
					REPO_ROOT,
					"packages/work-items/dist/adapters/doltgres/index.js",
				),
			).href
		)) as typeof import("@cogni/work-items/adapters/doltgres");
		const knowledgeSql = postgres(dbUrl, { max: 1, fetch_types: false });
		const knowledgeRead = postgres(dbUrl, { max: 1, fetch_types: false });
		const workSql = postgres(dbUrl, { max: 1, fetch_types: false });
		const workRead = postgres(dbUrl, { max: 1, fetch_types: false });
		const store = new DoltgresKnowledgeStoreAdapter({
			sql: knowledgeRead,
			writerSession: new DoltBranchSessionRunner(knowledgeSql, {
				writerProtocol: "database",
			}),
		});
		const work = new DoltgresWorkItemAdapter(workSql, {
			writerLockProtocol: "database",
			readClient: workRead,
			lockWaitMs: 100,
			lockRetryMs: 10,
		});
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered: () => void = () => {};
		let failed: (error: unknown) => void = () => {};
		const ready = new Promise<void>((resolve, reject) => {
			entered = resolve;
			failed = reject;
		});
		let holding: Promise<unknown> | undefined;
		const id = toWorkItemId("task.9600");
		try {
			await store.registerDomain({ id: "scope-mix", name: "Scope proof" });
			await work.create(
				{ id, type: "task", title: "before mixed write" },
				{ actor: "mixed-principal" },
			);
			// Preserve the historical null-title case through the public write API.
			await store.withWrite(
				{
					operationId: "native.citation.seed",
					message: "seed direct citation pages"
				},
				async (write) => {
					await write.addKnowledge({
						id: "native-citation-root",
						domain: "scope-mix",
						title: "Citation root",
						content: "Root body",
						sourceType: "agent",
					});
					for (let i = 0; i < 7; i++) {
						const neighbor = `native-citation-${i}`;
						await write.addKnowledge({
							id: neighbor,
							domain: "scope-mix",
							title: `Neighbor ${i}`,
							content: "Neighbor body",
							sourceType: "agent",
						});
						await write.addCitation({
							id: `native-citation-edge-${i}`,
							citingId: i % 2 ? neighbor : "native-citation-root",
							citedId: i % 2 ? "native-citation-root" : neighbor,
							citationType: "supports",
						});
					}
					await write.deleteKnowledge("native-citation-0");
					await write.addKnowledge({
						id: "goal-native-committed",
						domain: "scope-mix",
						title: "Committed goal",
						content: "Existing commitment",
						entryType: "goal",
						evaluateAt: new Date("2027-01-01T00:00:00Z"),
						kpiBindings: [{ metricId: "metric-work", comparator: "lte", target: { value: 10, unit: "items" } }],
						sourceType: "human"
					});
				}
			);
			const mainBefore = await knowledgeRead.unsafe(
				"SELECT dolt_hashof('main') AS hash",
			);
			holding = store.withWrite(
				{
					operationId: "native.knowledge.workitem.mix",
					message: "mixed writer proof"
				},
				async (write) => {
					await write.addKnowledge({
						id: "native-mixed-scope",
						domain: "scope-mix",
						title: "Scoped knowledge",
						content: "Atomic content",
						entryType: "finding",
						sourceType: "agent",
					});
					await write.addKnowledge({
						id: "goal-native-dirty",
						domain: "scope-mix",
						title: "Uncommitted goal",
						content: "Must remain branch-local",
						entryType: "goal",
						evaluateAt: new Date("2027-02-01T00:00:00Z"),
						sourceType: "human"
					});
					entered();
					await gate;
					return "committed";
				}
			);
			void holding.catch(failed);
			await ready;
			// Both pages must finish before releasing the independently held writer.
			// The shipped JS read adapter stays on MAIN while the writer has dirty branch DML.
			let pageDeadline: ReturnType<typeof setTimeout> | undefined;
			const pages = await Promise.race([
				(async () => {
					const goals = await store.listActiveGoals();
					expect(goals).toContainEqual({
						id: "goal-native-committed",
						title: "Committed goal",
						content: "Existing commitment",
						evaluateAt: new Date("2027-01-01T00:00:00Z"),
						kpiBindings: [{ metricId: "metric-work", comparator: "lte", target: { value: 10, unit: "items" } }]
					});
					expect(goals.some((goal) => goal.id === "goal-native-dirty")).toBe(
						false
					);
					const first = await store.listCitationLinks("native-citation-root");
					expect(first.links.map((link) => link.id)).toEqual(
						Array.from({ length: 5 }, (_, i) => `native-citation-edge-${i}`),
					);
					expect(first.nextCursor).toBe("native-citation-edge-4");
					const cursor = first.nextCursor;
					if (!cursor) throw new Error("missing citation continuation cursor");
					const second = await store.listCitationLinks("native-citation-root", cursor);
					expect(second.links.map((link) => link.id)).toEqual([
						"native-citation-edge-5",
						"native-citation-edge-6",
					]);
					expect(second.nextCursor).toBeNull();
					return [...first.links, ...second.links];
				})(),
				new Promise<never>((_, reject) => {
					pageDeadline = setTimeout(
						() => reject(new Error("citation read waited for writer release")),
						2_000,
					);
				})
			]).finally(() => clearTimeout(pageDeadline));
			expect(new Set(pages.map((link) => link.id)).size).toBe(7);
			for (const link of pages) {
				expect([link.citingId, link.citedId]).toContain("native-citation-root");
				expect(link).not.toHaveProperty("content");
				expect(link).not.toHaveProperty("outcome");
			}
			expect(pages[0]).toMatchObject({
				sourceTitle: "Citation root", targetTitle: null, context: null,
			});
			expect(pages[1]).toMatchObject({
				sourceTitle: "Neighbor 1", targetTitle: "Citation root",
			});
			await expect(store.getKnowledge("native-mixed-scope")).resolves.toBeNull();
			expect(
				await knowledgeRead.unsafe("SELECT dolt_hashof('main') AS hash"),
			).toEqual(mainBefore);
			expect(await knowledgeRead.unsafe("SELECT * FROM dolt_status")).toHaveLength(0);
			await expect(
				work.patch({ reason: "test change", id, set: { title: "must wait" } }, { actor: "mixed-principal" }),
			).rejects.toBeInstanceOf(WorkItemsBusyError);
			await expect(work.get(id)).resolves.toMatchObject({
				title: "before mixed write",
			});
			release();
			await expect(holding).resolves.toBe("committed");
			expect((await store.listActiveGoals()).map((goal) => goal.id)).toContain(
				"goal-native-dirty"
			);
			await expect(
				store.getKnowledge("native-mixed-scope"),
			).resolves.toMatchObject({ content: "Atomic content" });
			await expect(
				work.patch(
					{ reason: "test change", id, set: { title: "after knowledge acknowledgement" } },
					{ actor: "mixed-principal" },
				),
			).resolves.toMatchObject({ title: "after knowledge acknowledgement" });
		} finally {
			release();
			await holding?.catch(() => undefined);
			await Promise.all(
				[knowledgeSql, knowledgeRead, workSql, workRead].map((client) =>
					client.end({ timeout: 0 }),
				),
			);
		}
	}, 15_000);

	it("frees a destroyed session's advisory lock for a fresh session (bug.0042 fencing premise)", async () => {
		// Writer settlement treats "a fresh session wins the writer lock" as proof
		// that the abandoned session holds nothing. Prove Doltgres frees an ended
		// session's advisory lock, idle or mid-statement.
		const client = () => postgres(dbUrl, { max: 1, fetch_types: false });
		const held = (rows: ReadonlyArray<Record<string, unknown>>) => {
			const value = rows[0]?.locked;
			const scalar = Array.isArray(value) ? value[0] : value;
			return scalar === true || scalar === 1 || scalar === "true" || scalar === "t";
		};
		const fresh = client();
		const blocker = client();
		try {
			const idle = client();
			await idle.unsafe("SELECT pg_advisory_lock(9504201)");
			expect(
				held(await fresh.unsafe("SELECT pg_try_advisory_lock(9504201) AS locked")),
			).toBe(false);
			await idle.end({ timeout: 0 });
			await expect
				.poll(
					async () =>
						held(await fresh.unsafe("SELECT pg_try_advisory_lock(9504201) AS locked")),
					{ timeout: 10_000, interval: 100 },
				)
				.toBe(true);
			await fresh.unsafe("SELECT pg_advisory_unlock(9504201)");

			const busy = client();
			await busy.unsafe("SELECT pg_advisory_lock(9504202)");
			await blocker.unsafe("SELECT pg_advisory_lock(9504203)");
			const inflight = busy
				.unsafe("SELECT pg_advisory_lock(9504203)")
				.then(() => undefined, (error: unknown) => error);
			await new Promise((resolve) => setTimeout(resolve, 100));
			await busy.end({ timeout: 0 });
			await expect(inflight).resolves.toBeInstanceOf(Error);
			// Its statement may hold the session until it ends; let it end.
			await blocker.unsafe("SELECT pg_advisory_unlock(9504203)");
			await expect
				.poll(
					async () =>
						held(await fresh.unsafe("SELECT pg_try_advisory_lock(9504202) AS locked")),
					{ timeout: 10_000, interval: 100 },
				)
				.toBe(true);
			await fresh.unsafe("SELECT pg_advisory_unlock(9504202)");
		} finally {
			await Promise.all([fresh, blocker].map((c) => c.end({ timeout: 0 })));
		}
	}, 30_000);

	it("WorkItemRankPolicy proves exact TS === Doltgres 0.57.3 SQL parity across AST nodes, predicates, malformed JSONB, pagination, and gates", async () => {
		const url = await summaryDatabase("rank-policy");
		const writer = postgres(url, { max: 1, fetch_types: false });
		const reader = postgres(url, { max: 1, fetch_types: false });
		try {
			interface SeedRow {
				id: string;
				type: string;
				status: string;
				priority: number | null;
				scores: unknown;
				labels: unknown;
				moves: unknown;
			}
			const full = (o: Partial<Record<string, unknown>> = {}) => ({
				goal: { v: 4 },
				time: { v: 3 },
				unblocks: { v: 4 },
				ease: { v: 4 },
				confidence: { v: 4 },
				agent: { v: 4 },
				...o,
			});
			const rows: SeedRow[] = [
				{
					id: "task.8001",
					type: "task",
					status: "needs_implement",
					priority: 1,
					scores: full({ ev: { v: 5 } }),
					labels: ["goal:g1", "p0_hot", "wild%card!bang", "it's"],
					moves: [
						{ metricId: "m-slot0", direction: "up", baselineObservationId: null },
						{ metricId: "m-slot1", direction: "down", baselineObservationId: null },
						{ metricId: "m-slot2", direction: null, baselineObservationId: "fleet-train-lag" },
					],
				},
				{
					id: "bug.8002",
					type: "bug",
					status: "needs_design",
					priority: null,
					scores: full({ ease: { v: 5 }, ev: { v: 0 } }),
					labels: ["p0Xhot", "goal:g1"],
					moves: [{ metricId: "fleet-train-lag", direction: "down", baselineObservationId: null }],
				},
				{
					id: "story.8003",
					type: "story",
					status: "needs_implement",
					priority: 5,
					scores: { goal: { v: 3 }, time: { v: 2 }, unblocks: { v: 1 }, ease: { v: "4" }, confidence: { v: true }, agent: { v: 4 } },
					labels: { not: "an-array", fake: "p0_hot" },
					moves: { not: "an-array" },
				},
				{
					id: "spike.8004",
					type: "spike",
					status: "needs_research",
					priority: 3,
					scores: { goal: { v: 4 } },
					labels: [],
					moves: [null],
				},
				{
					id: "subtask.8005",
					type: "subtask",
					status: "needs_implement",
					priority: 2,
					scores: full({ ease: { v: 1 }, goal: { v: 2 } }),
					labels: ["goal:g1"],
					moves: [{ metricId: "fleet-train-lag", direction: "invalid-dir", baselineObservationId: null }],
				},
				{
					id: "task.8006",
					type: "task",
					status: "needs_implement",
					priority: 4,
					scores: null,
					labels: "not-an-array",
					moves: [],
				},
				{
					id: "task.8007",
					type: "task",
					status: "needs_implement",
					priority: null,
					scores: full({ ease: { v: 2 }, time: { v: 0 } }),
					labels: ["wildXcard!bang"],
					moves: null,
				},
				{
					id: "task.8008",
					type: "task",
					status: "needs_implement",
					priority: 2,
					scores: { goal: { v: 3 }, time: { v: 5 }, ease: { v: 3 }, ev: { v: "bad" } },
					labels: ["it's", "p0_hot"],
					moves: [
						null,
						null,
						null,
						{ metricId: "m-slot3", direction: "down", baselineObservationId: null },
					],
				},
			];

			for (const row of rows) {
				await writer.unsafe(
					`INSERT INTO work_items (id, type, title, status, node, priority, scores, labels, moves) VALUES (${literal(row.id)}, ${literal(row.type)}, ${literal(`rank ${row.id}`)}, ${literal(row.status)}, 'rank-policy', ${row.priority === null ? "NULL" : row.priority}, ${row.scores === null ? "NULL" : `${literal(JSON.stringify(row.scores))}::jsonb`}, ${`${literal(JSON.stringify(row.labels))}::jsonb`}, ${row.moves === null ? "NULL" : `${literal(JSON.stringify(row.moves))}::jsonb`})`,
				);
			}
			await commitSummarySeed(writer);

			const assertParity = async (
				label: string,
				compiled: ReturnType<typeof compileWorkItemRankPolicy>,
				toInput: (row: SeedRow) => Parameters<typeof compiled.evaluate>[0],
			) => {
				const sqlRows = (await reader.unsafe(
					`SELECT id, (${compiled.toSql()}) AS score FROM work_items ORDER BY id ASC`,
				)) as Array<{ id: string; score: number | string | null }>;
				expect(sqlRows.length, label).toBe(rows.length);
				const byId = new Map(sqlRows.map((r) => [String(r.id), r.score]));
				for (const row of rows) {
					const tsValue = compiled.evaluate(toInput(row));
					const rawSql = byId.get(row.id);
					if (tsValue === undefined) {
						expect(rawSql, `${label} ${row.id} expected NULL`).toBeNull();
					} else {
						expect(rawSql, `${label} ${row.id} expected finite number`).not.toBeNull();
						expect(Number(rawSql), `${label} ${row.id}`).toBeCloseTo(tsValue, 10);
					}
				}
			};

			const evalInput = (r: SeedRow) => ({
				scores:
					r.scores && typeof r.scores === "object"
						? (r.scores as Record<string, { v: number }>)
						: undefined,
				labels: Array.isArray(r.labels) ? (r.labels as string[]) : undefined,
				status: r.status,
				type: r.type,
				moves: Array.isArray(r.moves) ? (r.moves as unknown[]) : undefined,
				priority: r.priority,
			});

			// 1. Default policy bit-for-bit parity.
			await assertParity("default", DEFAULT_COMPILED_RANK_POLICY, evalInput);
			expect(rankScoreSql(DEFAULT_WORK_ITEM_RANK_POLICY)).toBe(DEFAULT_COMPILED_RANK_POLICY.toSql());

			// 2. Custom-axis fallback + LIKE wildcards + single quotes + slots 0..2 + invalid direction + [null] + NULL priority under NOT.
			const predicatePolicy = compileWorkItemRankPolicy(
				createWeightedRankPolicy({
					id: "parity-predicates",
					version: 1,
					requiredAxes: ["goal"],
					numeratorWeights: { goal: 2, ev: 1 },
					numeratorFallbacks: { ev: 2.5 },
					easeFallback: 4,
					confidenceScale: false,
					multipliers: [
						{
							when: {
								kind: "and",
								predicates: [
									{ kind: "hasLabel", label: "p0_hot" },
									{ kind: "statusIn", statuses: ["needs_implement", "needs_design"] },
									{ kind: "typeIn", types: ["task", "bug", "subtask"] },
								],
							},
							factor: 2,
						},
						{ when: { kind: "hasLabel", label: "wild%card!bang" }, factor: 3 },
						{ when: { kind: "hasLabel", label: "it's" }, factor: 5 },
						{ when: { kind: "movesMetric", metricId: "m-slot2" }, factor: 7 },
						{ when: { kind: "movesMetric", metricId: "fleet-train-lag" }, factor: 11 },
						{ when: { kind: "hasMoves" }, factor: 13 },
						{
							when: {
								kind: "or",
								predicates: [
									{ kind: "priorityLte", value: 1 },
									{ kind: "not", predicate: { kind: "priorityLte", value: 5 } },
								],
							},
							factor: 17,
						},
					],
				}),
			);
			await assertParity("predicates", predicatePolicy, evalInput);

			// 3. Safe division <= 0, lookup misses, and NULL-propagating binary minmax.
			const safeDivPolicy = compileWorkItemRankPolicy({
				id: "parity-safe-div",
				version: 1,
				requiredAxes: ["goal"],
				expr: {
					kind: "op",
					op: "/",
					left: { kind: "axis", name: "goal" },
					right: { kind: "axis", name: "time", fallback: 0 },
				},
			});
			await assertParity("safe-div", safeDivPolicy, evalInput);

			const negDivPolicy = compileWorkItemRankPolicy({
				id: "parity-neg-div",
				version: 1,
				requiredAxes: ["goal"],
				expr: {
					kind: "op",
					op: "/",
					left: { kind: "axis", name: "goal" },
					right: { kind: "axis", name: "time", fallback: -2 },
				},
			});
			await assertParity("neg-div", negDivPolicy, evalInput);

			const lookupMinmaxPolicy = compileWorkItemRankPolicy({
				id: "parity-lookup-minmax",
				version: 1,
				requiredAxes: ["goal"],
				expr: {
					kind: "minmax",
					fn: "min",
					left: {
						kind: "lookup",
						input: { kind: "axis", name: "goal" },
						table: { "2": 20, "4": 40 },
					},
					right: {
						kind: "minmax",
						fn: "max",
						left: { kind: "axis", name: "time" },
						right: { kind: "const", value: 3 },
					},
				},
			});
			await assertParity("lookup-minmax", lookupMinmaxPolicy, evalInput);

			// 3b. Overflow guard parity (1e9 / 1e-300 and (1 / 1e-300) * 1e9 -> NULL, no 22003/Inf),
			// subtraction (op: "-"), computed non-integer lookup input (goal / 2), and slot-3 shift.
			const overflowDivPolicy = compileWorkItemRankPolicy({
				id: "parity-overflow-div",
				version: 1,
				requiredAxes: ["goal"],
				expr: {
					kind: "op",
					op: "/",
					left: { kind: "const", value: 1e9 },
					right: { kind: "const", value: 1e-300 },
				},
			});
			await assertParity("overflow-div", overflowDivPolicy, evalInput);

			const overflowMulPolicy = compileWorkItemRankPolicy({
				id: "parity-overflow-mul",
				version: 1,
				requiredAxes: ["goal"],
				expr: {
					kind: "op",
					op: "*",
					left: {
						kind: "op",
						op: "/",
						left: { kind: "const", value: 1 },
						right: { kind: "const", value: 1e-300 },
					},
					right: { kind: "const", value: 1e9 },
				},
			});
			await assertParity("overflow-mul", overflowMulPolicy, evalInput);

			const pos1e308 = {
				kind: "op" as const,
				op: "/" as const,
				left: { kind: "const" as const, value: 1e8 },
				right: { kind: "const" as const, value: 1e-300 },
			};
			const neg1e308 = {
				kind: "op" as const,
				op: "/" as const,
				left: { kind: "const" as const, value: -1e8 },
				right: { kind: "const" as const, value: 1e-300 },
			};
			const branchCond = { kind: "priorityLte" as const, value: 1 };
			await assertParity(
				"add-overflow",
				compileWorkItemRankPolicy({
					id: "parity-add-overflow",
					version: 1,
					requiredAxes: ["goal"],
					expr: { kind: "op", op: "+", left: pos1e308, right: pos1e308 },
				}),
				evalInput,
			);
			await assertParity(
				"add-cancel",
				compileWorkItemRankPolicy({
					id: "parity-add-cancel",
					version: 1,
					requiredAxes: ["goal"],
					expr: {
						kind: "op",
						op: "+",
						left: {
							kind: "when",
							condition: branchCond,
							then: pos1e308,
							else: neg1e308,
						},
						right: pos1e308,
					},
				}),
				evalInput,
			);
			await assertParity(
				"sub-overflow-pos",
				compileWorkItemRankPolicy({
					id: "parity-sub-overflow-pos",
					version: 1,
					requiredAxes: ["goal"],
					expr: { kind: "op", op: "-", left: pos1e308, right: neg1e308 },
				}),
				evalInput,
			);
			await assertParity(
				"sub-overflow-neg",
				compileWorkItemRankPolicy({
					id: "parity-sub-overflow-neg",
					version: 1,
					requiredAxes: ["goal"],
					expr: { kind: "op", op: "-", left: neg1e308, right: pos1e308 },
				}),
				evalInput,
			);
			await assertParity(
				"mul-unbounded-zero",
				compileWorkItemRankPolicy({
					id: "parity-mul-unbounded-zero",
					version: 1,
					requiredAxes: ["goal"],
					expr: {
						kind: "op",
						op: "*",
						left: pos1e308,
						right: {
							kind: "when",
							condition: branchCond,
							then: { kind: "const", value: 2 },
							else: { kind: "const", value: 0 },
						},
					},
				}),
				evalInput,
			);
			await assertParity(
				"div-neg-max",
				compileWorkItemRankPolicy({
					id: "parity-div-neg-max",
					version: 1,
					requiredAxes: ["goal"],
					expr: {
						kind: "op",
						op: "/",
						left: { kind: "const", value: 1 },
						right: {
							kind: "when",
							condition: branchCond,
							then: { kind: "const", value: 1 },
							else: neg1e308,
						},
					},
				}),
				evalInput,
			);

			const subAndComputedLookup = compileWorkItemRankPolicy({
				id: "parity-sub-lookup",
				version: 1,
				requiredAxes: ["goal"],
				expr: {
					kind: "op",
					op: "-",
					left: {
						kind: "lookup",
						input: {
							kind: "op",
							op: "/",
							left: { kind: "axis", name: "goal" },
							right: { kind: "const", value: 2 },
						},
						table: { "1": 10, "2": 20, "3": 30 },
					},
					right: { kind: "axis", name: "time", fallback: 1 },
				},
			});
			await assertParity("sub-computed-lookup", subAndComputedLookup, evalInput);

			const slotShiftPolicy = compileWorkItemRankPolicy({
				id: "parity-slot-shift",
				version: 1,
				requiredAxes: ["goal"],
				expr: {
					kind: "when",
					condition: { kind: "movesMetric", metricId: "m-slot3" },
					then: { kind: "const", value: 100 },
					else: { kind: "axis", name: "goal" },
				},
			});
			await assertParity("slot-shift", slotShiftPolicy, evalInput);
			const shiftAdapter = new WorkspaceDoltgresWorkItemAdapter(writer, {
				readClient: reader,
				readConnectionBudget: 2,
				queryTimeoutMs: 5000,
				logger: stageLogger,
				rankPolicy: slotShiftPolicy,
			});
			const shiftSummaries = await shiftAdapter.listSummaries({ limit: 20 });
			expect(shiftSummaries.items.find((i) => i.id === "task.8008")?.rankScore).toBe(3);
			const boardCols = await shiftAdapter.listBoardColumns(
				{},
				["needs_implement"],
				10,
			);
			expect(
				boardCols.columns[0]?.items.find((i) => i.id === "task.8008")?.rankScore,
			).toBe(3);

			// 4. scored filter semantics when requiredAxes exist but safe division returns NULL.
			const adapter = new WorkspaceDoltgresWorkItemAdapter(writer, {
				readClient: reader,
				readConnectionBudget: 2,
				queryTimeoutMs: 5000,
				logger: stageLogger,
				rankPolicy: safeDivPolicy,
			});
			const scoredPage = await adapter.listSummaries({ scored: true, limit: 20 });
			const unscoredPage = await adapter.listSummaries({ scored: false, limit: 20 });
			expect(scoredPage.items.map((i) => i.id)).not.toContain("spike.8004");
			expect(unscoredPage.items.map((i) => i.id)).toContain("spike.8004");
			expect(unscoredPage.items.find((i) => i.id === "spike.8004")?.rankScore).toBeNull();
			expect(unscoredPage.items.map((i) => i.id)).toContain("task.8007");
			expect(scoredPage.items.every((i) => typeof i.rankScore === "number")).toBe(true);

			// 5. NULL-last keyset pagination + v3 cursor policyHash mismatch rejection.
			const seenIds: string[] = [];
			let cursor: string | undefined;
			do {
				const page = await adapter.listSummaries({
					sortBy: "rankScore",
					sortDirection: "desc",
					limit: 2,
					...(cursor ? { cursor } : {}),
				});
				seenIds.push(...page.items.map((i) => i.id));
				cursor = page.nextCursor;
			} while (cursor);
			expect(seenIds.length).toBe(rows.length);
			expect(new Set(seenIds).size).toBe(rows.length);
			// All scored rows precede NULL rows.
			const firstNullIdx = seenIds.findIndex((id) =>
				unscoredPage.items.some((u) => u.id === id),
			);
			if (firstNullIdx >= 0) {
				expect(
					seenIds
						.slice(firstNullIdx)
						.every((id) => unscoredPage.items.some((u) => u.id === id)),
				).toBe(true);
			}
			const wrongHashCursor = workspaceEncodeCursor({
				v: 3,
				policyHash: DEFAULT_COMPILED_RANK_POLICY.hash,
				filter: workspaceQueryIdentity({}),
				sortBy: "rankScore",
				sortDirection: "desc",
				key: null,
				id: "task.8001",
			});
			await expect(
				adapter.listSummaries({ cursor: wrongHashCursor }),
			).rejects.toThrow(WorkspaceInvalidCursorError);

			// 6. Custom requiredAxes triage gate parity.
			const triageArtifact = {
				id: "wia-t1",
				itemId: "spike.8004",
				kind: "triage" as const,
				subject: "work:spike.8004",
				verdict: "design" as const,
				rows: undefined,
				note: "gap",
				itemRevision: 1,
				seq: 1,
				author: "agent",
			};
			expect(
				workspaceEvaluateMove(
					{
						id: "spike.8004",
						type: "spike",
						labels: ["goal:g1"],
						scores: { goal: { v: 4 } },
						statusRevision: 0,
					},
					"needs_triage",
					"needs_design",
					[triageArtifact],
					{ rankPolicy: safeDivPolicy },
				),
			).toEqual({ ok: true });
			expect(
				workspaceEvaluateMove(
					{
						id: "spike.8004",
						type: "spike",
						labels: ["goal:g1"],
						scores: { goal: { v: 4 } },
						statusRevision: 0,
					},
					"needs_triage",
					"needs_design",
					[triageArtifact],
					{ rankPolicy: DEFAULT_COMPILED_RANK_POLICY },
				),
			).toMatchObject({ ok: false, missing: "scores" });
		} finally {
			await Promise.all([writer.end({ timeout: 5 }), reader.end({ timeout: 5 })]);
		}
	}, 60_000);
});
