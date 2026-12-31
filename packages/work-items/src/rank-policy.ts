// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// biome-ignore-all lint/suspicious/noThenProperty: declarative AST branch key matching JSON spec (never a Promise/thenable)

/**
 * Module: `@cogni/work-items/rank-policy`
 * Purpose: Single declarative `WorkItemRankPolicy` IR with exact TypeScript and Doltgres 0.57.3 SQL parity (`ONE_RANK_POLICY_IR`).
 * Scope: Pure, browser-safe compiler, evaluator, builder, defaults, and framework-free inspection handler.
 *   Zero `node:*` imports. Raw SQL emitters stay off the root package barrel.
 * Invariants:
 *   - ONE_RANK_POLICY_IR: `evaluate()` and `toSql()` compile from the exact same validated, frozen AST.
 *   - FAIL_CLOSED_COMPILE: unknown keys, prototypes, non-finite/out-of-range numbers, invalid ids, empty combinators,
 *     and depth/node/SQL bounds throw `WorkItemRankPolicyError`.
 *   - TWO_VALUED_PREDICATES: every SQL predicate yields TRUE or FALSE (never NULL) so `not` preserves TS/SQL parity.
 *   - SAFE_MATH_PARITY: `/` requires divisor > 0, `minmax` uses NULL-propagating SQL CASE (never LEAST/GREATEST),
 *     `lookup` requires exact integer keys 1..5, `-0` normalizes to `0`, and non-finite results yield undefined/NULL.
 *   - DEFAULT_EXACT: `DEFAULT_WORK_ITEM_RANK_POLICY` matches the legacy 6-axis WSJF formula bit-for-bit.
 * Side-effects: none
 * Links: hub work-item-scores-design, node-plugin-architecture
 * @public
 */

import { z } from "zod";
import { canonicalJsonSha256 } from "./canonical-sha256.js";
import { MOVE_METRIC_ID_MAX, MOVES_MAX } from "./moves.js";
import {
	LEGACY_STATUSES,
	STATUS_ORDER,
	WORK_ITEM_TYPES,
} from "./transitions.js";
import type { WorkItemScores, WorkItemStatus, WorkItemType } from "./types.js";

/** Axis ids are config (hub `work-item-scores-design`), never a closed enum. */
export const WORK_ITEM_SCORE_AXIS_ID = /^[a-z][a-z0-9_]{0,31}$/;
export const WORK_ITEM_SCORES_MAX_AXES = 12;

/** Historical ease-to-cost-weight table (ease 5/4/3/2/1 -> 1/1.5/2.5/5/8). */
export const EASE_ITERATIONS: Readonly<Record<number, number>> = Object.freeze({
	5: 1,
	4: 1.5,
	3: 2.5,
	2: 5,
	1: 8,
});

/** Default required evaluation axes matching the six standard score axes. */
export const DEFAULT_REQUIRED_AXES = [
	"goal",
	"time",
	"unblocks",
	"ease",
	"confidence",
	"agent",
] as const;

/** Hard compiler bounds enforced by `compileWorkItemRankPolicy`. */
export const RANK_POLICY_LIMITS = Object.freeze({
	maxDepth: 16,
	maxNodes: 64,
	maxSqlChars: 16_384,
	maxRequiredAxes: WORK_ITEM_SCORES_MAX_AXES,
	maxMagnitude: 1e9,
	maxLabelLength: 128,
	maxDescriptionLength: 500,
	maxCombinatorItems: 32,
	maxStatuses: 20,
	maxTypes: 10,
});

const POLICY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MOVE_METRIC_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/;
const LOOKUP_KEYS = ["1", "2", "3", "4", "5"] as const;
const OPS = ["+", "-", "*", "/"] as const;
const MINMAX_FNS = ["min", "max"] as const;

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export type RankPolicyLookupKey = (typeof LOOKUP_KEYS)[number];
export type RankPolicyLookupTable = Readonly<
	Partial<Record<RankPolicyLookupKey, number>>
>;
export type RankPolicyOperator = (typeof OPS)[number];
export type RankPolicyMinMaxFn = (typeof MINMAX_FNS)[number];

/** Two-valued predicates over existing `work_items` columns. */
export type RankPolicyPredicate =
	| { readonly kind: "hasLabel"; readonly label: string }
	| { readonly kind: "statusIn"; readonly statuses: readonly WorkItemStatus[] }
	| { readonly kind: "typeIn"; readonly types: readonly WorkItemType[] }
	| { readonly kind: "movesMetric"; readonly metricId: string }
	| { readonly kind: "hasMoves" }
	| { readonly kind: "priorityLte"; readonly value: number }
	| {
			readonly kind: "and";
			readonly predicates: readonly RankPolicyPredicate[];
	  }
	| { readonly kind: "or"; readonly predicates: readonly RankPolicyPredicate[] }
	| { readonly kind: "not"; readonly predicate: RankPolicyPredicate };

/** Closed declarative expression AST compiled to both TS and Doltgres 0.57.3 SQL. */
export type RankPolicyExpr =
	| { readonly kind: "axis"; readonly name: string; readonly fallback?: number }
	| { readonly kind: "const"; readonly value: number }
	| {
			readonly kind: "lookup";
			readonly input: RankPolicyExpr;
			readonly table: RankPolicyLookupTable;
	  }
	| {
			readonly kind: "op";
			readonly op: RankPolicyOperator;
			readonly left: RankPolicyExpr;
			readonly right: RankPolicyExpr;
	  }
	| {
			readonly kind: "minmax";
			readonly fn: RankPolicyMinMaxFn;
			readonly left: RankPolicyExpr;
			readonly right: RankPolicyExpr;
	  }
	| {
			readonly kind: "when";
			readonly condition: RankPolicyPredicate;
			readonly then: RankPolicyExpr;
			readonly else: RankPolicyExpr;
	  };

/** Declarative, JSON-serializable ranking policy definition. */
export interface WorkItemRankPolicy {
	readonly id: string;
	readonly version: number;
	readonly description?: string;
	readonly requiredAxes?: readonly string[];
	readonly expr: RankPolicyExpr;
}

/** Structural input accepted by `CompiledWorkItemRankPolicy.evaluate`. */
export interface RankPolicyEvaluationInput {
	readonly scores?:
		| WorkItemScores
		| Readonly<Record<string, { readonly v: number }>>
		| null
		| undefined;
	readonly labels?: readonly string[] | null | undefined;
	readonly status?: WorkItemStatus | string | undefined;
	readonly type?: WorkItemType | string | undefined;
	readonly moves?: readonly unknown[] | null | undefined;
	readonly priority?: number | null | undefined;
}

