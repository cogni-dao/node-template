// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/node-mcp/tools`
 * Purpose: The one tool catalog both MCP surfaces read: server instructions, titles, annotations, descriptions, input schemas, write authority ids, cognition envelope projection and browser subset.
 * Scope: Pure declarations. Imports zod only, so the browser entry can share it (CLIENT_BUNDLE_ZERO_SERVER_SDK).
 * Invariants:
 *   - MCP_EXPLICIT_ALLOWLIST: a tool exists on either surface only when it is named here. Banned prefixes are refused for extra tools too.
 *   - One owner per limit: no schema here caps a page. The host's own contract rejects a limit above its maximum (BOUNDED_MCP_READS).
 *   - STABLE_CONTEXT_ENVELOPE: `projectCognitionEnvelope` drops only `COGNITION_EXCLUDED_FIELDS` and passes every other field through unchanged.
 *   - SAME_AUTHORITY_PLANE: every scope-gated write tool names the agent-grants capability id its `authorizeRoute` decides; service-gated write tools defer to the owning service's RBAC check (`ONE_ADMIN_CHECK` / owner-or-admin).
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import { z } from "zod";

/** Remote read tools (14). */
export const CORE_MCP_READ_TOOL_NAMES = [
	"node_whoami",
	"node_cognition_read",
	"knowledge_index",
	"knowledge_search",
	"knowledge_read",
	"knowledge_citations",
	"skill_list",
	"skill_read",
	"work_item_list",
	"work_item_read",
	"goal_list",
	"knowledge_contribution_list",
	"knowledge_contribution_status",
	"knowledge_contribution_read",
] as const;

/** Remote write tools (7). Five run `authorizeRoute`; two (`close`, `merge`) are service-gated by RBAC. */
export const CORE_MCP_WRITE_TOOL_NAMES = [
	"work_item_create",
	"work_item_update",
	"work_item_artifact_record",
	"knowledge_contribution_create",
	"knowledge_contribution_commit",
	"knowledge_contribution_close",
	"knowledge_contribution_merge",
] as const;

/** Every remote tool, reads first. */
export const CORE_MCP_TOOL_NAMES = [
	...CORE_MCP_READ_TOOL_NAMES,
	...CORE_MCP_WRITE_TOOL_NAMES,
] as const;

/** Browser WebMCP read tools (8), a subset of the remote reads. */
export const WEBMCP_TOOL_NAMES = [
	"node_whoami",
	"knowledge_index",
	"knowledge_read",
	"knowledge_citations",
	"skill_list",
	"work_item_list",
	"work_item_read",
	"goal_list",
] as const;

export type NodeMcpReadToolName = (typeof CORE_MCP_READ_TOOL_NAMES)[number];
export type NodeMcpWriteToolName = (typeof CORE_MCP_WRITE_TOOL_NAMES)[number];
export type NodeMcpToolName = (typeof CORE_MCP_TOOL_NAMES)[number];
export type WebMcpToolName = (typeof WEBMCP_TOOL_NAMES)[number];

/** Fields intentionally excluded from `node_cognition_read` so duplicate index arrays (~128 KB) never bloat session context. */
export const COGNITION_EXCLUDED_FIELDS = [
	"skillsIndex",
	"governingIndex",
] as const;

const AGENT_CONTRACT_OPEN = "<agent-contract";
const AGENT_CONTRACT_CLOSE = "</agent-contract>";

/** True when `markdown` contains a non-empty paired `<agent-contract>...</agent-contract>` block. */
export function hasAgentContract(markdown: unknown): boolean {
	if (typeof markdown !== "string") return false;
	let cursor = 0;
	while (cursor < markdown.length) {
		const openStart = markdown.indexOf(AGENT_CONTRACT_OPEN, cursor);
		if (openStart === -1) return false;
		const afterName = openStart + AGENT_CONTRACT_OPEN.length;
		const nextChar = markdown[afterName];
		if (
			nextChar !== ">" &&
			nextChar !== " " &&
			nextChar !== "\t" &&
			nextChar !== "\n" &&
			nextChar !== "\r"
		) {
			cursor = afterName;
			continue;
		}
		const openEnd = markdown.indexOf(">", afterName);
		if (openEnd === -1) return false;
		const closeStart = markdown.indexOf(AGENT_CONTRACT_CLOSE, openEnd + 1);
		if (closeStart === -1) return false;
		if (/\S/.test(markdown.slice(openEnd + 1, closeStart))) return true;
		cursor = closeStart + AGENT_CONTRACT_CLOSE.length;
	}
	return false;
}

/** Strip an exact lowercase `knowledge:` prefix (work-item `specRefs` format). */
export function normalizeKnowledgeId(raw: string): string {
	return raw.startsWith("knowledge:") ? raw.slice("knowledge:".length) : raw;
}

