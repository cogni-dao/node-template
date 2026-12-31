// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// biome-ignore-all lint/suspicious/noThenProperty: declarative AST branch key matching JSON spec (never a Promise/thenable)

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Sql } from "postgres";
import { describe, expect, it } from "vitest";
import { DoltgresWorkItemAdapter } from "../src/adapters/doltgres/adapter.js";
import {
	decodeCursor,
	encodeCursor,
	InvalidCursorError,
	queryIdentity,
} from "../src/adapters/doltgres/cursor.js";
import { MarkdownWorkItemAdapter } from "../src/adapters/markdown/adapter.js";
import {
	canonicalizeJson,
	canonicalJsonSha256,
	sha256Hex,
} from "../src/canonical-sha256.js";
import { WorkItemDtoSchema, WorkItemSummarySchema } from "../src/contracts.js";
import { evaluateMove } from "../src/gates.js";
import * as root from "../src/index.js";
import { evaluateMergeReadiness } from "../src/merge-readiness.js";
import { compareWorkItems, workItemOrderKey } from "../src/query-order.js";
import {
	compileWorkItemRankPolicy,
	createWeightedRankPolicy,
	DEFAULT_COMPILED_RANK_POLICY,
	DEFAULT_WORK_ITEM_RANK_POLICY,
	describeWorkItemRankPolicy,
	evaluateRank,
	handleWorkRankPolicyRequest,
	RANK_POLICY_LIMITS,
	rankScoreSql,
	WORK_RANK_POLICY_EVENTS,
	type WorkItemRankPolicy,
	WorkItemRankPolicyError,
} from "../src/rank-policy.js";
import { rankScore } from "../src/scores.js";
import {
	toWorkItemDto,
	toWorkItemId,
	type WorkItem,
	type WorkItemScores,
} from "../src/types.js";
import {
	independentReadPool,
	makeFakeDoltgresSql,
} from "./adapters/fake-doltgres-sql.js";

function fullScores(
	overrides: Partial<Record<string, number>> = {},
): WorkItemScores {
	const base: Record<string, number> = {
		goal: 4,
		time: 3,
		unblocks: 4,
		ease: 4,
		confidence: 4,
		agent: 4,
		...overrides,
	};
	return Object.fromEntries(
		Object.entries(base).map(([axis, v]) => [axis, { v }]),
	);
}

function makeItem(overrides: Partial<WorkItem> = {}): WorkItem {
	return {
		id: toWorkItemId("task.0001"),
		type: "task",
		title: "Sample",
		status: "needs_implement",
		node: "shared",
		actor: "ai",
		assignees: [],
		externalRefs: [],
		labels: ["goal:goal-a"],
		specRefs: [],
		revision: 1,
		deployVerified: false,
		createdAt: "2026-12-01T00:00:00Z",
		updatedAt: "2026-12-01T00:00:00Z",
		scores: fullScores(),
		...overrides,
	};
}

describe("canonical-sha256 helper", () => {
	it("matches node:crypto sha256 exactly even without global TextEncoder (JSDOM)", () => {
		const sample = {
			b: [1, undefined, { z: 2, a: 3 }],
			a: "hello 🚀 café",
			c: undefined,
		};
		const canonical = canonicalizeJson(sample);
		expect(canonical).toBe('{"a":"hello 🚀 café","b":[1,null,{"a":3,"z":2}]}');
		const expected = createHash("sha256").update(canonical).digest("hex");
		const origTextEncoder = globalThis.TextEncoder;
		try {
			Object.defineProperty(globalThis, "TextEncoder", {
				value: undefined,
				configurable: true,
				writable: true,
			});
			expect(sha256Hex(canonical)).toBe(expected);
			expect(canonicalJsonSha256(sample)).toBe(expected);
		} finally {
			Object.defineProperty(globalThis, "TextEncoder", {
				value: origTextEncoder,
				configurable: true,
				writable: true,
			});
		}
	});
});