/** Validated, frozen, compiled policy with canonical SHA-256 hash and TS/SQL compilers. */
export interface CompiledWorkItemRankPolicy {
	readonly policy: WorkItemRankPolicy;
	readonly hash: string;
	readonly requiredAxes: readonly string[];
	evaluate(
		input: RankPolicyEvaluationInput | null | undefined,
	): number | undefined;
	/** Render the Doltgres 0.57.3 SQL expression for this policy. Kept off the root barrel API surface. */
	toSql(): string;
}

export type WorkItemRankPolicyInput =
	| WorkItemRankPolicy
	| CompiledWorkItemRankPolicy;

/** Thrown when a rank policy fails declarative validation or compiler bounds. */
export class WorkItemRankPolicyError extends Error {
	readonly issues: readonly string[];

	constructor(issues: readonly string[]) {
		super(
			issues.length > 0
				? `Invalid work-item rank policy: ${issues.join("; ")}`
				: "Invalid work-item rank policy",
		);
		this.name = "WorkItemRankPolicyError";
		this.issues = Object.freeze([...issues]);
	}
}

/** Default ranking policy matching the historical 6-axis WSJF formula bit-for-bit. */
export const DEFAULT_WORK_ITEM_RANK_POLICY: WorkItemRankPolicy = Object.freeze({
	id: "default-wsjf-v1",
	version: 1,
	description:
		"Default 6-axis WSJF rank policy: (goal + time + unblocks) / easeCost(ease) * confidence / 5",
	requiredAxes: Object.freeze([...DEFAULT_REQUIRED_AXES]),
	expr: Object.freeze({
		kind: "op" as const,
		op: "/" as const,
		left: Object.freeze({
			kind: "op" as const,
			op: "*" as const,
			left: Object.freeze({
				kind: "op" as const,
				op: "/" as const,
				left: Object.freeze({
					kind: "op" as const,
					op: "+" as const,
					left: Object.freeze({
						kind: "op" as const,
						op: "+" as const,
						left: Object.freeze({ kind: "axis" as const, name: "goal" }),
						right: Object.freeze({ kind: "axis" as const, name: "time" }),
					}),
					right: Object.freeze({ kind: "axis" as const, name: "unblocks" }),
				}),
				right: Object.freeze({
					kind: "lookup" as const,
					input: Object.freeze({ kind: "axis" as const, name: "ease" }),
					table: Object.freeze({
						"5": 1,
						"4": 1.5,
						"3": 2.5,
						"2": 5,
						"1": 8,
					}),
				}),
			}),
			right: Object.freeze({ kind: "axis" as const, name: "confidence" }),
		}),
		right: Object.freeze({ kind: "const" as const, value: 5 }),
	}),
});

// ── Validation & normalization helpers ────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function normalizeNumber(value: number): number {
	return Object.is(value, -0) ? 0 : value;
}

function assertAllowedKeys(
	obj: Record<string, unknown>,
	allowed: readonly string[],
	at: string,
	issues: string[],
): void {
	const allowedSet = new Set(allowed);
	for (const key of Object.keys(obj)) {
		if (!allowedSet.has(key)) {
			issues.push(`${at}: unknown property '${key}'`);
		}
	}
}

function checkBoundedNumber(
	value: unknown,
	at: string,
	issues: string[],
): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		issues.push(`${at}: must be a finite number`);
		return undefined;
	}
	const normalized = normalizeNumber(value);
	if (Math.abs(normalized) > RANK_POLICY_LIMITS.maxMagnitude) {
		issues.push(
			`${at}: magnitude ${normalized} exceeds limit ${RANK_POLICY_LIMITS.maxMagnitude}`,
		);
		return undefined;
	}
	return normalized;
}

function deepFreeze<T>(value: T): T {
	if (!value || typeof value !== "object") return value;
	if (Object.isFrozen(value)) return value;
	Object.freeze(value);
	if (Array.isArray(value)) {
		for (const item of value) deepFreeze(item);
	} else {
		for (const key of Object.keys(value as Record<string, unknown>)) {
			deepFreeze((value as Record<string, unknown>)[key]);
		}
	}
	return value;
}

function validStatusSet(): Set<string> {
	return new Set<string>([...STATUS_ORDER, ...LEGACY_STATUSES, "cancelled"]);
}

function validTypeSet(): Set<string> {
	return new Set<string>(WORK_ITEM_TYPES);
}

interface CompileBudget {
	nodes: number;
}

