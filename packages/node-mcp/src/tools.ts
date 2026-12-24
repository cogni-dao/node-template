// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/node-mcp/tools`
 * Purpose: The one tool catalog both MCP surfaces read: names, descriptions, input schemas, the write tools' authority ids and the browser subset.
 * Scope: Pure declarations. Imports zod only, so the browser entry can share it (CLIENT_BUNDLE_ZERO_SERVER_SDK).
 * Invariants:
 *   - MCP_EXPLICIT_ALLOWLIST: a tool exists on either surface only when it is named here. Banned prefixes are refused for extra tools too.
 *   - One owner per limit: no schema here caps a page. The host's own contract rejects a limit above its maximum (BOUNDED_MCP_READS).
 *   - SAME_AUTHORITY_PLANE: every write tool names the agent-grants capability id its `authorizeRoute` decides.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import { z } from "zod";

/** Remote read tools (10). */
export const CORE_MCP_READ_TOOL_NAMES = [
  "node_whoami",
  "node_cognition_read",
  "knowledge_index",
  "knowledge_search",
  "knowledge_read",
  "skill_list",
  "skill_read",
  "work_item_list",
  "work_item_read",
  "goal_list",
] as const;

/** Remote write tools (4). Each runs `authorizeRoute` before its store. */
export const CORE_MCP_WRITE_TOOL_NAMES = [
  "work_item_create",
  "work_item_update",
  "work_item_artifact_record",
  "knowledge_contribution_create",
] as const;

/** Every remote tool, reads first. */
export const CORE_MCP_TOOL_NAMES = [...CORE_MCP_READ_TOOL_NAMES, ...CORE_MCP_WRITE_TOOL_NAMES] as const;

/** Browser WebMCP read tools (7), a subset of the remote reads. */
export const WEBMCP_TOOL_NAMES = [
  "node_whoami",
  "knowledge_index",
  "knowledge_read",
  "skill_list",
  "work_item_list",
  "work_item_read",
  "goal_list",
] as const;

export type NodeMcpReadToolName = (typeof CORE_MCP_READ_TOOL_NAMES)[number];
export type NodeMcpWriteToolName = (typeof CORE_MCP_WRITE_TOOL_NAMES)[number];
export type NodeMcpToolName = (typeof CORE_MCP_TOOL_NAMES)[number];
export type WebMcpToolName = (typeof WEBMCP_TOOL_NAMES)[number];

/** SAME_AUTHORITY_PLANE: the agent-grants capability each write tool's `authorizeRoute` decides (a tool id or a route-only capability). */
export const MCP_WRITE_TOOL_AUTHORITY: Readonly<Record<NodeMcpWriteToolName, string>> = {
  work_item_create: "core__work_item_update",
  work_item_update: "core__work_item_update",
  work_item_artifact_record: "core__work_item_artifact_record",
  knowledge_contribution_create: "knowledge.contribute",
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
  return MCP_BANNED_TOOL_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix));
}

const id = z.string().min(1).describe("Exact id, e.g. `knowledge-syntropy-protocol` or `task.0289`.");
const limit = z.number().int().positive().describe("Page size. The node rejects a value above its own maximum.");
const list = z.array(z.string().min(1));

/** Input schemas (zod objects; the SDK publishes them as JSON Schema). Write schemas are loose: the node's own contract validates the body. */
export const MCP_TOOL_INPUT_SCHEMAS = {
  node_whoami: z.object({}),
  node_cognition_read: z.object({}),
  knowledge_index: z.object({
    domain: z.string().min(1).optional().describe("One domain. Absent: every domain."),
    q: z.string().min(1).optional().describe("Case-insensitive substring of an atom's `useWhen`."),
    limit: limit.optional(),
  }),
  knowledge_search: z.object({
    domain: z.string().min(1).describe("Domain to search. List domains with `knowledge_index`."),
    query: z.string().min(1).describe("Case-insensitive text matched against title and body."),
    limit: limit.optional(),
  }),
  knowledge_read: z.object({ id }),
  skill_list: z.object({}),
  skill_read: z.object({ id }),
  work_item_list: z.object({
    types: list.optional().describe("Any of: task, bug, story, spike, subtask."),
    statuses: list.optional().describe("Any of the work-status-ladder statuses, e.g. needs_implement."),
    text: z.string().optional(),
    labels: list.optional(),
    sortBy: z.string().optional().describe("e.g. rankScore, updatedAt."),
    sortDirection: z.enum(["asc", "desc"]).optional(),
    limit: limit.optional(),
    cursor: z.string().optional().describe("`pageInfo.nextCursor` from the previous page."),
  }),
  work_item_read: z.object({ id }),
  goal_list: z.object({}),
  work_item_create: z.looseObject({
    type: z.enum(["task", "bug", "story", "spike", "subtask"]),
    title: z.string().min(1),
  }),
  work_item_update: z.looseObject({
    id,
    reason: z.string().min(1).describe("Why, at most 25 words. Stored in history."),
    set: z.record(z.string(), z.unknown()).optional().describe("Whitelisted fields, e.g. { status }."),
  }),
  work_item_artifact_record: z.looseObject({
    id,
    kind: z.string().min(1).describe("e.g. design_review, implementation_review, validation."),
    subject: z.string().min(1),
  }),
  knowledge_contribution_create: z.looseObject({
    message: z.string().min(1),
    edits: z.array(z.record(z.string(), z.unknown())).optional(),
    idempotencyKey: z.string().optional(),
  }),
} satisfies Record<NodeMcpToolName, z.ZodType<Record<string, unknown>>>;