describe("WorkItemRankPolicy defaults and barrel surface", () => {
	it("keeps raw SQL emitters off the root barrel", () => {
		expect("rankScoreSql" in root).toBe(false);
		expect(typeof root.compileWorkItemRankPolicy).toBe("function");
		expect(typeof root.createWeightedRankPolicy).toBe("function");
		expect(typeof root.handleWorkRankPolicyRequest).toBe("function");
	});

	it("matches legacy rankScore bit-for-bit across all ease values and missing axes", () => {
		const weights: Record<number, number> = {
			5: 1,
			4: 1.5,
			3: 2.5,
			2: 5,
			1: 8,
		};
		for (let ease = 1; ease <= 5; ease += 1) {
			for (let goal = 1; goal <= 5; goal += 1) {
				const scores = fullScores({
					ease,
					goal,
					time: 2,
					unblocks: 3,
					confidence: 4,
				});
				const expected = (((goal + 2 + 3) / (weights[ease] ?? 1)) * 4) / 5;
				expect(DEFAULT_COMPILED_RANK_POLICY.evaluate({ scores })).toBe(
					expected,
				);
				expect(evaluateRank(scores)).toBe(expected);
				expect(rankScore(scores)).toBe(expected);
			}
		}
		expect(
			DEFAULT_COMPILED_RANK_POLICY.evaluate({
				scores: fullScores({ agent: 0 }),
			}),
		).toBeUndefined();
		const withoutGoal = fullScores();
		delete (withoutGoal as Record<string, unknown>).goal;
		expect(
			DEFAULT_COMPILED_RANK_POLICY.evaluate({ scores: withoutGoal }),
		).toBeUndefined();
	});

	it("produces deterministic canonical hash independent of key order", () => {
		const a = compileWorkItemRankPolicy({
			id: "order-test",
			version: 1,
			description: "same",
			requiredAxes: ["goal"],
			expr: {
				kind: "op",
				op: "+",
				left: { kind: "axis", name: "goal" },
				right: { kind: "const", value: 2 },
			},
		});
		const b = compileWorkItemRankPolicy({
			expr: {
				right: { value: 2, kind: "const" },
				left: { name: "goal", kind: "axis" },
				op: "+",
				kind: "op",
			},
			requiredAxes: ["goal"],
			description: "same",
			version: 1,
			id: "order-test",
		});
		expect(a.hash).toBe(b.hash);
		expect(Object.isFrozen(a)).toBe(true);
		expect(Object.isFrozen(a.policy)).toBe(true);
		expect(Object.isFrozen(a.requiredAxes)).toBe(true);
	});

	it("validates Wire DTO null vs undefined semantics", () => {
		expect(WorkItemDtoSchema.shape.rankScore.safeParse(4.2).success).toBe(true);
		expect(WorkItemDtoSchema.shape.rankScore.safeParse(null).success).toBe(
			true,
		);
		expect(WorkItemDtoSchema.shape.rankScore.safeParse(undefined).success).toBe(
			true,
		);
		expect(WorkItemSummarySchema.shape.rankScore.safeParse(null).success).toBe(
			true,
		);
		expect(WorkItemSummarySchema.shape.rankScore.safeParse(3.5).success).toBe(
			true,
		);
	});
});