function validatePredicate(
	raw: unknown,
	at: string,
	depth: number,
	budget: CompileBudget,
	issues: string[],
): RankPolicyPredicate | undefined {
	budget.nodes += 1;
	if (budget.nodes > RANK_POLICY_LIMITS.maxNodes) {
		issues.push(
			`${at}: exceeds max node count (${RANK_POLICY_LIMITS.maxNodes})`,
		);
		return undefined;
	}
	if (depth > RANK_POLICY_LIMITS.maxDepth) {
		issues.push(`${at}: exceeds max depth (${RANK_POLICY_LIMITS.maxDepth})`);
		return undefined;
	}
	if (!isPlainObject(raw)) {
		issues.push(`${at}: predicate must be a plain object`);
		return undefined;
	}
	const kind = raw.kind;
	switch (kind) {
		case "hasLabel": {
			assertAllowedKeys(raw, ["kind", "label"], at, issues);
			if (typeof raw.label !== "string" || raw.label.length === 0) {
				issues.push(`${at}.label: must be a non-empty string`);
				return undefined;
			}
			if (raw.label.length > RANK_POLICY_LIMITS.maxLabelLength) {
				issues.push(
					`${at}.label: exceeds max length (${RANK_POLICY_LIMITS.maxLabelLength})`,
				);
				return undefined;
			}
			if (
				raw.label.includes('"') ||
				raw.label.includes("\\") ||
				hasControlChar(raw.label)
			) {
				issues.push(
					`${at}.label: must not contain quotes, backslashes, or control characters`,
				);
				return undefined;
			}
			return { kind: "hasLabel", label: raw.label };
		}
		case "statusIn": {
			assertAllowedKeys(raw, ["kind", "statuses"], at, issues);
			if (!Array.isArray(raw.statuses) || raw.statuses.length === 0) {
				issues.push(`${at}.statuses: must be a non-empty array`);
				return undefined;
			}
			if (raw.statuses.length > RANK_POLICY_LIMITS.maxStatuses) {
				issues.push(
					`${at}.statuses: exceeds max length (${RANK_POLICY_LIMITS.maxStatuses})`,
				);
				return undefined;
			}
			const allowed = validStatusSet();
			const normalized: WorkItemStatus[] = [];
			const seen = new Set<string>();
			for (let i = 0; i < raw.statuses.length; i += 1) {
				const entry = raw.statuses[i];
				if (typeof entry !== "string" || !allowed.has(entry)) {
					issues.push(
						`${at}.statuses[${i}]: invalid status '${String(entry)}'`,
					);
					continue;
				}
				if (!seen.has(entry)) {
					seen.add(entry);
					normalized.push(entry as WorkItemStatus);
				}
			}
			return { kind: "statusIn", statuses: normalized };
		}
		case "typeIn": {
			assertAllowedKeys(raw, ["kind", "types"], at, issues);
			if (!Array.isArray(raw.types) || raw.types.length === 0) {
				issues.push(`${at}.types: must be a non-empty array`);
				return undefined;
			}
			if (raw.types.length > RANK_POLICY_LIMITS.maxTypes) {
				issues.push(
					`${at}.types: exceeds max length (${RANK_POLICY_LIMITS.maxTypes})`,
				);
				return undefined;
			}
			const allowed = validTypeSet();
			const normalized: WorkItemType[] = [];
			const seen = new Set<string>();
			for (let i = 0; i < raw.types.length; i += 1) {
				const entry = raw.types[i];
				if (typeof entry !== "string" || !allowed.has(entry)) {
					issues.push(`${at}.types[${i}]: invalid type '${String(entry)}'`);
					continue;
				}
				if (!seen.has(entry)) {
					seen.add(entry);
					normalized.push(entry as WorkItemType);
				}
			}
			return { kind: "typeIn", types: normalized };
		}
		case "movesMetric": {
			assertAllowedKeys(raw, ["kind", "metricId"], at, issues);
			if (
				typeof raw.metricId !== "string" ||
				raw.metricId.length < 1 ||
				raw.metricId.length > MOVE_METRIC_ID_MAX ||
				!MOVE_METRIC_ID_PATTERN.test(raw.metricId)
			) {
				issues.push(
					`${at}.metricId: must be 1-${MOVE_METRIC_ID_MAX} characters matching ${MOVE_METRIC_ID_PATTERN.source}`,
				);
				return undefined;
			}
			return { kind: "movesMetric", metricId: raw.metricId };
		}
		case "hasMoves": {
			assertAllowedKeys(raw, ["kind"], at, issues);
			return { kind: "hasMoves" };
		}
		case "priorityLte": {
			assertAllowedKeys(raw, ["kind", "value"], at, issues);
			const value = checkBoundedNumber(raw.value, `${at}.value`, issues);
			if (value === undefined) return undefined;
			return { kind: "priorityLte", value };
		}
		case "and":
		case "or": {
			assertAllowedKeys(raw, ["kind", "predicates"], at, issues);
			if (!Array.isArray(raw.predicates) || raw.predicates.length === 0) {
				issues.push(`${at}.predicates: must be a non-empty array`);
				return undefined;
			}
			if (raw.predicates.length > RANK_POLICY_LIMITS.maxCombinatorItems) {
				issues.push(
					`${at}.predicates: exceeds max length (${RANK_POLICY_LIMITS.maxCombinatorItems})`,
				);
				return undefined;
			}
			const predicates: RankPolicyPredicate[] = [];
			for (let i = 0; i < raw.predicates.length; i += 1) {
				const compiled = validatePredicate(
					raw.predicates[i],
					`${at}.predicates[${i}]`,
					depth + 1,
					budget,
					issues,
				);
				if (compiled) predicates.push(compiled);
			}
			return { kind, predicates };
		}
		case "not": {
			assertAllowedKeys(raw, ["kind", "predicate"], at, issues);
			const predicate = validatePredicate(
				raw.predicate,
				`${at}.predicate`,
				depth + 1,
				budget,
				issues,
			);
			if (!predicate) return undefined;
			return { kind: "not", predicate };
		}
		default:
			issues.push(`${at}.kind: unknown predicate kind '${String(kind)}'`);
			return undefined;
	}
}

function validateExpr(
	raw: unknown,
	at: string,
	depth: number,
	budget: CompileBudget,
	issues: string[],
): RankPolicyExpr | undefined {
	budget.nodes += 1;
	if (budget.nodes > RANK_POLICY_LIMITS.maxNodes) {
		issues.push(
			`${at}: exceeds max node count (${RANK_POLICY_LIMITS.maxNodes})`,
		);
		return undefined;
	}
	if (depth > RANK_POLICY_LIMITS.maxDepth) {
		issues.push(`${at}: exceeds max depth (${RANK_POLICY_LIMITS.maxDepth})`);
		return undefined;
	}
	if (!isPlainObject(raw)) {
		issues.push(`${at}: expression must be a plain object`);
		return undefined;
	}
	const kind = raw.kind;
	switch (kind) {
		case "axis": {
			assertAllowedKeys(raw, ["kind", "name", "fallback"], at, issues);
			if (
				typeof raw.name !== "string" ||
				!WORK_ITEM_SCORE_AXIS_ID.test(raw.name)
			) {
				issues.push(`${at}.name: must match ${WORK_ITEM_SCORE_AXIS_ID.source}`);
				return undefined;
			}
			let fallback: number | undefined;
			if (raw.fallback !== undefined) {
				fallback = checkBoundedNumber(raw.fallback, `${at}.fallback`, issues);
			}
			return fallback !== undefined
				? { kind: "axis", name: raw.name, fallback }
				: { kind: "axis", name: raw.name };
		}
		case "const": {
			assertAllowedKeys(raw, ["kind", "value"], at, issues);
			const value = checkBoundedNumber(raw.value, `${at}.value`, issues);
			if (value === undefined) return undefined;
			return { kind: "const", value };
		}
		case "lookup": {
			assertAllowedKeys(raw, ["kind", "input", "table"], at, issues);
			const input = validateExpr(
				raw.input,
				`${at}.input`,
				depth + 1,
				budget,
				issues,
			);
			if (!isPlainObject(raw.table)) {
				issues.push(`${at}.table: must be a plain object with keys 1..5`);
				return undefined;
			}
			const keys = Object.keys(raw.table);
			if (keys.length === 0) {
				issues.push(`${at}.table: must define at least one entry in 1..5`);
				return undefined;
			}
			const lookupSet = new Set<string>(LOOKUP_KEYS);
			const table: Partial<Record<RankPolicyLookupKey, number>> = {};
			for (const key of keys) {
				if (!lookupSet.has(key)) {
					issues.push(
						`${at}.table.${key}: lookup keys must be strictly '1'..'5'`,
					);
					continue;
				}
				const entry = checkBoundedNumber(
					raw.table[key],
					`${at}.table.${key}`,
					issues,
				);
				if (entry !== undefined) table[key as RankPolicyLookupKey] = entry;
			}
			if (!input) return undefined;
			return { kind: "lookup", input, table };
		}
		case "op": {
			assertAllowedKeys(raw, ["kind", "op", "left", "right"], at, issues);
			if (
				typeof raw.op !== "string" ||
				!(OPS as readonly string[]).includes(raw.op)
			) {
				issues.push(`${at}.op: must be one of ${OPS.join(", ")}`);
			}
			const left = validateExpr(
				raw.left,
				`${at}.left`,
				depth + 1,
				budget,
				issues,
			);
			const right = validateExpr(
				raw.right,
				`${at}.right`,
				depth + 1,
				budget,
				issues,
			);
			if (
				!left ||
				!right ||
				typeof raw.op !== "string" ||
				!(OPS as readonly string[]).includes(raw.op)
			) {
				return undefined;
			}
			return { kind: "op", op: raw.op as RankPolicyOperator, left, right };
		}
		case "minmax": {
			assertAllowedKeys(raw, ["kind", "fn", "left", "right"], at, issues);
			if (
				typeof raw.fn !== "string" ||
				!(MINMAX_FNS as readonly string[]).includes(raw.fn)
			) {
				issues.push(`${at}.fn: must be 'min' or 'max'`);
			}
			const left = validateExpr(
				raw.left,
				`${at}.left`,
				depth + 1,
				budget,
				issues,
			);
			const right = validateExpr(
				raw.right,
				`${at}.right`,
				depth + 1,
				budget,
				issues,
			);
			if (
				!left ||
				!right ||
				typeof raw.fn !== "string" ||
				!(MINMAX_FNS as readonly string[]).includes(raw.fn)
			) {
				return undefined;
			}
			return { kind: "minmax", fn: raw.fn as RankPolicyMinMaxFn, left, right };
		}
		case "when": {
			assertAllowedKeys(raw, ["kind", "condition", "then", "else"], at, issues);
			const condition = validatePredicate(
				raw.condition,
				`${at}.condition`,
				depth + 1,
				budget,
				issues,
			);
			const thenExpr = validateExpr(
				raw.then,
				`${at}.then`,
				depth + 1,
				budget,
				issues,
			);
			const elseExpr = validateExpr(
				raw.else,
				`${at}.else`,
				depth + 1,
				budget,
				issues,
			);
			if (!condition || !thenExpr || !elseExpr) return undefined;
			return { kind: "when", condition, then: thenExpr, else: elseExpr };
		}
		default:
			issues.push(`${at}.kind: unknown expression kind '${String(kind)}'`);
			return undefined;
	}
}

