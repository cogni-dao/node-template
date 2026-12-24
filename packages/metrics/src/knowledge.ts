// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/**
 * Goal-metric composition over a node's knowledge store. Nodes inject SQL
 * clients, node id, environment, log sink and a knowledge reader; this module
 * owns the calculator set, their budgets and the source permission allow-list.
 */
import type { Sql } from "postgres";
import { z } from "zod";
import { PostgresMetricObservations } from "./adapters/postgres.js";
import { readMetricBudget } from "./adapters/read-budget.js";
import {
	type GoalsProgress,
	type MetricCalculator,
	type MetricDefinition,
	MetricError,
	MetricSpecSchema,
	parseStoredMetricSpec,
} from "./contracts.js";
import {
	createMetricService,
	MetricRegistry,
	type MetricService,
} from "./index.js";
import { createFleetTrainLagCalculator } from "./fleet-train-lag.js";
import { type GoalSourcePort, readGoalsProgress } from "./progress.js";
import {
	createHttpRequestsCalculator,
	type PromInstantReader,
	type PromScopeInput,
} from "./prometheus.js";
import { createTickReads } from "./tick-reads.js";
import {
	FIRST_PARENT_WALK_CAP,
	GITHUB_ACTIONS_MAX_PAGE_BYTES,
	GITHUB_ACTIONS_MAX_PAGES,
	NO_INLINE_HISTORY_MAX_BYTES,
	NO_INLINE_HISTORY_MAX_ROWS,
	readGithubActions,
	readGithubStars,
	readKnowledgeMerges,
	readNoInlineHistoryScope,
	readNoInlineHistoryScopeV2,
	readNoInlineHistoryState,
	readNoInlineHistoryStateV2,
	readWorkConvergence,
	readWorkCount,
	readWorkDesignLinked,
	readWorkKpiLinked,
} from "./sources.js";

/**
 * The three knowledge reads goal progress needs. `KnowledgeStorePort` from
 * `@cogni-dao/knowledge-store` satisfies it structurally, so this package
 * carries no knowledge-store dependency.
 */
export interface GoalKnowledgeReader {
	listActiveGoals(signal?: AbortSignal): Promise<
		ReadonlyArray<{
			id: string;
			title: string;
			evaluateAt?: Date | null | undefined;
			kpiBindings?: unknown;
		}>
	>;
	getKnowledge(id: string): Promise<{
		id: string;
		title: string;
		entryType?: string | undefined;
		evaluateAt?: Date | null | undefined;
		kpiBindings?: unknown;
	} | null>;
	listCitationsByCitedId(citedId: string): Promise<
		ReadonlyArray<{
			citingId: string;
			citationType: string;
			createdAt?: Date | undefined;
		}>
	>;
}

/** Calculator ids this package publishes; a node calculator can never reuse one. */
export const PACKAGE_CALCULATOR_IDS = [
	"work.count@1",
	"work.convergence@1",
	"github.stars@1",
	"github.actions@1",
	"no-inline-history@1",
	"no-inline-history@2",
	"knowledge.merge-review@1",
	"fleet.train-lag@1",
	"http.requests@1",
] as const;
/** `work.count@1` → `work.count`: the family every version of a calculator shares. */
export function calculatorFamily(id: string): string {
	return id.slice(0, id.lastIndexOf("@"));
}
/** Families the package owns at every version; node calculators use their own names. */
export const RESERVED_CALCULATOR_FAMILIES: ReadonlySet<string> = new Set([
	...PACKAGE_CALCULATOR_IDS.map(calculatorFamily),
	// Retired and reserved: no calculator may re-register this id with a different meaning.
	"brief.conformance",
]);