/**
 * STABLE_CONTEXT_ENVELOPE: pass through every key of `/api/v1/cognition` except `COGNITION_EXCLUDED_FIELDS`.
 * Ensures `contractPresent` is always an explicit boolean; unknown additive fields ride through automatically.
 */
export function projectCognitionEnvelope(body: unknown): unknown {
	if (typeof body !== "object" || body === null || Array.isArray(body))
		return body;
	const excluded = new Set<string>(COGNITION_EXCLUDED_FIELDS);
	const source = body as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(source)) {
		if (!excluded.has(key)) out[key] = value;
	}
	out.contractPresent =
		typeof source.contractPresent === "boolean"
			? source.contractPresent
			: hasAgentContract(source.markdown);
	return out;
}

/**
 * Write tools whose RBAC check runs inside the owning service (`ONE_ADMIN_CHECK` / owner-or-admin)
 * rather than through an agent-grants scope capability (`authorizeRoute`). Excluded from `?toolset=read`
 * and still given caller attribution.
 */
export const MCP_SERVICE_GATED_WRITE_TOOLS = {
	knowledge_contribution_close: "owner_or_node_admin",
	knowledge_contribution_merge: "node_admin",
} as const;

export type ServiceGatedMcpWriteToolName =
	keyof typeof MCP_SERVICE_GATED_WRITE_TOOLS;
export type ScopeGatedMcpWriteToolName = Exclude<
	NodeMcpWriteToolName,
	ServiceGatedMcpWriteToolName
>;

/** Concise, stable server instructions returned from `initialize`. */
export const NODE_MCP_INSTRUCTIONS = [
	"Session start: if <agent-contract> was not already injected by a session hook, call node_cognition_read once for mission, agent contract, goals, and domains; skip it when <agent-contract> is already in context.",
	"Knowledge: call knowledge_search(query) (domain optional) or knowledge_index(domain) before knowledge_read(id); paginate past 5 links with knowledge_citations(id, cursor); never guess atom ids.",
	"Work items: page with work_item_list + cursor, then read details with work_item_read(id, include, artifact). Record stage exit artifacts (work_item_artifact_record) before advancing status (work_item_update).",
	"Contributions: open a branch inbox with knowledge_contribution_create, iterate with knowledge_contribution_commit, check batch state and mergeability with knowledge_contribution_status (prefer includeOpen: false for fast tracked lists), inspect with knowledge_contribution_list / knowledge_contribution_read(include: ['diff', 'commits']), close with knowledge_contribution_close, and merge with knowledge_contribution_merge (RBAC-authorized node admin only; never main directly).",
	"Writes & auth: on policy_denied or authz_denied, call node_whoami to inspect isAdmin status and grants.",
	"Errors: inspect status, code, retryable, issues, and action; never retry non-retryable 4xx without changing inputs.",
].join("\n");

/** SAME_AUTHORITY_PLANE: the agent-grants capability each scope-gated write tool's `authorizeRoute` decides (a tool id or a route-only capability). */
export const MCP_WRITE_TOOL_AUTHORITY: Readonly<
	Record<ScopeGatedMcpWriteToolName, string>
> = {
	work_item_create: "core__work_item_update",
	work_item_update: "core__work_item_update",
	work_item_artifact_record: "core__work_item_artifact_record",
	knowledge_contribution_create: "knowledge.contribute",
	knowledge_contribution_commit: "knowledge.contribute",
};

/** Tool name prefixes that are never exposed over MCP, on any surface. */
export const MCP_BANNED_TOOL_PREFIXES = [
	"core__sandbox_shell",
	"core__repo_",
	"core__web_search",
	"core__knowledge_write",
	"core__vcs_",
	"core__schedule_manage",
	"core__account_credits_read",
] as const;

/** True when `name` is a banned tool (exact id or banned prefix). */
export function isBannedMcpToolName(name: string): boolean {
	return MCP_BANNED_TOOL_PREFIXES.some(
		(prefix) => name === prefix || name.startsWith(prefix),
	);
}

/** Human-readable display titles for every core MCP tool. */
export const MCP_TOOL_TITLES: Readonly<Record<NodeMcpToolName, string>> = {
	node_whoami: "Who Am I",
	node_cognition_read: "Read Session Cognition",
	knowledge_index: "Knowledge Routing Index",
	knowledge_search: "Search Knowledge",
	knowledge_read: "Read Knowledge Atom",
	knowledge_citations: "Paginate Citation Links",
	skill_list: "List Skills",
	skill_read: "Read Skill Atom",
	work_item_list: "List Work Items",
	work_item_read: "Read Work Item",
	goal_list: "List Active Goals",
	work_item_create: "Create Work Item",
	work_item_update: "Update Work Item",
	work_item_artifact_record: "Record Work Item Artifact",
	knowledge_contribution_list: "List Knowledge Contributions",
	knowledge_contribution_status: "Knowledge Contribution Status",
	knowledge_contribution_read: "Read Knowledge Contribution",
	knowledge_contribution_create: "Open Knowledge Contribution",
	knowledge_contribution_commit: "Commit Knowledge Contribution",
	knowledge_contribution_close: "Close Knowledge Contribution",
	knowledge_contribution_merge: "Merge Knowledge Contribution",
};