// ── TS Evaluator ──────────────────────────────────────

const MAX_SAFE_RESULT_MAGNITUDE = 1e308;
const MAX_SAFE_SQL_DOUBLE = sqlDouble(MAX_SAFE_RESULT_MAGNITUDE);
const MIN_SAFE_SQL_DOUBLE = sqlDouble(-MAX_SAFE_RESULT_MAGNITUDE);
// Shared across separate tsup dist bundles (root, doltgres, markdown) and duplicate module copies.
const COMPILED_POLICIES_KEY = Symbol.for(
	"cogni.work-items.compiled-rank-policies.v1",
);
function getCompiledPoliciesRegistry(): WeakSet<CompiledWorkItemRankPolicy> {
	const host = globalThis as Record<PropertyKey, unknown>;
	const existing = host[COMPILED_POLICIES_KEY];
	if (existing instanceof WeakSet) {
		return existing as WeakSet<CompiledWorkItemRankPolicy>;
	}
	const created = new WeakSet<CompiledWorkItemRankPolicy>();
	host[COMPILED_POLICIES_KEY] = created;
	return created;
}
const COMPILED_POLICIES = getCompiledPoliciesRegistry();

function validAxisValue(
	scores: RankPolicyEvaluationInput["scores"],
	name: string,
): number | undefined {
	if (
		!scores ||
		typeof scores !== "object" ||
		// biome-ignore lint/suspicious/noPrototypeBuiltins: es2020 lib target has no Object.hasOwn
		!Object.prototype.hasOwnProperty.call(scores, name)
	) {
		return undefined;
	}
	const entry = scores[name];
	const v = entry?.v;
	return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5
		? v
		: undefined;
}

function isValidMoveEntry(
	entry: unknown,
): entry is { metricId: string; direction: "up" | "down" | null } {
	if (!entry || typeof entry !== "object") return false;
	const e = entry as { metricId?: unknown; direction?: unknown };
	if (typeof e.metricId !== "string" || e.metricId.length === 0) return false;
	return e.direction === "up" || e.direction === "down" || e.direction === null;
}

function evalPredicate(
	predicate: RankPolicyPredicate,
	input: RankPolicyEvaluationInput,
): boolean {
	switch (predicate.kind) {
		case "hasLabel":
			return (
				Array.isArray(input.labels) && input.labels.includes(predicate.label)
			);
		case "statusIn":
			return (
				typeof input.status === "string" &&
				(predicate.statuses as readonly string[]).includes(input.status)
			);
		case "typeIn":
			return (
				typeof input.type === "string" &&
				(predicate.types as readonly string[]).includes(input.type)
			);
		case "movesMetric": {
			if (!Array.isArray(input.moves)) return false;
			const limit = Math.min(input.moves.length, MOVES_MAX);
			for (let i = 0; i < limit; i += 1) {
				const entry = input.moves[i];
				if (isValidMoveEntry(entry) && entry.metricId === predicate.metricId) {
					return true;
				}
			}
			return false;
		}
		case "hasMoves": {
			if (!Array.isArray(input.moves)) return false;
			const limit = Math.min(input.moves.length, MOVES_MAX);
			for (let i = 0; i < limit; i += 1) {
				if (isValidMoveEntry(input.moves[i])) return true;
			}
			return false;
		}
		case "priorityLte":
			return (
				typeof input.priority === "number" &&
				Number.isFinite(input.priority) &&
				input.priority <= predicate.value
			);
		case "and":
			return predicate.predicates.every((child) => evalPredicate(child, input));
		case "or":
			return predicate.predicates.some((child) => evalPredicate(child, input));
		case "not":
			return !evalPredicate(predicate.predicate, input);
	}
}