export function createGoalMetrics(deps: {
	knowledgeSql: Sql;
	observationsSql: Sql;
	/** The node id observations are scoped to. */
	node: string;
	environment: string;
	log(event: object): void;
	/**
	 * Node-local calculators over sources only this node owns (its own tables).
	 * They register after the package calculators. A node id may not use a
	 * package family at any version (`reserved_calculator_family`). By injecting
	 * one, the node asserts its sources hold node-member metadata or public data,
	 * the same `node-members` data scope as the package calculators. The node
	 * owns their ids, budgets, evidenceRefs and versions. The service enforces
	 * `timeoutMs` and `maxSourceCalls`; `maxRows` and `maxResponseBytes` are
	 * passed to sources, which must honour them.
	 */
	nodeCalculators?: readonly MetricCalculator[];
	/**
	 * The Prometheus-compatible instant reader `http.requests@1` queries. Without
	 * it the calculator stays registered and reads unknown (`prometheus:not_configured`).
	 * `labels` are fixed extra matchers (never the node or env label names);
	 * `labelNames` is the one override point for the scrape's node and env names.
	 */
	prometheus?: { query: PromInstantReader } & PromScopeInput;
}) {
	const registry = new MetricRegistry();
	const scope = {
		node: deps.node,
		environment: deps.environment,
		dataScope: "node-members",
	};
	// One store: convergence edges read heads recorded by earlier readings in it.
	const observations = new PostgresMetricObservations(
		deps.observationsSql,
		scope,
	);
	const budget = {
		timeoutMs: 8000,
		maxSourceCalls: 1,
		maxRows: 1,
		maxResponseBytes: 65536,
	};
	const countParams = z.strictObject({
		mode: z.enum(["open", "validated", "kpi-linked", "design-linked"]),
	});
	// The two share modes read a percent; the counts read items.
	const isShare = (params: unknown) => {
		const { mode } = countParams.parse(params);
		return mode === "kpi-linked" || mode === "design-linked";
	};
	// Calculators share identical source statements within one refresh tick.
	const tick = createTickReads();
	const sourceSql = tick.share(deps.knowledgeSql);
	registry.register({
		id: "work.count@1",
		unit: "items",
		// `kpi-linked` is the percent of open work items naming a metric in `moves`;
		// `design-linked` the percent of items past design naming a design atom in `specRefs`.
		unitFor: (params) => (isShare(params) ? "%" : "items"),
		display: "volume",
		displayFor: (params) => (isShare(params) ? "progress" : "volume"),
		paramsSchema: countParams,
		budget,
		compute: async (params, ctx) => {
			const { mode } = countParams.parse(params);
			return ctx.read((signal) =>
				mode === "kpi-linked"
					? readWorkKpiLinked(sourceSql, signal)
					: mode === "design-linked"
						? readWorkDesignLinked(sourceSql, signal)
						: readWorkCount(sourceSql, mode, signal),
			);
		},
	});
	const convergenceParams = z.strictObject({
		output: z.enum(["ratio", "validated", "created"]),
		days: z.number().int().min(1).max(28),
	});
	registry.register({
		id: "work.convergence@1",
		// Window edges are event times inside [end - days, end); scheduled runs measure the slot.
		historicalWindows: true,
		unit: "ratio",
		unitFor: (params) =>
			convergenceParams.parse(params).output === "ratio" ? "ratio" : "items",
		displayFor: (params) =>
			convergenceParams.parse(params).output === "ratio"
				? "progress"
				: "volume",
		windowSeconds: (params) => convergenceParams.parse(params).days * 86400,
		paramsSchema: convergenceParams,
		// Worst case: counts (1) + main head (1) + per edge reflog then recorded
		// head (2 x 2, 1 row each) + first-parent walk (1, <= cap + 1 rows) +
		// dolt_diff (1) = 8 calls; the most rows any one path reads is cap + 5.
		budget: {
			timeoutMs: 8000,
			maxSourceCalls: 8,
			maxRows: FIRST_PARENT_WALK_CAP + 5,
			maxResponseBytes: 1048576,
		},
		compute: async (params, ctx) =>
			readWorkConvergence(
				sourceSql,
				convergenceParams.parse(params).output,
				ctx.window,
				(source) => ctx.read((signal) => source(signal)),
				(at, maxGapSeconds, signal) =>
					observations.recordedMainHead(
						"work.convergence@1",
						at,
						maxGapSeconds,
						signal,
					),
			),
	});
	const githubParams = z.strictObject({
		owner: z.string().regex(/^[a-zA-Z0-9-]{1,39}$/),
		repo: z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/),
	});
	registry.register({
		id: "github.stars@1",
		unit: "stars",
		display: "volume",
		paramsSchema: githubParams,
		budget,
		compute: async (params, ctx) => {
			const p = githubParams.parse(params);
			return ctx.read((signal, limits) =>
				readGithubStars(p.owner, p.repo, signal, limits),
			);
		},
	});
	const actionsParams = z.strictObject({
		owner: githubParams.shape.owner,
		repo: githubParams.shape.repo,
		workflow: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\.ya?ml$/),
		event: z.enum(["pull_request", "merge_group", "push"]).optional(),
		days: z.number().int().min(1).max(7),
		output: z.enum(["duration", "failure_rate", "flake_rate"]),
		quantile: z.number().min(0.5).max(0.99).optional(),
	});
	registry.register({
		id: "github.actions@1",
		// The window ends now: the runs list cannot be replayed at a past instant.
		unit: "%",
		unitFor: (params) =>
			actionsParams.parse(params).output === "duration" ? "min" : "%",
		displayFor: (params) =>
			actionsParams.parse(params).output === "duration" ? "volume" : "slo",
		windowSeconds: (params) => actionsParams.parse(params).days * 86400,
		paramsSchema: actionsParams.refine(
			(p) => p.quantile === undefined || p.output === "duration",
			{ message: "quantile applies only to output duration" },
		),
		// The whole page read is one source call of at most 10 requests, shared by
		// every calculator of a tick that names the same workflow list. A 7-day
		// window on this repo is about 620 runs (7 pages, ~1.4 MB and 1.5-3 s each,
		// measured), so the 10-page cap leaves headroom; more runs than the cap is
		// unknown, never truncated.
		budget: {
			timeoutMs: 45000,
			maxSourceCalls: 1,
			maxRows: GITHUB_ACTIONS_MAX_PAGES * 100,
			maxResponseBytes: GITHUB_ACTIONS_MAX_PAGE_BYTES,
		},
		compute: async (params, ctx) =>
			readGithubActions(
				actionsParams.parse(params),
				ctx.window,
				(source) => ctx.read(source),
				tick.shareOnce,
			),
	});
	const noInlineHistoryParams = z.discriminatedUnion("measure", [
		z.strictObject({
			measure: z.literal("state"),
			subject: z.enum(["work-items", "atoms"]),
		}),
		z.strictObject({
			measure: z.literal("scope"),
			subject: z.literal("work-items"),
		}),
	]);
	registry.register({
		id: "no-inline-history@1",
		// State and scope read main now; neither has a window.
		unit: "%",
		unitFor: (params) =>
			noInlineHistoryParams.parse(params).measure === "scope" ? "items" : "%",
		displayFor: (params) =>
			noInlineHistoryParams.parse(params).measure === "scope"
				? "volume"
				: "progress",
		paramsSchema: noInlineHistoryParams,
		// State and scope make one call. Rows and bytes cap the statement; the
		// service enforces the call count.
		budget: {
			timeoutMs: 15000,
			maxSourceCalls: 1,
			maxRows: NO_INLINE_HISTORY_MAX_ROWS,
			maxResponseBytes: NO_INLINE_HISTORY_MAX_BYTES,
		},
		compute: async (params, ctx) => {
			const p = noInlineHistoryParams.parse(params);
			if (p.measure === "state")
				return ctx.read((signal) =>
					readNoInlineHistoryState(sourceSql, p.subject, signal),
				);
			return ctx.read((signal) => readNoInlineHistoryScope(sourceSql, signal));
		},
	});
	const noInlineHistoryParamsV2 = z.discriminatedUnion("measure", [
		z.strictObject({
			measure: z.literal("state"),
			subject: z.enum(["work-items", "atoms"]),
			names: z.array(z.string().min(1).max(64)).max(50).optional(),
		}),
		z.strictObject({
			measure: z.literal("scope"),
			subject: z.literal("work-items"),
		}),
	]);
	registry.register({
		id: "no-inline-history@2",
		unit: "%",
		unitFor: (params) =>
			noInlineHistoryParamsV2.parse(params).measure === "scope" ? "items" : "%",
		displayFor: (params) =>
			noInlineHistoryParamsV2.parse(params).measure === "scope"
				? "volume"
				: "progress",
		paramsSchema: noInlineHistoryParamsV2,
		budget: {
			timeoutMs: 15000,
			maxSourceCalls: 1,
			maxRows: NO_INLINE_HISTORY_MAX_ROWS,
			maxResponseBytes: NO_INLINE_HISTORY_MAX_BYTES,
		},
		compute: async (params, ctx) => {
			const p = noInlineHistoryParamsV2.parse(params);
			if (p.measure === "state")
				return ctx.read((signal) =>
					readNoInlineHistoryStateV2(sourceSql, p.subject, signal, {
						names: p.names ?? [],
					}),
				);
			return ctx.read((signal) => readNoInlineHistoryScopeV2(sourceSql, signal));
		},
	});
	const mergeReviewParams = z.strictObject({
		output: z.enum(["share", "merged"]),
		days: z.number().int().min(1).max(28),
	});
	registry.register({
		id: "knowledge.merge-review@1",
		// Window edges are resolved_at event times inside [end - days, end).
		historicalWindows: true,
		unit: "ratio",
		unitFor: (params) =>
			mergeReviewParams.parse(params).output === "share" ? "ratio" : "items",
		displayFor: (params) =>
			mergeReviewParams.parse(params).output === "share"
				? "progress"
				: "volume",
		windowSeconds: (params) => mergeReviewParams.parse(params).days * 86400,
		paramsSchema: mergeReviewParams,
		budget,
		compute: async (params, ctx) => {
			const { output } = mergeReviewParams.parse(params);
			return ctx.read((signal) =>
				readKnowledgeMerges(sourceSql, output, ctx.window, signal),
			);
		},
	});
	registry.register(createFleetTrainLagCalculator());
	registry.register(
		createHttpRequestsCalculator({
			prometheus: deps.prometheus,
			node: deps.node,
			environment: deps.environment,
			share: tick.shareOnce,
		}),
	);
	const nodeCalculatorIds: string[] = [];
	for (const calculator of deps.nodeCalculators ?? []) {
		// A definition can only name an id the spec schema accepts.
		if (!MetricSpecSchema.shape.calculatorId.safeParse(calculator.id).success)
			throw new MetricError("invalid_calculator_id", 422);
		// Every version of a published family belongs to the package.
		if (RESERVED_CALCULATOR_FAMILIES.has(calculatorFamily(calculator.id)))
			throw new MetricError("reserved_calculator_family", 422);
		registry.register(calculator);
		nodeCalculatorIds.push(calculator.id);
	}
	const allowed = new Set<string>([
		...PACKAGE_CALCULATOR_IDS,
		...nodeCalculatorIds,
	]);
	/**
	 * One malformed reviewed row must not stop every other metric: skip it and log.
	 * Only an invalid core spec skips; a bad `serves`/`band`/`brief` is carried as `annexInvalid`.
	 */
	const parse = (row: Record<string, unknown>): MetricDefinition | null => {
		try {
			const { spec, display, serves, band, brief, invalid } = parseStoredMetricSpec(
				typeof row.metric_spec === "string"
					? JSON.parse(row.metric_spec)
					: row.metric_spec,
			);
			return {
				id: String(row.id),
				title: String(row.title),
				revision: new Date(row.updated_at as string).toISOString(),
				spec,
				...(display ? { display } : {}),
				...(serves ? { serves } : {}),
				...(band ? { band } : {}),
				...(brief ? { brief } : {}),
				...(invalid.length ? { annexInvalid: invalid } : {}),
			};
		} catch {
			deps.log({
				event: "metric.definition_invalid",
				metricId: String(row.id),
			});
			return null;
		}
	};
	function literal(id: string) {
		return `'${id.replace(/'/g, "''")}'`;
	}
	const definitions = {
		async getMany(ids: readonly string[], signal?: AbortSignal) {
			if (!ids.length) return [];
			if (ids.length > 300) throw new MetricError("too_many_metrics", 400);
			// Doltgres rejects SET LOCAL. Use pooled read admission, retaining the
			// permit until native settlement even after the caller abandons it.
			// PostgreSQL observations keep their native statement timeout.
			const rows = await readMetricBudget(
				deps.knowledgeSql,
				signal,
				(bounded) => {
					bounded.throwIfAborted();
					return deps.knowledgeSql.unsafe(
						`SELECT id,title,metric_spec,updated_at FROM knowledge WHERE id IN (${ids.map(literal).join(",")}) AND metric_spec IS NOT NULL AND status <> 'deprecated'`,
					);
				},
			).catch((error: unknown) => {
				const code = (error as { code?: unknown } | null)?.code;
				deps.log({
					event: "metric.definition_batch_failed",
					phase: "definitions_read",
					errorCode:
						typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code)
							? code
							: "unknown",
				});
				throw error;
			});
			return rows
				.map(parse)
				.filter((item): item is MetricDefinition => item !== null);
		},
		async get(id: string) {
			const rows = await deps.knowledgeSql.unsafe(
				`SELECT id,title,metric_spec,updated_at FROM knowledge WHERE id=${literal(id)} AND metric_spec IS NOT NULL AND status <> 'deprecated' LIMIT 1`,
			);
			return rows[0] ? parse(rows[0]) : null;
		},
		async list(limit: number, after?: string, signal?: AbortSignal) {
			const cap = Math.min(50, Math.max(1, Math.floor(limit)));
			const items: MetricDefinition[] = [];
			let cursor = after;
			let more = true;
			// Invalid rows are skipped, so keep reading until the page is full; the
			// cursor advances past every examined row so refresh never stalls on one.
			for (let pass = 0; pass < 20 && more && items.length < cap; pass++) {
				signal?.throwIfAborted();
				const need = cap - items.length;
				const rows = await deps.knowledgeSql.unsafe(
					`SELECT id,title,metric_spec,updated_at FROM knowledge WHERE metric_spec IS NOT NULL AND status <> 'deprecated' ${cursor ? `AND id > ${literal(cursor)}` : ""} ORDER BY id LIMIT ${need + 1}`,
				);
				more = rows.length > need;
				for (const row of rows.slice(0, need)) {
					cursor = String(row.id);
					const definition = parse(row);
					if (definition) items.push(definition);
				}
			}
			return { items, nextCursor: more ? (cursor ?? null) : null };
		},
		/** The main branch commit: any merged definition change moves it. */
		async revision() {
			const rows = await deps.knowledgeSql.unsafe(
				"SELECT dolt_hashof('main') AS hash",
			);
			const hash = rows[0]?.hash;
			return typeof hash === "string" && hash ? hash : null;
		},
	};
	const service = createMetricService({
		definitions,
		registry,
		observations,
		scope,
		now: () => new Date(),
		// These sources contain node-member metadata or public provider data only.
		// Private connection calculators must supply a current grant check here before registering.
		authorize: async (_action, definition) =>
			allowed.has(definition.spec.calculatorId),
		log: deps.log,
	});
	const refreshDue = service.refreshDue;
	service.refreshDue = () => tick.run(refreshDue);
	return service;
}