describe("compileWorkItemRankPolicy validation bounds", () => {
	const basePolicy = (
		expr: WorkItemRankPolicy["expr"],
		extra: Partial<WorkItemRankPolicy> = {},
	): WorkItemRankPolicy => ({
		id: "test-policy",
		version: 1,
		requiredAxes: ["goal"],
		expr,
		...extra,
	});

	it("rejects unknown keys, bad ids, bad versions, duplicate/empty requiredAxes", () => {
		expect(() =>
			compileWorkItemRankPolicy({
				...DEFAULT_WORK_ITEM_RANK_POLICY,
				extra: true,
			} as WorkItemRankPolicy),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({ kind: "const", value: 1 }, { id: "BAD ID!" }),
			),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({ kind: "const", value: 1 }, { version: 0 }),
			),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({ kind: "const", value: 1 }, { requiredAxes: [] }),
			),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy(
					{ kind: "const", value: 1 },
					{ requiredAxes: ["goal", "goal"] },
				),
			),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({
					kind: "axis",
					name: "goal",
					extra: 1,
				} as WorkItemRankPolicy["expr"]),
			),
		).toThrow(WorkItemRankPolicyError);
	});

	it("rejects non-finite and out-of-range constants and empty combinators", () => {
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({ kind: "const", value: Number.NaN }),
			),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({
					kind: "const",
					value: RANK_POLICY_LIMITS.maxMagnitude + 1,
				}),
			),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({
					kind: "when",
					condition: { kind: "statusIn", statuses: [] },
					then: { kind: "const", value: 1 },
					else: { kind: "const", value: 2 },
				}),
			),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({
					kind: "when",
					condition: { kind: "typeIn", types: [] },
					then: { kind: "const", value: 1 },
					else: { kind: "const", value: 2 },
				}),
			),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({
					kind: "when",
					condition: { kind: "and", predicates: [] },
					then: { kind: "const", value: 1 },
					else: { kind: "const", value: 2 },
				}),
			),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({
					kind: "when",
					condition: { kind: "or", predicates: [] },
					then: { kind: "const", value: 1 },
					else: { kind: "const", value: 2 },
				}),
			),
		).toThrow(WorkItemRankPolicyError);
	});

	it("rejects dangerous label/metricId characters, invalid lookup keys, and depth/node/SQL overflow", () => {
		for (const badLabel of ["", 'a"b', "a\\b", "a\nb"]) {
			expect(() =>
				compileWorkItemRankPolicy(
					basePolicy({
						kind: "when",
						condition: { kind: "hasLabel", label: badLabel },
						then: { kind: "const", value: 1 },
						else: { kind: "const", value: 0 },
					}),
				),
			).toThrow(WorkItemRankPolicyError);
		}
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({
					kind: "when",
					condition: { kind: "movesMetric", metricId: "bad'id" },
					then: { kind: "const", value: 1 },
					else: { kind: "const", value: 0 },
				}),
			),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({
					kind: "lookup",
					input: { kind: "axis", name: "goal" },
					table: {},
				}),
			),
		).toThrow(WorkItemRankPolicyError);
		expect(() =>
			compileWorkItemRankPolicy(
				basePolicy({
					kind: "lookup",
					input: { kind: "axis", name: "goal" },
					table: { "6": 1 } as unknown as Record<"1", number>,
				}),
			),
		).toThrow(WorkItemRankPolicyError);

		let deep: WorkItemRankPolicy["expr"] = { kind: "axis", name: "goal" };
		for (let i = 0; i < 17; i += 1) {
			deep = {
				kind: "op",
				op: "+",
				left: deep,
				right: { kind: "const", value: 1 },
			};
		}
		expect(() => compileWorkItemRankPolicy(basePolicy(deep))).toThrow(/depth/);

		// 4 nested minmax levels = 31 AST nodes, depth 5 (under node/depth limits),
		// yet exponential SQL expansion exceeds maxSqlChars (16,384).
		let minmax: WorkItemRankPolicy["expr"] = { kind: "axis", name: "goal" };
		for (let i = 0; i < 4; i += 1) {
			minmax = { kind: "minmax", fn: "min", left: minmax, right: minmax };
		}
		expect(() => compileWorkItemRankPolicy(basePolicy(minmax))).toThrow(/SQL/);

		// Balanced binary tree of depth 7 = 127 nodes (under maxDepth 16), exceeding maxNodes (64).
		const balanced = (depth: number): WorkItemRankPolicy["expr"] =>
			depth <= 1
				? { kind: "const", value: 1 }
				: {
						kind: "op",
						op: "+",
						left: balanced(depth - 1),
						right: balanced(depth - 1),
					};
		expect(() => compileWorkItemRankPolicy(basePolicy(balanced(7)))).toThrow(
			/max node count/,
		);
	});

	it("matches labels via literal STRPOS and escapes single quotes in hasLabel SQL", () => {
		const compiled = compileWorkItemRankPolicy(
			basePolicy({
				kind: "when",
				condition: { kind: "hasLabel", label: "a_b%c!d'e" },
				then: { kind: "const", value: 10 },
				else: { kind: "const", value: 1 },
			}),
		);
		const sql = compiled.toSql();
		expect(sql).toContain("STRPOS(CAST(labels AS TEXT), '[') = 1");
		expect(sql).toContain(`STRPOS(CAST(labels AS TEXT), '"a_b%c!d''e"') > 0`);
		expect(sql).not.toContain("ESCAPE");
		expect(sql).not.toContain("LIKE");
	});

	it("compiles a deep linear policy under maxSqlChars without false-positive rejection", () => {
		let linear: WorkItemRankPolicy["expr"] = { kind: "axis", name: "goal" };
		for (let i = 0; i < 14; i += 1) {
			linear = {
				kind: "op",
				op: "+",
				left: linear,
				right: { kind: "axis", name: "time" },
			};
		}
		const compiled = compileWorkItemRankPolicy(basePolicy(linear));
		expect(compiled.toSql().length).toBeLessThan(
			RANK_POLICY_LIMITS.maxSqlChars,
		);
	});
});