function evalExpr(
	expr: RankPolicyExpr,
	input: RankPolicyEvaluationInput,
): number | undefined {
	switch (expr.kind) {
		case "axis": {
			const value = validAxisValue(input.scores, expr.name);
			if (value !== undefined) return value;
			return expr.fallback !== undefined
				? normalizeNumber(expr.fallback)
				: undefined;
		}
		case "const":
			return normalizeNumber(expr.value);
		case "lookup": {
			const keyNum = evalExpr(expr.input, input);
			if (
				keyNum === undefined ||
				!Number.isInteger(keyNum) ||
				keyNum < 1 ||
				keyNum > 5
			) {
				return undefined;
			}
			const mapped = expr.table[String(keyNum) as RankPolicyLookupKey];
			return mapped !== undefined ? normalizeNumber(mapped) : undefined;
		}
		case "op": {
			const left = evalExpr(expr.left, input);
			if (left === undefined) return undefined;
			const right = evalExpr(expr.right, input);
			if (right === undefined) return undefined;
			let result: number;
			if (expr.op === "+") result = left + right;
			else if (expr.op === "-") result = left - right;
			else if (expr.op === "*") result = left * right;
			else {
				if (right <= 0) return undefined;
				result = left / right;
			}
			if (
				!Number.isFinite(result) ||
				Math.abs(result) > MAX_SAFE_RESULT_MAGNITUDE
			) {
				return undefined;
			}
			return normalizeNumber(result);
		}
		case "minmax": {
			const left = evalExpr(expr.left, input);
			if (left === undefined) return undefined;
			const right = evalExpr(expr.right, input);
			if (right === undefined) return undefined;
			const result =
				expr.fn === "min"
					? left <= right
						? left
						: right
					: left >= right
						? left
						: right;
			return normalizeNumber(result);
		}
		case "when":
			return evalPredicate(expr.condition, input)
				? evalExpr(expr.then, input)
				: evalExpr(expr.else, input);
	}
}

// ── Doltgres 0.57.3 SQL Compiler ──────────────────────

function sqlString(value: string): string {
	return `'${value.replace(/\0/g, "").replace(/'/g, "''")}'`;
}

function sqlDouble(value: number): string {
	const normalized = normalizeNumber(value);
	const text = String(normalized);
	// Quote scientific notation so Doltgres parses float8 text instead of NUMERIC literal limits.
	return /[eE]/.test(text)
		? `CAST('${text}' AS DOUBLE PRECISION)`
		: `CAST(${text} AS DOUBLE PRECISION)`;
}

function assertSqlBudget(length: number): void {
	if (length > RANK_POLICY_LIMITS.maxSqlChars) {
		throw new WorkItemRankPolicyError([
			`compiled SQL exceeds max length (${RANK_POLICY_LIMITS.maxSqlChars} chars)`,
		]);
	}
}

interface SqlRenderResult {
	readonly sql: string;
	readonly lo: number;
	readonly hi: number;
}

const UNBOUNDED: { readonly lo: number; readonly hi: number } = {
	lo: Number.NEGATIVE_INFINITY,
	hi: Number.POSITIVE_INFINITY,
};

function isSafeRange(lo: number, hi: number): boolean {
	return (
		Number.isFinite(lo) &&
		Number.isFinite(hi) &&
		Math.abs(lo) <= MAX_SAFE_RESULT_MAGNITUDE &&
		Math.abs(hi) <= MAX_SAFE_RESULT_MAGNITUDE
	);
}

function sqlAxis(name: string): string {
	const value = `(scores -> '${name}' -> 'v')`;
	const cast = `CAST((scores -> '${name}' ->> 'v') AS DOUBLE PRECISION)`;
	// Nested CASE prevents casts of historical strings/objects/bools/null; numeric JSON integers 1..5 only.
	return `(CASE WHEN ${value} IN ('1'::JSONB,'2'::JSONB,'3'::JSONB,'4'::JSONB,'5'::JSONB) THEN ${cast} ELSE NULL END)`;
}

function validMoveSlotSql(slot: number): string {
	const metric = `(moves -> ${slot} -> 'metricId')`;
	const direction = `(moves -> ${slot} -> 'direction')`;
	return `COALESCE((${metric} IS NOT NULL AND CAST(${metric} AS TEXT) LIKE '"%"' AND ${metric} != '""'::JSONB AND ${direction} IN ('"up"'::JSONB,'"down"'::JSONB,'null'::JSONB)), FALSE)`;
}

function renderPredicateSql(
	predicate: RankPolicyPredicate,
	guard: (sql: string) => string,
): string {
	switch (predicate.kind) {
		case "hasLabel": {
			// Doltgres 0.57.3 lacks `like_escape` (CI-proven), so use literal STRPOS (no wildcard escaping needed).
			// Guard JSON array shape via serialized '[' prefix at index 1.
			return guard(
				`(labels IS NOT NULL AND STRPOS(CAST(labels AS TEXT), '[') = 1 AND STRPOS(CAST(labels AS TEXT), ${sqlString(`"${predicate.label}"`)}) > 0)`,
			);
		}
		case "statusIn":
			return guard(
				`(status IS NOT NULL AND status IN (${predicate.statuses.map(sqlString).join(", ")}))`,
			);
		case "typeIn":
			return guard(
				`(type IS NOT NULL AND type IN (${predicate.types.map(sqlString).join(", ")}))`,
			);
		case "movesMetric": {
			const metricLiteral = `${sqlString(JSON.stringify(predicate.metricId))}::JSONB`;
			const slots: string[] = [];
			for (let i = 0; i < MOVES_MAX; i += 1) {
				slots.push(
					`COALESCE(((moves -> ${i} -> 'metricId') = ${metricLiteral} AND (moves -> ${i} -> 'direction') IN ('"up"'::JSONB,'"down"'::JSONB,'null'::JSONB)), FALSE)`,
				);
			}
			return guard(
				`(moves IS NOT NULL AND CAST(moves AS TEXT) LIKE '[%' AND (${slots.join(" OR ")}))`,
			);
		}
		case "hasMoves": {
			const slots: string[] = [];
			for (let i = 0; i < MOVES_MAX; i += 1) {
				slots.push(validMoveSlotSql(i));
			}
			return guard(
				`(moves IS NOT NULL AND CAST(moves AS TEXT) LIKE '[%' AND (${slots.join(" OR ")}))`,
			);
		}
		case "priorityLte":
			return guard(
				`(priority IS NOT NULL AND priority <= ${sqlDouble(predicate.value)})`,
			);
		case "and":
			return guard(
				`(${predicate.predicates.map((child) => renderPredicateSql(child, guard)).join(" AND ")})`,
			);
		case "or":
			return guard(
				`(${predicate.predicates.map((child) => renderPredicateSql(child, guard)).join(" OR ")})`,
			);
		case "not":
			return guard(`(NOT (${renderPredicateSql(predicate.predicate, guard)}))`);
	}
}