/** Goals and hypotheses stay knowledge entries; the shared read model only sees this port. */
export function createGoalSource(
	port: GoalKnowledgeReader,
	signal?: AbortSignal,
): GoalSourcePort {
	const read = async <T>(query: () => Promise<T>): Promise<T> => {
		signal?.throwIfAborted();
		const result = await query();
		signal?.throwIfAborted();
		return result;
	};
	type Dated = { createdAt?: Date | undefined };
	const newest = (a: Dated, b: Dated) =>
		(b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
	return {
		async listGoals() {
			const goals = await read(() => port.listActiveGoals(signal));
			const items = [];
			for (const goal of goals) {
				// Current stores project bindings with the canonical active-goal list.
				// Older injected readers keep the existing direct-body fallback.
				const bindings =
					goal.kpiBindings !== undefined
						? goal.kpiBindings
						: (await read(() => port.getKnowledge(goal.id)))?.kpiBindings;
				items.push({
					id: goal.id,
					title: goal.title,
					evaluateAt: goal.evaluateAt?.toISOString() ?? null,
					kpiBindings: bindings ?? [],
				});
			}
			return items;
		},
		async hypotheses(goalId) {
			const ids = [
				...new Set(
					(await read(() => port.listCitationsByCitedId(goalId)))
						.filter((e) => e.citationType === "extends")
						.sort(newest)
						.map((e) => e.citingId),
				),
			];
			const items = [];
			// At most ten source bodies per goal; `more` admits the truncation.
			for (const id of ids.slice(0, 10)) {
				const bet = await read(() => port.getKnowledge(id));
				if (bet?.entryType !== "hypothesis") continue;
				const outcomeEdge = (await read(() => port.listCitationsByCitedId(id)))
					.filter(
						(e) =>
							e.citationType === "validates" ||
							e.citationType === "invalidates",
					)
					.sort(newest)[0];
				const outcome = outcomeEdge
					? await read(() => port.getKnowledge(outcomeEdge.citingId))
					: null;
				items.push({
					id: bet.id,
					title: bet.title,
					evaluateAt: bet.evaluateAt?.toISOString() ?? null,
					kpiBindings: bet.kpiBindings ?? [],
					outcome:
						outcome && outcomeEdge
							? {
									id: outcome.id,
									title: outcome.title,
									supports: outcomeEdge.citationType === "validates",
								}
							: null,
				});
			}
			return { items, more: ids.length > 10 };
		},
	};
}

/** How long one shared goal-progress read may run before it is abandoned. */
const GOAL_READ_DEADLINE_MS = 8000;
/** With a last good result in hand, how long a caller waits for the fresh read. */
const GOAL_READ_CALLER_WAIT_MS = 2500;
/** How long the re-authorization of a last good result may take; slower is "not readable". */
const GOAL_READ_AUTHORIZE_MS = 500;
/** The oldest last good result a caller may be served instead of a fresh read. */
const GOAL_READ_MAX_STALE_MS = 10 * 60_000;

/**
 * A node's ONE goal-progress function; HTTP, SSR and agent tools all call it.
 *
 * Callers share one in-flight read, and that read is not aborted when a caller
 * stops waiting: a read that needs more than the old 2.5 s (bug.0035: production
 * reads sat at 1-2.5 s and, once the store was busy, every caller aborted and
 * restarted the read, so none ever finished) runs to its own deadline and its
 * result serves the callers that joined it. A complete result is kept as the
 * last good one. While one exists and is under ten minutes old, a caller waits
 * 2.5 s for the fresh read, then gets the last good result rather than a
 * failure; so does a caller whose fresh read failed or completed degraded.
 * That body carries `stale: {reason, ageSeconds}`; a fresh read never does. A
 * caller with nothing to serve waits for the read, up to its deadline, then
 * gets a retryable 503. A result with an unavailable annex or hypothesis is
 * never kept.
 */
export function createGoalProgressReader(deps: {
	metrics: () => MetricService | undefined;
	knowledge: () => GoalKnowledgeReader | undefined;
	environment: string;
	/** Explicitly pooled read-only knowledge port; reserved scopes stay serial. */
	pooledGoalReads?: boolean;
}): () => Promise<GoalsProgress> {
	let inFlight: Promise<GoalsProgress> | undefined;
	let lastGood:
		| {
				value: GoalsProgress;
				at: number;
				/** The definitions the read that produced it was authorized to list. */
				definitions: readonly MetricDefinition[];
		  }
		| undefined;
	const degraded = (value: GoalsProgress) =>
		!!value.servedUnavailable ||
		value.goals.some((g) => g.hypothesesUnavailable);
	const start = (): Promise<GoalsProgress> => {
		let definitions: readonly MetricDefinition[] = [];
		const run = async () => {
			const port = deps.knowledge();
			if (!port) throw new MetricError("goals_unavailable", 503);
			return readMetricBudget(
				port,
				undefined,
				(signal) =>
					readGoalsProgress({
						goals: createGoalSource(port, signal),
						pooledGoalReads: deps.pooledGoalReads,
						metrics: deps.metrics(),
						environment: deps.environment,
						signal,
						authorized: (list) => {
							definitions = list;
						},
					}),
				GOAL_READ_DEADLINE_MS,
			);
		};
		const pending = run()
			.then((value) => {
				if (!degraded(value))
					lastGood = { value, at: Date.now(), definitions };
				return value;
			})
			.finally(() => {
				if (inFlight === pending) inFlight = undefined;
			});
		inFlight = pending;
		return pending;
	};
	/** Whether every metric a last good result lists is still readable. */
	const readable = async (kept: NonNullable<typeof lastGood>) => {
		const metrics = deps.metrics();
		try {
			const each = await Promise.all(
				kept.definitions.map((d) => metrics?.canRead(d) ?? false),
			);
			return each.every(Boolean);
		} catch {
			return false;
		}
	};
	return () => {
		const pending = inFlight ?? start();
		const kept = lastGood;
		if (!kept || Date.now() - kept.at > GOAL_READ_MAX_STALE_MS) return pending;
		return serve(pending, kept);
	};
	async function serve(
		pending: Promise<GoalsProgress>,
		kept: NonNullable<typeof lastGood>,
	): Promise<GoalsProgress> {
		// The read may fail while the check runs, before anything awaits it: guard
		// it here (an unhandled rejection can end the process); every path below
		// still returns or races the original promise, so its error propagates.
		pending.catch(() => {});
		// A metric no longer readable, or a check that is not answered in time,
		// voids the last good result: wait for the fresh read.
		let checkTimer: ReturnType<typeof setTimeout> | undefined;
		const checked = await Promise.race([
			readable(kept),
			new Promise<boolean>((resolve) => {
				checkTimer = setTimeout(() => resolve(false), GOAL_READ_AUTHORIZE_MS);
			}),
		]).finally(() => clearTimeout(checkTimer));
		if (!checked) return pending;
		// The last good result, marked with why it was served and how old it is.
		const stale = (
			reason: NonNullable<GoalsProgress["stale"]>["reason"],
		): GoalsProgress => ({
			...kept.value,
			stale: {
				reason,
				ageSeconds: Math.max(
					0,
					Math.floor((Date.now() - Date.parse(kept.value.asOf)) / 1000),
				),
			},
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const waited = new Promise<GoalsProgress>((resolve) => {
			timer = setTimeout(
				() => resolve(stale("fresh_read_slow")),
				GOAL_READ_CALLER_WAIT_MS,
			);
		});
		return Promise.race([
			pending.then(
				(fresh) => (degraded(fresh) ? stale("fresh_read_degraded") : fresh),
				() => stale("fresh_read_failed"),
			),
			waited,
		]).finally(() => clearTimeout(timer));
	}
}