describe("AST evaluation semantics", () => {
	it("supports axis fallback on missing, v:0, and malformed non-required axes", () => {
		const policy = compileWorkItemRankPolicy({
			id: "custom-ev",
			version: 1,
			requiredAxes: ["goal"],
			expr: {
				kind: "op",
				op: "+",
				left: { kind: "axis", name: "goal" },
				right: { kind: "axis", name: "ev", fallback: 2.5 },
			},
		});
		expect(policy.evaluate({ scores: { goal: { v: 4 } } })).toBe(6.5);
		expect(policy.evaluate({ scores: { goal: { v: 4 }, ev: { v: 0 } } })).toBe(
			6.5,
		);
		expect(
			policy.evaluate({
				scores: {
					goal: { v: 4 },
					ev: { v: "bad" as unknown as number },
				},
			}),
		).toBe(6.5);
		expect(policy.evaluate({ scores: { goal: { v: 4 }, ev: { v: 3 } } })).toBe(
			7,
		);
		expect(
			policy.evaluate({ scores: { goal: { v: 0 }, ev: { v: 3 } } }),
		).toBeUndefined();
		expect(policy.toSql()).toContain("COALESCE(");
	});

	it("handles safe division <= 0, lookup misses, NULL-propagating minmax, -0 normalization, and overflow", () => {
		const divPolicy = compileWorkItemRankPolicy({
			id: "safe-div",
			version: 1,
			requiredAxes: ["goal"],
			expr: {
				kind: "op",
				op: "/",
				left: { kind: "axis", name: "goal" },
				right: { kind: "axis", name: "ease", fallback: 0 },
			},
		});
		expect(divPolicy.evaluate({ scores: { goal: { v: 4 } } })).toBeUndefined();
		expect(
			divPolicy.evaluate({ scores: { goal: { v: 4 }, ease: { v: 2 } } }),
		).toBe(2);

		const negDivPolicy = compileWorkItemRankPolicy({
			id: "safe-neg-div",
			version: 1,
			requiredAxes: ["goal"],
			expr: {
				kind: "op",
				op: "/",
				left: { kind: "axis", name: "goal" },
				right: { kind: "axis", name: "ease", fallback: -2 },
			},
		});
		expect(
			negDivPolicy.evaluate({ scores: { goal: { v: 4 } } }),
		).toBeUndefined();
		expect(
			negDivPolicy.evaluate({ scores: { goal: { v: 4 }, ease: { v: 2 } } }),
		).toBe(2);

		const lookupPolicy = compileWorkItemRankPolicy({
			id: "partial-lookup",
			version: 1,
			requiredAxes: ["goal"],
			expr: {
				kind: "lookup",
				input: { kind: "axis", name: "goal" },
				table: { "1": 10, "5": 50 },
			},
		});
		expect(lookupPolicy.evaluate({ scores: { goal: { v: 1 } } })).toBe(10);
		expect(
			lookupPolicy.evaluate({ scores: { goal: { v: 3 } } }),
		).toBeUndefined();

		const minmaxPolicy = compileWorkItemRankPolicy({
			id: "null-minmax",
			version: 1,
			requiredAxes: ["goal"],
			expr: {
				kind: "minmax",
				fn: "min",
				left: { kind: "axis", name: "goal" },
				right: { kind: "axis", name: "time" },
			},
		});
		expect(
			minmaxPolicy.evaluate({ scores: { goal: { v: 4 } } }),
		).toBeUndefined();
		expect(
			minmaxPolicy.evaluate({ scores: { goal: { v: 4 }, time: { v: 2 } } }),
		).toBe(2);
		expect(minmaxPolicy.toSql()).not.toMatch(/\bLEAST\b|\bGREATEST\b/);

		const negZero = compileWorkItemRankPolicy({
			id: "neg-zero",
			version: 1,
			requiredAxes: ["goal"],
			expr: { kind: "const", value: -0 },
		});
		expect(Object.is(negZero.evaluate({ scores: { goal: { v: 1 } } }), 0)).toBe(
			true,
		);

		// 1e9 / 1e-300 = 1e309 overflows float8 (>1.8e308) -> undefined in TS (only 3 nodes).
		const overflowPolicy = compileWorkItemRankPolicy({
			id: "overflow-test",
			version: 1,
			requiredAxes: ["goal"],
			expr: {
				kind: "op",
				op: "/",
				left: { kind: "const", value: 1e9 },
				right: { kind: "const", value: 1e-300 },
			},
		});
		expect(
			overflowPolicy.evaluate({ scores: { goal: { v: 1 } } }),
		).toBeUndefined();
		expect(overflowPolicy.toSql()).toContain("1e+308");

		// Chained multiplication overflow after division by tiny positive constant.
		const mulOverflowPolicy = compileWorkItemRankPolicy({
			id: "mul-overflow-test",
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
		expect(
			mulOverflowPolicy.evaluate({ scores: { goal: { v: 1 } } }),
		).toBeUndefined();
		expect(mulOverflowPolicy.toSql()).toContain("1e+308");

		// Nested CASE WHEN eager-evaluation edge cases (+, -, *, /).
		const pos1e308: WorkItemRankPolicy["expr"] = {
			kind: "op",
			op: "/",
			left: { kind: "const", value: 1e8 },
			right: { kind: "const", value: 1e-300 },
		};
		const neg1e308: WorkItemRankPolicy["expr"] = {
			kind: "op",
			op: "/",
			left: { kind: "const", value: -1e8 },
			right: { kind: "const", value: 1e-300 },
		};
		const branchCond = { kind: "priorityLte" as const, value: 1 };
		const checkExpr = (
			id: string,
			expr: WorkItemRankPolicy["expr"],
			expected: number | undefined,
			expectedSqlMarkers: readonly string[],
			priority1?: { readonly expected: number | undefined },
		) => {
			const c = compileWorkItemRankPolicy({
				id,
				version: 1,
				requiredAxes: ["goal"],
				expr,
			});
			expect(c.evaluate({ scores: { goal: { v: 1 } }, priority: 3 })).toBe(
				expected,
			);
			if (priority1) {
				expect(c.evaluate({ scores: { goal: { v: 1 } }, priority: 1 })).toBe(
					priority1.expected,
				);
			}
			const sql = c.toSql();
			for (const marker of expectedSqlMarkers) {
				expect(sql).toContain(marker);
			}
			// Guarded op SQL must use nested CASE, never AND/OR short-circuiting.
			expect(sql).not.toMatch(/ABS\([^)]+\)\s*>\s*1\s+AND/);
			expect(sql).not.toMatch(/>\s*0\s+AND\s+\(/);
			expect(sql).not.toMatch(/<\s*0\s+AND\s+\(/);
		};
		checkExpr(
			"add-overflow",
			{ kind: "op", op: "+", left: pos1e308, right: pos1e308 },
			undefined,
			[
				"CAST('1e+308' AS DOUBLE PRECISION) - (",
				"CAST('-1e+308' AS DOUBLE PRECISION) - (",
			],
		);
		checkExpr(
			"add-cancel",
			{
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
			0,
			[
				"CAST('1e+308' AS DOUBLE PRECISION) - (",
				"CAST('-1e+308' AS DOUBLE PRECISION) - (",
			],
			{ expected: undefined },
		);
		checkExpr(
			"sub-overflow-pos",
			{ kind: "op", op: "-", left: pos1e308, right: neg1e308 },
			undefined,
			[
				"- CAST('1e+308' AS DOUBLE PRECISION)",
				"- CAST('-1e+308' AS DOUBLE PRECISION)",
			],
		);
		checkExpr(
			"sub-overflow-neg",
			{ kind: "op", op: "-", left: neg1e308, right: pos1e308 },
			undefined,
			[
				"- CAST('1e+308' AS DOUBLE PRECISION)",
				"- CAST('-1e+308' AS DOUBLE PRECISION)",
			],
		);
		checkExpr(
			"mul-unbounded-zero",
			{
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
			0,
			["CAST('1e+308' AS DOUBLE PRECISION) / ABS("],
			{ expected: undefined },
		);
		checkExpr(
			"div-neg-max",
			{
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
			undefined,
			["CAST('1e+308' AS DOUBLE PRECISION) * ("],
			{ expected: 1 },
		);

		// Prototype axis names must never resolve Object.prototype properties.
		const protoPolicy = compileWorkItemRankPolicy({
			id: "proto-axis",
			version: 1,
			requiredAxes: ["goal"],
			expr: { kind: "axis", name: "constructor" },
		});
		expect(
			protoPolicy.evaluate({ scores: { goal: { v: 4 } } }),
		).toBeUndefined();

		// Spoofed duck-typed compiled policy must fail closed (WeakSet brand check).
		expect(() =>
			toWorkItemDto(makeItem(), {
				policy: DEFAULT_WORK_ITEM_RANK_POLICY,
				hash: "0".repeat(64),
				requiredAxes: ["goal"],
				evaluate: () => 99,
				toSql: () => "SELECT 1",
			} as unknown as typeof DEFAULT_COMPILED_RANK_POLICY),
		).toThrow(WorkItemRankPolicyError);
	});

	it("evaluates all 9 predicates including not(priorityLte) on undefined priority and invalid moves", () => {
		const policy = createWeightedRankPolicy({
			id: "weighted-predicates",
			version: 2,
			description: "Weighted policy with multipliers",
			numeratorWeights: { goal: 2, time: 1, unblocks: 1 },
			multipliers: [
				{
					when: {
						kind: "and",
						predicates: [
							{ kind: "hasLabel", label: "p0_hot" },
							{ kind: "statusIn", statuses: ["needs_implement"] },
							{ kind: "typeIn", types: ["bug", "task"] },
							{ kind: "hasMoves" },
							{ kind: "movesMetric", metricId: "fleet-train-lag" },
						],
					},
					factor: 2,
				},
				{
					when: {
						kind: "or",
						predicates: [
							{ kind: "priorityLte", value: 1 },
							{ kind: "not", predicate: { kind: "priorityLte", value: 5 } },
						],
					},
					factor: 1.5,
				},
			],
		});
		const compiled = compileWorkItemRankPolicy(policy);
		const base = compiled.evaluate(
			makeItem({
				labels: [],
				priority: 3,
				moves: [],
			}),
		);
		expect(base).toBeDefined();
		const boosted = compiled.evaluate(
			makeItem({
				labels: ["p0_hot"],
				priority: undefined,
				moves: [
					{
						metricId: "fleet-train-lag",
						direction: "down",
						baselineObservationId: null,
					},
				],
			}),
		);
		expect(boosted).toBeDefined();
		expect(boosted as number).toBeCloseTo((base as number) * 2 * 1.5, 10);

		// Invalid move shape is ignored for both hasMoves and movesMetric.
		const invalidMove = compiled.evaluate(
			makeItem({
				labels: ["p0_hot"],
				priority: 3,
				moves: [{ metricId: "fleet-train-lag", direction: "sideways" }],
			}),
		);
		expect(invalidMove).toBeDefined();
		expect(invalidMove as number).toBeCloseTo(base as number, 10);
	});
});

describe("Package integration: DTO, order, gates, merge-readiness, adapters, inspection", () => {
	const customPolicy = compileWorkItemRankPolicy({
		id: "goal-only",
		version: 1,
		description: "Rank by goal only",
		requiredAxes: ["goal"],
		expr: { kind: "axis", name: "goal" },
	});

	it("emits explicit null for server-evaluated unscored items in toWorkItemDto", () => {
		const scored = toWorkItemDto(
			makeItem({ scores: { goal: { v: 5 } } }),
			customPolicy,
		);
		expect(scored.rankScore).toBe(5);
		const unscored = toWorkItemDto(makeItem({ scores: {} }), customPolicy);
		expect(unscored.rankScore).toBeNull();
	});

	it("orders items using the active policy", () => {
		const a = makeItem({
			id: toWorkItemId("task.0001"),
			scores: { goal: { v: 5 } },
		});
		const b = makeItem({
			id: toWorkItemId("task.0002"),
			scores: { goal: { v: 2 } },
		});
		const order = {
			sortBy: "rankScore" as const,
			sortDirection: "desc" as const,
		};
		expect(workItemOrderKey(a, order, customPolicy).value).toBe(5);
		expect(compareWorkItems(a, b, order, customPolicy)).toBeLessThan(0);
	});

	it("uses policy requiredAxes in gates.ts triage check", () => {
		const triage = {
			id: "wia-1",
			itemId: "task.0001",
			kind: "triage" as const,
			subject: "work:task.0001",
			verdict: "design" as const,
			rows: undefined,
			note: "gap",
			itemRevision: 1,
			seq: 1,
			author: "agent",
		};
		const item = {
			id: "task.0001",
			type: "task" as const,
			labels: ["goal:g1"],
			scores: { goal: { v: 4 } },
			statusRevision: 0,
		};
		expect(
			evaluateMove(item, "needs_triage", "needs_design", [triage], {}),
		).toMatchObject({
			ok: false,
			missing: "scores",
		});
		expect(
			evaluateMove(item, "needs_triage", "needs_design", [triage], {
				rankPolicy: customPolicy,
			}),
		).toEqual({ ok: true });
	});

	it("preserves explicit rankScore: null in merge-readiness without falling back", () => {
		const receipt = evaluateMergeReadiness({
			item: {
				id: "task.0001",
				status: "needs_merge",
				revision: 1,
				scores: fullScores(),
				rankScore: null,
				labels: ["goal:g1"],
			},
			artifacts: [],
			facts: {
				nodeId: "n1",
				prUrl: "https://github.com/cogni-dao/node-template/pull/1",
				headSha: "a".repeat(40),
				rankPolicy: customPolicy,
			},
		});
		expect(receipt.evaluation.rankScore).toBeNull();
	});

	it("binds Doltgres v3 cursor policyHash unconditionally and emits policy SQL", async () => {
		const queries: string[] = [];
		const reader: Sql = makeFakeDoltgresSql(() => [], queries);
		const adapter = new DoltgresWorkItemAdapter(independentReadPool(reader), {
			readClient: reader,
			rankPolicy: customPolicy,
		});
		await adapter.list({ sortBy: "createdAt", limit: 5 });
		await adapter.list({ sortBy: "rankScore", limit: 5 });
		expect(queries.some((q) => q.includes(customPolicy.toSql()))).toBe(true);
		const rawDefault = encodeCursor({
			v: 3,
			policyHash: DEFAULT_COMPILED_RANK_POLICY.hash,
			filter: queryIdentity({}),
			sortBy: "createdAt",
			sortDirection: "desc",
			key: null,
			id: "task.0001",
		});
		await expect(
			adapter.list({ sortBy: "createdAt", cursor: rawDefault }),
		).rejects.toThrow(InvalidCursorError);

		const legacyV2 = Buffer.from(
			JSON.stringify({
				v: 2,
				filter: queryIdentity({}),
				sortBy: "rankScore",
				sortDirection: "desc",
				key: null,
				id: "task.0001",
			}),
		).toString("base64url");
		expect(() => decodeCursor(legacyV2, undefined, queryIdentity({}))).toThrow(
			InvalidCursorError,
		);

		const summaryReader: Sql = makeFakeDoltgresSql(
			(sql) =>
				sql.includes("AS ordered")
					? [
							{
								id: "task.0001",
								type: "task",
								status: "needs_implement",
								title: "Scored",
								scores: { goal: { v: 4 } },
								labels: [],
								created_at: "2026-12-01T00:00:00Z",
								updated_at: "2026-12-01T00:00:00Z",
								__sort_key: "4",
							},
							{
								id: "task.0002",
								type: "task",
								status: "needs_implement",
								title: "Unscored",
								scores: {},
								labels: [],
								created_at: "2026-12-01T00:00:00Z",
								updated_at: "2026-12-01T00:00:00Z",
								__sort_key: null,
							},
						]
					: [],
			[],
		);
		const summaryAdapter = new DoltgresWorkItemAdapter(
			independentReadPool(summaryReader),
			{ readClient: summaryReader, rankPolicy: customPolicy },
		);
		const page = await summaryAdapter.listSummaries({ limit: 10 });
		expect(page.items[0]?.rankScore).toBe(4);
		expect(page.items[1]?.rankScore).toBeNull();
		expect(rankScoreSql(customPolicy)).toBe(customPolicy.toSql());

		// Slot-shift parity: rowToSummary must inspect raw JSONB slots 0..MOVES_MAX-1,
		// not compacted parseStoredMoves() output.
		const movesPolicy = compileWorkItemRankPolicy({
			id: "moves-slot-shift",
			version: 1,
			requiredAxes: ["goal"],
			expr: {
				kind: "when",
				condition: { kind: "movesMetric", metricId: "m-slot3" },
				then: { kind: "const", value: 100 },
				else: { kind: "const", value: 1 },
			},
		});
		const shiftReader: Sql = makeFakeDoltgresSql(
			(sql) =>
				sql.includes("AS ordered")
					? [
							{
								id: "task.0003",
								type: "task",
								status: "needs_implement",
								title: "Shifted",
								scores: { goal: { v: 4 } },
								labels: [],
								moves: [
									null,
									null,
									null,
									{
										metricId: "m-slot3",
										direction: "down",
										baselineObservationId: null,
									},
								],
								created_at: "2026-12-01T00:00:00Z",
								updated_at: "2026-12-01T00:00:00Z",
								__sort_key: "1",
							},
						]
					: [],
			[],
		);
		const shiftAdapter = new DoltgresWorkItemAdapter(
			independentReadPool(shiftReader),
			{ readClient: shiftReader, rankPolicy: movesPolicy },
		);
		const shiftPage = await shiftAdapter.listSummaries({ limit: 10 });
		expect(shiftPage.items[0]?.rankScore).toBe(1);
	});

	it("binds Markdown md4 cursor policyHash unconditionally", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "work-md4-"));
		try {
			const itemsDir = path.join(dir, "work", "items");
			await mkdir(itemsDir, { recursive: true });
			await mkdir(path.join(dir, "work", "projects"), { recursive: true });
			await writeFile(
				path.join(itemsDir, "task.0001.md"),
				"---\nid: task.0001\ntype: task\ntitle: One\nstatus: needs_design\n---\n",
			);
			await writeFile(
				path.join(itemsDir, "task.0002.md"),
				"---\nid: task.0002\ntype: task\ntitle: Two\nstatus: needs_design\n---\n",
			);
			const a = new MarkdownWorkItemAdapter(dir);
			const b = new MarkdownWorkItemAdapter(dir, { rankPolicy: customPolicy });
			const page = await a.list({ limit: 1, sortBy: "status" });
			expect(page.nextCursor?.startsWith("md4:")).toBe(true);
			await expect(
				b.list({ limit: 1, sortBy: "status", cursor: page.nextCursor }),
			).rejects.toThrow(InvalidCursorError);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("returns framework-free metadata and event from handleWorkRankPolicyRequest", () => {
		const result = handleWorkRankPolicyRequest(customPolicy);
		expect(result.status).toBe(200);
		expect(result.body).toEqual(describeWorkItemRankPolicy(customPolicy));
		expect(result.body.hash).toBe(customPolicy.hash);
		expect(result.event).toEqual({
			event: WORK_RANK_POLICY_EVENTS.getSuccess,
			routeId: "work.rank_policy.get",
			outcome: "success",
			status: 200,
			policyId: "goal-only",
			policyVersion: 1,
			policyHash: customPolicy.hash,
		});
	});

	it("accepts root-compiled policies across separate built dist/ adapter entrypoints", async () => {
		const rootDist = (await import(
			/* @vite-ignore */ "../dist/index.js"
		)) as typeof import("../src/index.js");
		const doltDist = (await import(
			/* @vite-ignore */ "../dist/adapters/doltgres/index.js"
		)) as typeof import("../src/adapters/doltgres/index.js");
		const mdDist = (await import(
			/* @vite-ignore */ "../dist/adapters/markdown/index.js"
		)) as typeof import("../src/adapters/markdown/index.js");

		const customCompiled = rootDist.compileWorkItemRankPolicy({
			id: "cross-dist",
			version: 1,
			requiredAxes: ["goal"],
			expr: { kind: "axis", name: "goal" },
		});
		const reader: Sql = makeFakeDoltgresSql(() => [], []);
		for (const policy of [
			rootDist.DEFAULT_COMPILED_RANK_POLICY,
			customCompiled,
		]) {
			const doltAdapter = new doltDist.DoltgresWorkItemAdapter(
				independentReadPool(reader),
				{ readClient: reader, rankPolicy: policy },
			);
			await expect(doltAdapter.list({ limit: 1 })).resolves.toMatchObject({
				items: [],
			});
			const mdDir = await mkdtemp(path.join(os.tmpdir(), "work-cross-dist-"));
			try {
				const mdAdapter = new mdDist.MarkdownWorkItemAdapter(mdDir, {
					rankPolicy: policy,
				});
				await expect(mdAdapter.list({ limit: 1 })).resolves.toMatchObject({
					items: [],
				});
			} finally {
				await rm(mdDir, { recursive: true, force: true });
			}
		}

		const spoof = {
			policy: rootDist.DEFAULT_WORK_ITEM_RANK_POLICY,
			hash: "0".repeat(64),
			requiredAxes: ["goal"],
			evaluate: () => 99,
			toSql: () => "SELECT 1",
		} as unknown as typeof rootDist.DEFAULT_COMPILED_RANK_POLICY;
		const expectRankPolicyError = (fn: () => unknown) => {
			try {
				fn();
			} catch (err) {
				expect(err).toBeInstanceOf(Error);
				expect((err as Error).name).toBe("WorkItemRankPolicyError");
				return;
			}
			expect.unreachable("expected WorkItemRankPolicyError");
		};
		expectRankPolicyError(
			() =>
				new doltDist.DoltgresWorkItemAdapter(independentReadPool(reader), {
					readClient: reader,
					rankPolicy: spoof,
				}),
		);
		const spoofMdDir = await mkdtemp(
			path.join(os.tmpdir(), "work-cross-dist-spoof-"),
		);
		try {
			expectRankPolicyError(
				() =>
					new mdDist.MarkdownWorkItemAdapter(spoofMdDir, {
						rankPolicy: spoof,
					}),
			);
		} finally {
			await rm(spoofMdDir, { recursive: true, force: true });
		}
	});
});