function renderExprSql(expr: RankPolicyExpr): SqlRenderResult {
	switch (expr.kind) {
		case "axis": {
			const axis = sqlAxis(expr.name);
			if (expr.fallback === undefined) {
				assertSqlBudget(axis.length);
				return { sql: axis, lo: 1, hi: 5 };
			}
			const sql = `COALESCE(${axis}, ${sqlDouble(expr.fallback)})`;
			assertSqlBudget(sql.length);
			return {
				sql,
				lo: Math.min(1, expr.fallback),
				hi: Math.max(5, expr.fallback),
			};
		}
		case "const": {
			const value = normalizeNumber(expr.value);
			const sql = sqlDouble(value);
			assertSqlBudget(sql.length);
			return { sql, lo: value, hi: value };
		}
		case "lookup": {
			const input = renderExprSql(expr.input);
			const values: number[] = [];
			const branches = LOOKUP_KEYS.filter(
				(k) => expr.table[k] !== undefined,
			).map((k) => {
				const mapped = normalizeNumber(expr.table[k] as number);
				values.push(mapped);
				return `WHEN ${k} THEN ${sqlDouble(mapped)}`;
			});
			const branchSql = branches.join(" ");
			assertSqlBudget(input.sql.length + branchSql.length + 24);
			return {
				sql: `(CASE (${input.sql}) ${branchSql} ELSE NULL END)`,
				lo: Math.min(...values),
				hi: Math.max(...values),
			};
		}
		case "op": {
			const left = renderExprSql(expr.left);
			const right = renderExprSql(expr.right);
			if (expr.op === "/") {
				if (right.hi <= 0) {
					return { sql: "NULL", lo: 0, hi: 0 };
				}
				if (right.lo > 0) {
					const quotients = [
						left.lo / right.lo,
						left.lo / right.hi,
						left.hi / right.lo,
						left.hi / right.hi,
					];
					const lo = Math.min(...quotients);
					const hi = Math.max(...quotients);
					if (isSafeRange(lo, hi)) {
						assertSqlBudget(left.sql.length + right.sql.length * 2 + 48);
						return {
							sql: `(CASE WHEN (${right.sql}) > 0 THEN ((${left.sql}) / (${right.sql})) ELSE NULL END)`,
							lo,
							hi,
						};
					}
				}
				// Nested CASE WHEN guarantees evaluation order (Postgres/Doltgres do not guarantee AND/OR short-circuit).
				assertSqlBudget(left.sql.length * 3 + right.sql.length * 5 + 160);
				return {
					sql: `(CASE WHEN (${right.sql}) > 0 THEN (CASE WHEN (${right.sql}) >= 1 THEN ((${left.sql}) / (${right.sql})) WHEN ABS(${left.sql}) <= ${MAX_SAFE_SQL_DOUBLE} * (${right.sql}) THEN ((${left.sql}) / (${right.sql})) ELSE NULL END) ELSE NULL END)`,
					...UNBOUNDED,
				};
			}
			let lo: number;
			let hi: number;
			if (expr.op === "+") {
				lo = left.lo + right.lo;
				hi = left.hi + right.hi;
			} else if (expr.op === "-") {
				lo = left.lo - right.hi;
				hi = left.hi - right.lo;
			} else {
				const products = [
					left.lo * right.lo,
					left.lo * right.hi,
					left.hi * right.lo,
					left.hi * right.hi,
				];
				lo = Math.min(...products);
				hi = Math.max(...products);
			}
			if (isSafeRange(lo, hi)) {
				assertSqlBudget(left.sql.length + right.sql.length + 12);
				return { sql: `((${left.sql}) ${expr.op} (${right.sql}))`, lo, hi };
			}
			if (expr.op === "*") {
				assertSqlBudget(left.sql.length * 3 + right.sql.length * 5 + 180);
				return {
					sql: `(CASE WHEN (${left.sql}) IS NULL OR (${right.sql}) IS NULL THEN NULL WHEN ABS(${right.sql}) > 1 THEN (CASE WHEN ABS(${left.sql}) <= ${MAX_SAFE_SQL_DOUBLE} / ABS(${right.sql}) THEN ((${left.sql}) * (${right.sql})) ELSE NULL END) ELSE ((${left.sql}) * (${right.sql})) END)`,
					...UNBOUNDED,
				};
			}
			if (expr.op === "+") {
				assertSqlBudget(left.sql.length * 7 + right.sql.length * 6 + 240);
				return {
					sql: `(CASE WHEN (${left.sql}) IS NULL OR (${right.sql}) IS NULL THEN NULL WHEN (${left.sql}) > 0 THEN (CASE WHEN (${right.sql}) <= ${MAX_SAFE_SQL_DOUBLE} - (${left.sql}) THEN ((${left.sql}) + (${right.sql})) ELSE NULL END) WHEN (${left.sql}) < 0 THEN (CASE WHEN (${right.sql}) >= ${MIN_SAFE_SQL_DOUBLE} - (${left.sql}) THEN ((${left.sql}) + (${right.sql})) ELSE NULL END) ELSE (${right.sql}) END)`,
					...UNBOUNDED,
				};
			}
			assertSqlBudget(left.sql.length * 7 + right.sql.length * 6 + 240);
			return {
				sql: `(CASE WHEN (${left.sql}) IS NULL OR (${right.sql}) IS NULL THEN NULL WHEN (${left.sql}) > 0 THEN (CASE WHEN (${right.sql}) >= (${left.sql}) - ${MAX_SAFE_SQL_DOUBLE} THEN ((${left.sql}) - (${right.sql})) ELSE NULL END) WHEN (${left.sql}) < 0 THEN (CASE WHEN (${right.sql}) <= (${left.sql}) - ${MIN_SAFE_SQL_DOUBLE} THEN ((${left.sql}) - (${right.sql})) ELSE NULL END) ELSE (0 - (${right.sql})) END)`,
				...UNBOUNDED,
			};
		}
		case "minmax": {
			const left = renderExprSql(expr.left);
			const right = renderExprSql(expr.right);
			const cmp = expr.fn === "min" ? "<=" : ">=";
			// Check predicted output length BEFORE allocating to prevent exponential blowup without false positives.
			assertSqlBudget(left.sql.length * 3 + right.sql.length * 3 + 96);
			// Explicit NULL-propagating CASE; never LEAST/GREATEST (which ignore NULL in SQL).
			return {
				sql: `(CASE WHEN (${left.sql}) IS NULL OR (${right.sql}) IS NULL THEN NULL WHEN (${left.sql}) ${cmp} (${right.sql}) THEN (${left.sql}) ELSE (${right.sql}) END)`,
				lo: Math.min(left.lo, right.lo),
				hi: Math.max(left.hi, right.hi),
			};
		}
		case "when": {
			const condSql = renderPredicateSql(expr.condition, (sql) => {
				assertSqlBudget(sql.length);
				return sql;
			});
			const thenRes = renderExprSql(expr.then);
			const elseRes = renderExprSql(expr.else);
			assertSqlBudget(
				condSql.length + thenRes.sql.length + elseRes.sql.length + 32,
			);
			return {
				sql: `(CASE WHEN ${condSql} THEN ${thenRes.sql} ELSE ${elseRes.sql} END)`,
				lo: Math.min(thenRes.lo, elseRes.lo),
				hi: Math.max(thenRes.hi, elseRes.hi),
			};
		}
	}
}