/** Descriptions state when to call and which call comes next (agent-tool-calls). */
export const MCP_TOOL_DESCRIPTIONS: Readonly<Record<NodeMcpToolName, string>> = {
  node_whoami: "Who you are on this node: user id, kind, grants. Call first when a write is refused.",
  node_cognition_read: "This node's session cognition bundle: orientation, agent contract, goals, domains, governing index. Read once at session start.",
  knowledge_index: "Route to knowledge: id, domain, entryType and useWhen for each atom, no bodies. Then call knowledge_read with an id.",
  knowledge_search: "Text search over one domain's titles and bodies. Returns ids, no bodies. Then call knowledge_read.",
  knowledge_read: "One knowledge atom with its full body and depth-1 citations. Counts as a read.",
  skill_list: "Every skill atom on this node: id, domain, useWhen. Then call skill_read with an id.",
  skill_read: "One skill atom with its full body. Refuses an id that is not a skill.",
  work_item_list: "One page of work-item summaries. Pass pageInfo.nextCursor as cursor for the next page.",
  work_item_read: "One work item in full.",
  goal_list: "This node's active goals with their KPI readings.",
  work_item_create: "File a work item. Needs work_item:transition. The server allocates the id.",
  work_item_update: "Patch a work item's whitelisted fields; reason required. Needs work_item:transition. A status move needs its stage's exit artifact.",
  work_item_artifact_record: "Record a stage artifact (review verdict, validation) on a work item. Needs work_item:transition.",
  knowledge_contribution_create: "Open a knowledge contribution inbox (a branch; never main). Needs knowledge:contribute. A human merges.",
};

function query(params: Record<string, unknown>, keys: readonly string[]): string {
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

/**
 * The node's existing same-origin GET route behind each route-backed read tool. One map, read by the browser provider (fetch) and by a host
 * that delegates a remote read to the same route handler, so both surfaces answer with the route's own auth, page contract and events.
 * `skill_list` and `skill_read` reuse the cognition and knowledge routes and narrow the answer to skills (`narrowToSkills`, `isSkillEntry`).
 */
export const MCP_READ_ROUTES = {
  node_whoami: () => "/api/v1/agent/me",
  node_cognition_read: () => "/api/v1/cognition",
  knowledge_index: (args: Record<string, unknown>) => `/api/v1/knowledge/index${query(args, ["domain", "q", "limit"])}`,
  knowledge_read: (args: Record<string, unknown>) => `/api/v1/knowledge/${segment(args.id)}?include=links`,
  skill_list: () => "/api/v1/cognition",
  skill_read: (args: Record<string, unknown>) => `/api/v1/knowledge/${segment(args.id)}`,
  work_item_list: (args: Record<string, unknown>) =>
    `/api/v1/work/summaries${query(args, ["types", "statuses", "text", "labels", "sortBy", "sortDirection", "limit", "cursor"])}`,
  work_item_read: (args: Record<string, unknown>) => `/api/v1/work/items/${segment(args.id)}`,
  goal_list: () => "/api/v1/metrics/goals?history=none",
} as const satisfies Partial<Record<NodeMcpReadToolName, (args: Record<string, unknown>) => string>>;

export type RouteBackedReadToolName = keyof typeof MCP_READ_ROUTES;

/** `skill_list`: the cognition bundle's governing index, narrowed to skill rows. Complete; never paged or cut. */
export function narrowToSkills(cognitionBody: unknown): { items: unknown[] } {
  const index = (cognitionBody as { governingIndex?: unknown } | null)?.governingIndex;
  const rows = Array.isArray(index) ? index : [];
  return { items: rows.filter((row) => (row as { entryType?: unknown })?.entryType === "skill") };
}

/** `skill_read`: true when a knowledge body is a skill atom. */
export function isSkillEntry(body: unknown): boolean {
  return (body as { entryType?: unknown } | null)?.entryType === "skill";
}