export interface McpToolAnnotation {
	readonly readOnlyHint: boolean;
	readonly destructiveHint: boolean;
	readonly idempotentHint: boolean;
	readonly openWorldHint: false;
}

const READ_ANNOTATION: McpToolAnnotation = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

const WRITE_ANNOTATION: McpToolAnnotation = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: false,
	openWorldHint: false,
};

/** Full MCP behavior hints for every core tool. Clients still treat hints as advisory. */
export const MCP_TOOL_ANNOTATIONS: Readonly<
	Record<NodeMcpToolName, McpToolAnnotation>
> = {
	node_whoami: READ_ANNOTATION,
	node_cognition_read: READ_ANNOTATION,
	knowledge_index: READ_ANNOTATION,
	knowledge_search: READ_ANNOTATION,
	knowledge_read: READ_ANNOTATION,
	knowledge_citations: READ_ANNOTATION,
	skill_list: READ_ANNOTATION,
	skill_read: READ_ANNOTATION,
	work_item_list: READ_ANNOTATION,
	work_item_read: READ_ANNOTATION,
	goal_list: READ_ANNOTATION,
	work_item_create: WRITE_ANNOTATION,
	work_item_update: WRITE_ANNOTATION,
	work_item_artifact_record: WRITE_ANNOTATION,
	knowledge_contribution_list: READ_ANNOTATION,
	knowledge_contribution_status: READ_ANNOTATION,
	knowledge_contribution_read: READ_ANNOTATION,
	knowledge_contribution_create: WRITE_ANNOTATION,
	knowledge_contribution_commit: WRITE_ANNOTATION,
	knowledge_contribution_close: {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: false,
		openWorldHint: false,
	},
	knowledge_contribution_merge: WRITE_ANNOTATION,
};

const id = z
	.string()
	.min(1)
	.refine((v) => v !== "." && v !== "..", "id must not be a dot segment")
	.describe("Exact id, e.g. `knowledge-syntropy-protocol` or `task.0289`.");
// Use `.refine()` (never `.transform()`) so `z.toJSONSchema()` works in `./webmcp`.
const knowledgeId = z
	.string()
	.min(1)
	.refine(
		(v) => !/^knowledge:/i.test(v) || v.startsWith("knowledge:"),
		"use exact lowercase `knowledge:` prefix",
	)
	.refine((v) => {
		const normalized = normalizeKnowledgeId(v);
		return normalized.length > 0 && normalized !== "." && normalized !== "..";
	}, "id must not be empty or a dot segment")
	.describe(
		"Exact atom id or `knowledge:<atom-id>` specRef (lowercase prefix only).",
	);
const citationEndpointId = z
	.string()
	.min(1)
	.refine(
		(v) => !/^knowledge:/i.test(v) || v.startsWith("knowledge:"),
		"use exact lowercase `knowledge:` prefix",
	)
	.refine((v) => {
		const normalized = normalizeKnowledgeId(v);
		return normalized.length > 0 && normalized !== "." && normalized !== "..";
	}, "id must not be empty or a dot segment")
	.describe(
		"Exact atom id, `knowledge:<atom-id>` specRef (lowercase prefix only), or work-item id (e.g. `task.0307`).",
	);
/** Default `knowledge_search` result limit to keep responses inline (<8 KB) across harnesses. */
export const KNOWLEDGE_SEARCH_DEFAULT_LIMIT = 8;

const limit = z
	.number()
	.int()
	.positive()
	.describe("Page size. The node rejects a value above its own maximum.");
const list = z.array(z.string().min(1));