function renderPolicySql(
	requiredAxes: readonly string[],
	expr: RankPolicyExpr,
): string {
	const requiredGuard = requiredAxes
		.map((axis) => `${sqlAxis(axis)} IS NOT NULL`)
		.join(" AND ");
	const body = renderExprSql(expr);
	assertSqlBudget(requiredGuard.length + body.sql.length + 32);
	const full = `(CASE WHEN ${requiredGuard} THEN ${body.sql} ELSE NULL END)`;
	assertSqlBudget(full.length);
	return full;
}

// ── Compiler & helpers ────────────────────────────────

function isCompiledPolicy(
	value: WorkItemRankPolicyInput,
): value is CompiledWorkItemRankPolicy {
	return (
		typeof value === "object" &&
		value !== null &&
		COMPILED_POLICIES.has(value as CompiledWorkItemRankPolicy)
	);
}

/** Validate and compile a declarative `WorkItemRankPolicy` into a frozen evaluator + SQL compiler. */
export function compileWorkItemRankPolicy(
	rawPolicy: WorkItemRankPolicy,
): CompiledWorkItemRankPolicy {
	const issues: string[] = [];
	if (!isPlainObject(rawPolicy)) {
		throw new WorkItemRankPolicyError(["policy must be a plain object"]);
	}
	assertAllowedKeys(
		rawPolicy,
		["id", "version", "description", "requiredAxes", "expr"],
		"policy",
		issues,
	);
	if (
		typeof rawPolicy.id !== "string" ||
		!POLICY_ID_PATTERN.test(rawPolicy.id)
	) {
		issues.push(`policy.id: must match ${POLICY_ID_PATTERN.source}`);
	}
	if (
		typeof rawPolicy.version !== "number" ||
		!Number.isSafeInteger(rawPolicy.version) ||
		rawPolicy.version < 1
	) {
		issues.push("policy.version: must be a positive safe integer");
	}
	let description: string | undefined;
	if (rawPolicy.description !== undefined) {
		if (typeof rawPolicy.description !== "string") {
			issues.push("policy.description: must be a string");
		} else if (
			rawPolicy.description.length > RANK_POLICY_LIMITS.maxDescriptionLength
		) {
			issues.push(
				`policy.description: exceeds max length (${RANK_POLICY_LIMITS.maxDescriptionLength})`,
			);
		} else {
			description = rawPolicy.description;
		}
	}

	let requiredAxes: string[] = [...DEFAULT_REQUIRED_AXES];
	if (rawPolicy.requiredAxes !== undefined) {
		if (
			!Array.isArray(rawPolicy.requiredAxes) ||
			rawPolicy.requiredAxes.length === 0
		) {
			issues.push("policy.requiredAxes: must be a non-empty array");
		} else if (
			rawPolicy.requiredAxes.length > RANK_POLICY_LIMITS.maxRequiredAxes
		) {
			issues.push(
				`policy.requiredAxes: exceeds max axes (${RANK_POLICY_LIMITS.maxRequiredAxes})`,
			);
		} else {
			requiredAxes = [];
			const seen = new Set<string>();
			for (let i = 0; i < rawPolicy.requiredAxes.length; i += 1) {
				const axis = rawPolicy.requiredAxes[i];
				if (typeof axis !== "string" || !WORK_ITEM_SCORE_AXIS_ID.test(axis)) {
					issues.push(
						`policy.requiredAxes[${i}]: must match ${WORK_ITEM_SCORE_AXIS_ID.source}`,
					);
					continue;
				}
				if (seen.has(axis)) {
					issues.push(`policy.requiredAxes[${i}]: duplicate axis '${axis}'`);
					continue;
				}
				seen.add(axis);
				requiredAxes.push(axis);
			}
		}
	}

	const budget: CompileBudget = { nodes: 0 };
	const expr = validateExpr(rawPolicy.expr, "policy.expr", 1, budget, issues);
	if (issues.length > 0 || !expr) {
		throw new WorkItemRankPolicyError(issues);
	}

	const normalizedPolicy: WorkItemRankPolicy = deepFreeze({
		id: rawPolicy.id,
		version: rawPolicy.version,
		...(description !== undefined ? { description } : {}),
		requiredAxes: [...requiredAxes],
		expr,
	});
	const sql = renderPolicySql(
		normalizedPolicy.requiredAxes as readonly string[],
		expr,
	);
	const hash = canonicalJsonSha256(normalizedPolicy);
	const frozenAxes = Object.freeze([
		...(normalizedPolicy.requiredAxes as readonly string[]),
	]);

	const compiled: CompiledWorkItemRankPolicy = Object.freeze({
		policy: normalizedPolicy,
		hash,
		requiredAxes: frozenAxes,
		evaluate(
			input: RankPolicyEvaluationInput | null | undefined,
		): number | undefined {
			if (!input || typeof input !== "object") return undefined;
			for (const axis of frozenAxes) {
				if (validAxisValue(input.scores, axis) === undefined) return undefined;
			}
			const value = evalExpr(expr, input);
			if (
				value === undefined ||
				!Number.isFinite(value) ||
				Math.abs(value) > MAX_SAFE_RESULT_MAGNITUDE
			) {
				return undefined;
			}
			return normalizeNumber(value);
		},
		toSql(): string {
			return sql;
		},
	});
	COMPILED_POLICIES.add(compiled);
	return compiled;
}

/** Precompiled default policy matching the historical 6-axis WSJF formula. */
export const DEFAULT_COMPILED_RANK_POLICY: CompiledWorkItemRankPolicy =
	compileWorkItemRankPolicy(DEFAULT_WORK_ITEM_RANK_POLICY);

/** Compile a policy if not already compiled; returns `DEFAULT_COMPILED_RANK_POLICY` when omitted. */
export function resolveWorkItemRankPolicy(
	policy?: WorkItemRankPolicyInput,
): CompiledWorkItemRankPolicy {
	if (policy === undefined) return DEFAULT_COMPILED_RANK_POLICY;
	if (isCompiledPolicy(policy)) return policy;
	return compileWorkItemRankPolicy(policy);
}

// ── Ergonomic weighted builder ────────────────────────

export interface WeightedRankPolicyMultiplier {
	readonly when: RankPolicyPredicate;
	readonly factor: number;
}

export interface WeightedRankPolicyInput {
	readonly id: string;
	readonly version: number;
	readonly description?: string;
	readonly requiredAxes?: readonly string[];
	readonly numeratorWeights: Readonly<Record<string, number>>;
	readonly numeratorFallbacks?: Readonly<Record<string, number>>;
	readonly easeAxis?: string;
	readonly easeCurve?: RankPolicyLookupTable;
	readonly easeFallback?: number;
	readonly confidenceScale?:
		| {
				readonly axis: string;
				readonly divisor?: number;
				readonly fallback?: number;
		  }
		| false;
	readonly multipliers?: readonly WeightedRankPolicyMultiplier[];
}

/** Build a declarative `WorkItemRankPolicy` from weighted numerator, ease curve, confidence scale, and multipliers. */
export function createWeightedRankPolicy(
	input: WeightedRankPolicyInput,
): WorkItemRankPolicy {
	const entries = Object.entries(input.numeratorWeights);
	if (entries.length === 0) {
		throw new WorkItemRankPolicyError([
			"numeratorWeights must define at least one axis",
		]);
	}

	let numerator: RankPolicyExpr | undefined;
	for (const [axis, weight] of entries) {
		const fallback = input.numeratorFallbacks?.[axis];
		const axisNode: RankPolicyExpr =
			fallback !== undefined
				? { kind: "axis", name: axis, fallback }
				: { kind: "axis", name: axis };
		const term: RankPolicyExpr =
			weight === 1
				? axisNode
				: {
						kind: "op",
						op: "*",
						left: axisNode,
						right: { kind: "const", value: weight },
					};
		numerator = numerator
			? { kind: "op", op: "+", left: numerator, right: term }
			: term;
	}

	let expr = numerator as RankPolicyExpr;

	const easeCurve = input.easeCurve ?? {
		"5": 1,
		"4": 1.5,
		"3": 2.5,
		"2": 5,
		"1": 8,
	};
	const easeAxisName = input.easeAxis ?? "ease";
	const easeNode: RankPolicyExpr =
		input.easeFallback !== undefined
			? { kind: "axis", name: easeAxisName, fallback: input.easeFallback }
			: { kind: "axis", name: easeAxisName };
	expr = {
		kind: "op",
		op: "/",
		left: expr,
		right: { kind: "lookup", input: easeNode, table: easeCurve },
	};

	if (input.confidenceScale !== false) {
		const scale = input.confidenceScale ?? { axis: "confidence", divisor: 5 };
		const confNode: RankPolicyExpr =
			scale.fallback !== undefined
				? { kind: "axis", name: scale.axis, fallback: scale.fallback }
				: { kind: "axis", name: scale.axis };
		expr = {
			kind: "op",
			op: "*",
			left: expr,
			right: confNode,
		};
		const divisor = scale.divisor ?? 5;
		if (divisor !== 1) {
			expr = {
				kind: "op",
				op: "/",
				left: expr,
				right: { kind: "const", value: divisor },
			};
		}
	}

	for (const multiplier of input.multipliers ?? []) {
		expr = {
			kind: "op",
			op: "*",
			left: expr,
			right: {
				kind: "when",
				condition: multiplier.when,
				then: { kind: "const", value: multiplier.factor },
				else: { kind: "const", value: 1 },
			},
		};
	}

	const policy: WorkItemRankPolicy = {
		id: input.id,
		version: input.version,
		...(input.description !== undefined
			? { description: input.description }
			: {}),
		requiredAxes: input.requiredAxes ?? [...DEFAULT_REQUIRED_AXES],
		expr,
	};
	// Fail closed at builder call site so invalid policies throw immediately.
	return compileWorkItemRankPolicy(policy).policy;
}

// ── Metadata & framework-free inspection handler ──────

export const WorkItemRankPolicyMetadataSchema = z.object({
	id: z.string(),
	version: z.number().int().positive(),
	hash: z.string().regex(/^[a-f0-9]{64}$/),
	description: z.string(),
	requiredAxes: z.array(z.string()),
	policy: z.record(z.string(), z.unknown()),
});

export interface WorkItemRankPolicyMetadata {
	readonly id: string;
	readonly version: number;
	readonly hash: string;
	readonly description: string;
	readonly requiredAxes: readonly string[];
	readonly policy: WorkItemRankPolicy;
}

export const WORK_RANK_POLICY_EVENTS = {
	getSuccess: "work.rank_policy.get_success",
} as const;

export interface WorkRankPolicyEvent {
	readonly event: (typeof WORK_RANK_POLICY_EVENTS)[keyof typeof WORK_RANK_POLICY_EVENTS];
	readonly routeId: "work.rank_policy.get";
	readonly outcome: "success";
	readonly status: 200;
	readonly policyId: string;
	readonly policyVersion: number;
	readonly policyHash: string;
}

export interface WorkRankPolicyResult {
	readonly status: 200;
	readonly body: WorkItemRankPolicyMetadata;
	readonly event: WorkRankPolicyEvent;
}

/** Return the inspectable metadata envelope for the active ranking policy. */
export function describeWorkItemRankPolicy(
	policy?: WorkItemRankPolicyInput,
): WorkItemRankPolicyMetadata {
	const compiled = resolveWorkItemRankPolicy(policy);
	return {
		id: compiled.policy.id,
		version: compiled.policy.version,
		hash: compiled.hash,
		description: compiled.policy.description ?? "",
		requiredAxes: compiled.requiredAxes,
		policy: compiled.policy,
	};
}

/** Framework-free GET handler returning active rank-policy metadata (`{ status, body, event }`). */
export function handleWorkRankPolicyRequest(
	policy?: WorkItemRankPolicyInput,
): WorkRankPolicyResult {
	const metadata = describeWorkItemRankPolicy(policy);
	return {
		status: 200,
		body: metadata,
		event: {
			event: WORK_RANK_POLICY_EVENTS.getSuccess,
			routeId: "work.rank_policy.get",
			outcome: "success",
			status: 200,
			policyId: metadata.id,
			policyVersion: metadata.version,
			policyHash: metadata.hash,
		},
	};
}

// ── Legacy compatibility aliases ──────────────────────

/** Evaluate the default 6-axis WSJF rank score for a `scores` map. */
export function evaluateRank(
	scores: WorkItemScores | null | undefined,
): number | undefined {
	return DEFAULT_COMPILED_RANK_POLICY.evaluate({ scores });
}

/** Render the Doltgres 0.57.3 SQL expression for a policy (defaulting to the 6-axis WSJF formula). */
export function rankScoreSql(policy?: WorkItemRankPolicyInput): string {
	return resolveWorkItemRankPolicy(policy).toSql();
}