const WorkItemTypeEnum = z.enum(["task", "bug", "story", "spike", "subtask"]);
const WorkItemStatusEnum = z.enum([
	"needs_triage",
	"needs_research",
	"needs_design",
	"needs_design_review",
	"needs_implement",
	"needs_implementation_review",
	"needs_validation",
	"needs_merge",
	"needs_closeout",
	"done",
	"blocked",
	"cancelled",
]);
const WorkItemSortFieldEnum = z.enum([
	"rankScore",
	"priority",
	"rank",
	"createdAt",
	"updatedAt",
	"type",
	"status",
	"projectId",
	"estimate",
]);
const ScoreEntrySchema = z.looseObject({
	v: z.number(),
	ev: z.string().optional(),
});
const MoveEntrySchema = z.object({
	metricId: z.string().min(1).describe("Registered metric id."),
	direction: z
		.enum(["up", "down"])
		.nullable()
		.describe("Intended direction, or null."),
});
const SubjectRefSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("user"), userId: z.string() }),
	z.object({ kind: z.literal("agent"), agentId: z.string() }),
	z.object({ kind: z.literal("system"), serviceId: z.string() }),
]);
const CiteRefSchema = z.object({
	id: z.string().min(1).describe("Hub atom id cited for this decision."),
	contribution: z
		.string()
		.min(1)
		.optional()
		.describe("Open inbox id when atom lives on a branch."),
});
const ScorecardRowSchema = z.object({
	tweak: z.string().min(1),
	human: z.enum(["🔴", "🟡", "🟢", "—"]),
	ai: z.enum(["🔴", "🟡", "🟢", "—"]),
	loki: z.enum(["🔴", "🟡", "🟢", "—"]),
	trace: z.enum(["🔴", "🟡", "🟢", "—"]),
	overall: z.enum([
		"🔴 FAIL",
		"🔴 DRIFT",
		"🟡 INDIRECT",
		"🟡 UNPROVEN",
		"🟢 PASS",
		"⚪ N/A",
	]),
	reason: z
		.string()
		.min(1)
		.optional()
		.describe("Required on YELLOW INDIRECT/UNPROVEN rows."),
});
function hasControlCharacter(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

const ContributionMessageSchema = z
	.string()
	.min(1)
	.max(512)
	.refine(
		(s) => s.trim().length > 0 && !hasControlCharacter(s),
		"message must be a non-empty single line without control characters",
	)
	.describe("Single-line commit message (1-512 chars, no control chars).");

const KnowledgeEntryInputSchema = z.looseObject({
	id: z
		.string()
		.min(2)
		.max(40)
		.refine(
			(v) => /^[a-z0-9]+(-[a-z0-9]+){0,3}$/.test(v),
			"id must be 2-40 chars, 1-4 lowercase alphanumeric segments joined by hyphens",
		)
		.describe("Stable atom slug (2-40 chars, 1-4 lowercase segments)."),
	domain: z.string().min(1).max(64).describe("Registered hub domain."),
	entityId: z.string().max(128).optional().describe("Optional entity id."),
	title: z.string().min(1).max(256).describe("Atomic claim title."),
	content: z
		.string()
		.min(1)
		.max(65536)
		.describe("Entry body (Markdown or HTML fragment)."),
	useWhen: z
		.string()
		.min(1)
		.max(320)
		.optional()
		.describe("Retrieval trigger: when an agent should open this atom."),
	entryType: z
		.string()
		.min(1)
		.max(64)
		.optional()
		.describe(
			"Extensible entry type. Recommended: finding, observation, conclusion, rule, guide, design, reference, skill, metric, roadmap, scorecard, html, event, hypothesis, decision, outcome, goal.",
		),
	confidencePct: z
		.number()
		.int()
		.min(1)
		.max(95)
		.optional()
		.describe("Optional confidence 1-95; new contributor rows cap at 30."),
	tags: z
		.array(z.string().max(64))
		.max(32)
		.optional()
		.describe("Optional tags (up to 32, <=64 chars each)."),
	evaluateAt: z
		.string()
		.datetime({ offset: true })
		.optional()
		.describe("ISO-8601 datetime with offset (required for hypothesis/goal)."),
	resolutionStrategy: z
		.string()
		.min(1)
		.max(200)
		.refine(
			(v) => /^[a-z][a-z0-9_]*(:[A-Za-z0-9_./~^-]+)?$/.test(v),
			"resolutionStrategy must be 'agent' or 'kind:<value>'",
		)
		.optional()
		.describe("Optional namespaced resolver id on hypotheses."),
	metricSpec: z
		.record(z.string(), z.unknown())
		.nullable()
		.optional()
		.describe("Optional stored metric definition."),
	kpiBindings: z
		.array(z.record(z.string(), z.unknown()))
		.max(20)
		.nullable()
		.optional()
		.describe("Optional KPI bindings (up to 20)."),
});
const KnowledgeEditSchema = z.discriminatedUnion("op", [
	z.looseObject({ op: z.literal("insert"), entry: KnowledgeEntryInputSchema }),
	z.looseObject({
		op: z.literal("update"),
		targetRowId: z.string().min(1).max(256),
		entry: KnowledgeEntryInputSchema,
	}),
	z.looseObject({
		op: z.literal("patch"),
		targetRowId: z.string().min(1).max(256),
		entry: z.strictObject({
			useWhen: z.string().min(1).max(320).optional(),
			entryType: z.string().min(1).max(64).optional(),
			evaluateAt: z.string().datetime({ offset: true }).optional(),
		}),
	}),
	z.looseObject({
		op: z.literal("delete"),
		targetRowId: z.string().min(1).max(256),
		reason: z.string().min(1).max(512),
	}),
	z.looseObject({
		op: z.literal("cite"),
		citingId: z.string().min(1).max(256),
		citedId: z.string().min(1).max(256),
		citationType: z.enum([
			"supports",
			"contradicts",
			"extends",
			"supersedes",
			"tracks",
		]),
		context: z.string().max(512).optional(),
	}),
	z.looseObject({
		op: z.literal("uncite"),
		citingId: z.string().min(1).max(256),
		citedId: z.string().min(1).max(256),
		citationType: z.enum([
			"supports",
			"contradicts",
			"extends",
			"supersedes",
			"tracks",
		]),
		reason: z.string().min(1).max(512),
	}),
]);

/**
 * Input schemas (zod objects; the SDK publishes them as JSON Schema).
 * Rule 5 stopgap: `@cogni/node-contracts` is private/unpublished; dev-only parity tests bind these keys to the real workspace contracts.
 * Write schemas use `looseObject` so additive server fields ride through unchanged.
 */
export const MCP_TOOL_INPUT_SCHEMAS = {
	node_whoami: z.object({}),
	node_cognition_read: z.object({}),
	knowledge_index: z.object({
		domain: z
			.string()
			.min(1)
			.optional()
			.describe(
				"One domain (recommended for fast lookup). Absent: every domain.",
			),
		q: z
			.string()
			.min(1)
			.optional()
			.describe(
				"Case-insensitive substring of `useWhen`. Pair with `domain`; use `knowledge_search` for body text.",
			),
		limit: limit.optional(),
	}),
	knowledge_search: z.object({
		domain: z
			.string()
			.min(1)
			.optional()
			.describe(
				"Optional domain to scope search. Omit to search across all domains; list domains with `knowledge_index`.",
			),
		entryTypes: z
			.array(z.string().min(1).max(64))
			.max(20)
			.optional()
			.describe(
				"Optional entryType filter (e.g. `['rule', 'guide', 'design']`). Empty or omitted searches all non-EDO types.",
			),
		query: z
			.string()
			.min(1)
			.describe(
				"Concise search query (2-6 specific terms work best) matched via BM25F across id, title, useWhen, tags, and markdown body.",
			),
		limit: limit
			.optional()
			.describe(
				"Maximum results (1-20, default 8). The node rejects values above 20.",
			),
	}),
	knowledge_read: z.object({ id: knowledgeId }),
	knowledge_citations: z.object({
		id: citationEndpointId,
		cursor: z
			.string()
			.min(1)
			.max(2000)
			.optional()
			.describe(
				"Pagination cursor from knowledge_read `links.nextCursor` or a prior knowledge_citations page.",
			),
	}),
	skill_list: z.object({}),
	skill_read: z.object({ id: knowledgeId }),
	work_item_list: z.object({
		sortBy: WorkItemSortFieldEnum.optional(),
		sortDirection: z.enum(["asc", "desc"]).optional(),
		types: z.array(WorkItemTypeEnum).optional(),
		statuses: z.array(WorkItemStatusEnum).optional(),
		text: z
			.string()
			.optional()
			.describe("Free-text match across titles/summaries."),
		actor: z.enum(["human", "ai", "either"]).optional(),
		projectId: z.string().min(1).optional(),
		projectIds: list.optional(),
		rankMin: z.number().finite().optional(),
		rankMax: z.number().finite().optional(),
		node: z.union([z.string().min(1), list]).optional(),
		labels: list.optional().describe("Any-of label filter."),
		labelPrefix: z
			.string()
			.min(1)
			.optional()
			.describe("Match items having a label with this prefix, e.g. `goal:`."),
		scored: z
			.boolean()
			.optional()
			.describe("true = complete 6-axis scores; false = unscored."),
		limit: limit.optional(),
		cursor: z
			.string()
			.optional()
			.describe("`pageInfo.endCursor` from the previous page."),
	}),
	work_item_read: z.object({
		id,
		include: z
			.array(z.enum(["links", "artifacts", "history"]))
			.optional()
			.describe(
				"Optional envelope parts: depth-1 citation links, artifact refs page, or history refs page.",
			),
		artifact: z
			.string()
			.min(1)
			.optional()
			.describe(
				"Artifact id (e.g. `wia-...`) to include that single artifact's full body.",
			),
	}),
	goal_list: z.object({}),
	work_item_create: z.looseObject({
		id: z
			.string()
			.min(1)
			.optional()
			.describe(
				"Optional explicit id for imports; omit to let server allocate.",
			),
		type: WorkItemTypeEnum,
		title: z.string().min(1),
		summary: z.string().optional(),
		outcome: z.string().optional(),
		status: z
			.literal("needs_triage")
			.optional()
			.describe("New items enter at `needs_triage`."),
		node: z.string().optional(),
		projectId: z.string().optional(),
		parentId: z.string().optional(),
		priority: z.number().int().min(0).max(99).optional(),
		rank: z.number().int().optional(),
		estimate: z.number().int().optional(),
		scores: z.record(z.string(), ScoreEntrySchema).optional(),
		moves: z
			.array(MoveEntrySchema)
			.optional()
			.describe("At most 3 metric moves; server pins baselines."),
		labels: z.array(z.string()).optional(),
		specRefs: z
			.array(z.string())
			.optional()
			.describe("Design links formatted as `knowledge:<atom-id>`."),
		assignees: z.array(SubjectRefSchema).optional(),
	}),
	work_item_update: z.looseObject({
		id,
		expectedRevision: z
			.number()
			.int()
			.min(0)
			.optional()
			.describe("Optional compare-and-set revision."),
		reason: z
			.string()
			.min(1)
			.describe("Why, at most 25 words. Stored in history."),
		cites: z
			.array(CiteRefSchema)
			.optional()
			.describe("At most 8 hub atoms governing this change."),
		set: z.looseObject({
			title: z.string().min(1).optional(),
			summary: z.string().optional(),
			outcome: z.string().optional(),
			status: WorkItemStatusEnum.optional(),
			priority: z.number().int().min(0).max(99).optional(),
			rank: z.number().int().optional(),
			estimate: z.number().int().optional(),
			scores: z.record(z.string(), ScoreEntrySchema).nullable().optional(),
			moves: z.array(MoveEntrySchema).optional(),
			labels: z.array(z.string()).optional(),
			specRefs: z.array(z.string()).optional(),
			externalRefs: z
				.array(
					z.looseObject({
						system: z.string(),
						kind: z.string(),
						url: z.string().optional(),
						title: z.string().optional(),
					}),
				)
				.optional(),
			branch: z.string().optional(),
			pr: z.string().optional(),
			reviewer: z.string().optional(),
			node: z.string().optional(),
			deployVerified: z.boolean().optional(),
			projectId: z.string().nullable().optional(),
			parentId: z.string().nullable().optional(),
			blockedBy: z.string().nullable().optional(),
		}),
	}),
	work_item_artifact_record: z.looseObject({
		id,
		kind: z.enum([
			"triage",
			"design_review",
			"implementation_review",
			"validation",
			"closeout",
		]),
		subject: z
			.string()
			.min(1)
			.describe(
				"`work:<itemId>` (triage/closeout), `knowledge:<contrib-id>@<head>` (design_review), `<PR URL>@<40-hex>` (implementation_review/validation), or `<origin>@<40-hex>` (story validation).",
			),
		verdict: z
			.string()
			.min(1)
			.describe(
				"triage: research|design; reviews: approve|request_changes; validation: pass|notes|fail; closeout: done.",
			),
		rows: z
			.array(ScorecardRowSchema)
			.optional()
			.describe("Required on validation artifacts."),
		note: z.string().min(1).optional().describe("One line, at most 240 chars."),
		body: z
			.string()
			.min(1)
			.optional()
			.describe("Full Markdown artifact body, at most 16,000 chars."),
		url: z
			.string()
			.min(1)
			.optional()
			.describe("Optional http(s) evidence link."),
	}),
	knowledge_contribution_list: z.object({
		state: z
			.enum(["open", "merged", "closed", "all"])
			.optional()
			.describe("Filter by inbox state (default: open)."),
		principalId: z
			.string()
			.min(1)
			.optional()
			.describe("Optional principal user id filter."),
		limit: limit.optional(),
	}),
	// Keep plain z.object (no .refine()/.transform()) so simple JSON Schema consumers work cleanly.
	knowledge_contribution_status: z.object({
		ids: z
			.array(z.string().min(1).max(512))
			.max(50)
			.optional()
			.describe(
				"Up to 50 bare contribution ids or /knowledge/{inbox|contributions}/{id} URLs/paths.",
			),
		includeOpen: z
			.boolean()
			.optional()
			.describe(
				"Include open inboxes on the hub (default false). Prefer false for fast tracked-list checks.",
			),
		checkMerge: z
			.boolean()
			.optional()
			.describe(
				"Check Dolt mergeability for open rows (default true). Runs sequentially via immutable cache.",
			),
	}),
	knowledge_contribution_read: z.object({
		id: id.describe("Contribution inbox id, e.g. `contrib-...`."),
		include: z
			.array(z.enum(["diff", "commits"]))
			.optional()
			.describe(
				"Optional envelope parts: `diff` (entry/citation diff + ToC parity) and/or `commits` (commit history).",
			),
	}),
	knowledge_contribution_create: z.looseObject({
		message: ContributionMessageSchema,
		edits: z
			.array(KnowledgeEditSchema)
			.min(1)
			.max(50)
			.describe(
				"1-50 edits: insert, update, patch, delete, cite, uncite. Every same-hub link in content needs a matching cite edge or existing edge.",
			),
		idempotencyKey: z
			.string()
			.min(8)
			.max(64)
			.optional()
			.describe("Client key (8-64 chars) for safe retries."),
	}),
	knowledge_contribution_commit: z.looseObject({
		id: id.describe("Open contribution inbox id to append to."),
		message: ContributionMessageSchema,
		edits: z
			.array(KnowledgeEditSchema)
			.min(1)
			.max(50)
			.describe("1-50 edits: insert, update, patch, delete, cite, uncite."),
	}),
	knowledge_contribution_close: z.looseObject({
		id: id.describe("Open contribution inbox id to close."),
		reason: z
			.string()
			.min(1)
			.max(512)
			.describe("Why the inbox is being closed (1-512 chars)."),
	}),
	knowledge_contribution_merge: z.looseObject({
		id: id.describe("Open contribution inbox id to merge into main."),
		confidencePct: z
			.number()
			.int()
			.min(30)
			.max(95)
			.optional()
			.describe("Optional reviewer confidence override (30-95)."),
	}),
} satisfies Record<NodeMcpToolName, z.ZodType<Record<string, unknown>>>;

/** Descriptions state when to call, key constraints, and which call comes next (agent-tool-calls). */
export const MCP_TOOL_DESCRIPTIONS: Readonly<Record<NodeMcpToolName, string>> =
	{
		node_whoami:
			"Who you are on this node: user id, kind, grants. Call first when a write is refused.",
		node_cognition_read:
			"Session cognition bundle: orientation, contract, goals, domains, markdown, and contractPresent (omits duplicate skillsIndex/governingIndex arrays). Call once at session start only when <agent-contract> was not already injected by a session hook; use knowledge_index or skill_list for index rows.",
		knowledge_index:
			"Route to knowledge: id, domain, entryType, useWhen (no bodies). Pass `domain` for fast lookup; avoid unscoped `q` across all domains. Then call knowledge_read(id).",
		knowledge_search:
			"BM25F ranked search across all domains (or pass `domain` / `entryTypes` to narrow). Prefer concise 2-6 term queries. Returns top hits (limit 1-20, default 8) with short snippets, hasMore, and up to 5 degree-normalized 1-hop citation neighbors (`related`). Then call knowledge_read(id).",
		knowledge_read:
			"One knowledge atom (accepts `id` or `knowledge:<atom-id>`) with its full body and first 5 depth-1 citations. Paginate further edges with knowledge_citations(id, cursor). Counts as a read.",
		knowledge_citations:
			"Paginate depth-1 citation edges (5 per page + nextCursor) for an atom id, `knowledge:<atom-id>`, or work-item id (e.g. `task.0307`). Empty or unknown IDs return `200 { links: [], nextCursor: null }` (never `404`); verify ids with knowledge_search(query) or knowledge_index(domain).",
		skill_list:
			"Every skill atom on this node: id, domain, useWhen. Then call skill_read(id).",
		skill_read:
			"One skill atom (accepts `id` or `knowledge:<atom-id>`) with its full body. Refuses an id that is not a skill.",
		work_item_list:
			"One page of work-item summaries with full filters. Pass `pageInfo.endCursor` (or `nextCursor`) as `cursor` for the next page.",
		work_item_read:
			"One work item in full. Pass `include` (links, artifacts, history) for extra envelope parts, or `artifact` for one full artifact body.",
		goal_list: "This node's active goals with their KPI readings.",
		work_item_create:
			"File a work item at `needs_triage`. Needs `work_item:transition`. Server allocates the id and pins metric baselines.",
		work_item_update:
			"Patch whitelisted fields on a work item (`reason` <=25 words required). Needs `work_item:transition`. Record the stage exit artifact before advancing status.",
		work_item_artifact_record:
			"Record a stage artifact (triage, review, validation, closeout) on a work item. Needs `work_item:transition`.",
		knowledge_contribution_list:
			"List knowledge contribution inboxes (default state: open). Filter by state, principalId, or limit. Then inspect one with knowledge_contribution_read(id, include).",
		knowledge_contribution_status:
			"Check open/merged/closed/not_found state and Dolt mergeability (clean/conflicted/changed/unavailable/skipped/not_applicable) for up to 50 knowledge contribution inboxes via POST /api/v1/knowledge/contributions/status. Accepts bare contribution ids or /knowledge/{inbox|contributions}/{id} URLs/paths in ids, plus optional includeOpen (default false; prefer false for fast tracked-list heartbeats, true sweeps open rows within a 20 s preview budget) and checkMerge (default true). Provide at least one id or set includeOpen: true. Read-only; runs merge previews sequentially for open rows only.",
		knowledge_contribution_read:
			"Read one knowledge contribution inbox. Pass include: ['diff', 'commits'] for entry/citation diff, ToC parity, and commit history.",
		knowledge_contribution_create:
			"Open a knowledge contribution inbox (branch only; never main). Needs `knowledge:contribute`. Pass `idempotencyKey` for safe retries. Then iterate with knowledge_contribution_commit or review with knowledge_contribution_read.",
		knowledge_contribution_commit:
			"Append a commit of 1-50 edits to an open knowledge contribution inbox. Needs `knowledge:contribute`. Then inspect with knowledge_contribution_read(id, ['diff', 'commits']).",
		knowledge_contribution_close:
			"Close an open knowledge contribution inbox with a reason. Service-gated: inbox owner or RBAC node admin (session or bearer).",
		knowledge_contribution_merge:
			"Merge an open knowledge contribution inbox into main. Service-gated: RBAC node admin only (session or bearer). Inspect diff and parity first with knowledge_contribution_read.",
	};

function query(
	params: Record<string, unknown>,
	keys: readonly string[],
): string {
	const search = new URLSearchParams();
	for (const key of keys) {
		const value = params[key];
		if (value === undefined || value === null) continue;
		search.set(key, Array.isArray(value) ? value.join(",") : String(value));
	}
	const text = search.toString();
	return text ? `?${text}` : "";
}

const segment = (value: unknown) => encodeURIComponent(String(value ?? ""));

const WORK_SUMMARY_QUERY_KEYS = [
	"types",
	"statuses",
	"text",
	"actor",
	"projectId",
	"projectIds",
	"rankMin",
	"rankMax",
	"node",
	"labels",
	"labelPrefix",
	"scored",
	"sortBy",
	"sortDirection",
	"limit",
	"cursor",
] as const;

/**
 * The node's existing same-origin GET route behind each route-backed read tool. One map, read by the browser provider (fetch) and by a host
 * that delegates a remote read to the same route handler, so both surfaces answer with the route's own auth, page contract and events.
 * `skill_list` and `skill_read` reuse the cognition and knowledge routes and narrow the answer to skills (`narrowToSkills`, `isSkillEntry`).
 */
export const MCP_READ_ROUTES = {
	node_whoami: () => "/api/v1/agent/me",
	node_cognition_read: () => "/api/v1/cognition",
	knowledge_index: (args: Record<string, unknown>) =>
		`/api/v1/knowledge/index${query(args, ["domain", "q", "limit"])}`,
	knowledge_read: (args: Record<string, unknown>) =>
		`/api/v1/knowledge/${segment(normalizeKnowledgeId(String(args.id ?? "")))}?include=links`,
	knowledge_citations: (args: Record<string, unknown>) =>
		`/api/v1/citations/${segment(normalizeKnowledgeId(String(args.id ?? "")))}${query(args, ["cursor"])}`,
	skill_list: () => "/api/v1/cognition",
	skill_read: (args: Record<string, unknown>) =>
		`/api/v1/knowledge/${segment(normalizeKnowledgeId(String(args.id ?? "")))}`,
	work_item_list: (args: Record<string, unknown>) =>
		`/api/v1/work/summaries${query(args, WORK_SUMMARY_QUERY_KEYS)}`,
	work_item_read: (args: Record<string, unknown>) =>
		`/api/v1/work/items/${segment(args.id)}${query(args, ["include", "artifact"])}`,
	goal_list: () => "/api/v1/metrics/goals?history=none",
	knowledge_contribution_list: (args: Record<string, unknown>) =>
		`/api/v1/knowledge/contributions${query(args, ["state", "principalId", "limit"])}`,
} as const satisfies Partial<
	Record<NodeMcpReadToolName, (args: Record<string, unknown>) => string>
>;

export type RouteBackedReadToolName = keyof typeof MCP_READ_ROUTES;

/** `skill_list`: the cognition bundle's governing index, narrowed to skill rows. Complete; never paged or cut. */
export function narrowToSkills(cognitionBody: unknown): { items: unknown[] } {
	const index = (cognitionBody as { governingIndex?: unknown } | null)
		?.governingIndex;
	const rows = Array.isArray(index) ? index : [];
	return {
		items: rows.filter(
			(row) => (row as { entryType?: unknown })?.entryType === "skill",
		),
	};
}

/** `skill_read`: true when a knowledge body is a skill atom. */
export function isSkillEntry(body: unknown): boolean {
	return (body as { entryType?: unknown } | null)?.entryType === "skill";
}
