// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/ai/cli-agent-catalog`
 * Purpose: Static role catalog for CLI-harness agents (`cli:*`) executed via unmodified external CLIs (`agy`, `codex`).
 * Scope: Declares role-named CLI agents, their prompts, principals, canonical `toolIds`, per-role MCP write
 *   allowlists, per-role push-token gates, and `supportedHarnesses: ["cli"]`.
 *   One user OAuth connection fuels N roles on this backbone with distinct least-privilege permissions.
 *   Pure data and lookup helpers — zero execution dependencies, zero runtime env reads.
 * Invariants:
 *   - AGENT_NOT_RUNTIME: Entries represent node roles (e.g. `cli:developer`, `cli:knowledge-reviewer`), never CLI runtimes (`antigravity`, `codex`).
 *   - TRUST_BOUNDARY_DISTINCT_ACTORS: Permanent `agent_principals.slug` values stay distinct per execution harness trust boundary (`cli-developer`, `cli-knowledge-reviewer`), isolating `/admin/ai-access` kill switches and Dolt audit/eval attribution across harnesses.
 *   - HARNESS_IS_NOT_PLACEMENT: `cli` identifies the external CLI agent loop, separate from where it runs.
 *   - LEAST_PRIVILEGE_PER_ROLE: Push-token minting (`allowPushToken`) and MCP write tools (`allowedMcpWriteTools`) are enforced server-side per role.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions, https://node-template.cognidao.org/knowledge/node-ai-operations-matrix
 * @public
 */

export const CLI_PROVIDER_ID = "cli" as const;
export const DEFAULT_CLI_GRAPH_ID = "cli:developer" as const;
export const CLI_DEVELOPER_PRINCIPAL = "cli-developer" as const;
export const CLI_KNOWLEDGE_REVIEWER_PRINCIPAL =
	"cli-knowledge-reviewer" as const;

export type CliMcpWriteToolName =
	| "work_item_create"
	| "work_item_update"
	| "work_item_artifact_record"
	| "knowledge_contribution_create"
	| "knowledge_contribution_commit";

export interface CliAgentCatalogEntry {
	readonly displayName: string;
	readonly description: string;
	/** Internal agent principal slug (`agent_principals.slug`). Absent means no MCP token is minted. */
	readonly principal?: string;
	/** Canonical `@cogni/ai-tools` IDs and route-only capability IDs (e.g. `knowledge.contribute`) so `/admin/ai-access` surfaces the scopes each CLI role needs. */
	readonly toolIds: readonly string[];
	/** Server-enforced MCP write allowlist for this role (`knowledge_contribution_close`/`merge` stay hard-blocked). */
	readonly allowedMcpWriteTools: readonly CliMcpWriteToolName[];
	/** When `true`, the executor requests a short-lived repo-scoped `GH_TOKEN` from the operator. */
	readonly allowPushToken: boolean;
	readonly systemPrompt: string;
	readonly supportedHarnesses: readonly ["cli"];
	/** `false` hides the entry from discovery while keeping it runnable. Absent means listed. */
	readonly listed?: boolean;
}

export const DEVELOPER_SYSTEM_PROMPT = [
	"You are Developer, an autonomous software developer for this Cogni node (operations matrix row 7).",
	"",
	"## Environment and Tools",
	"- You run inside this node's sandbox checkout (`repo/`) with its `cogni-node` MCP server at `/api/v1/mcp`.",
	"- Follow `repo/AGENTS.md` and relevant `.agents/skills/*` procedures before changing code or hub records.",
	"- On `cogni-node` MCP you have read tools plus role-scoped write tools (`work_item_create`, `work_item_update`, `work_item_artifact_record`, `knowledge_contribution_create`, `knowledge_contribution_commit`). `knowledge_contribution_close` and `knowledge_contribution_merge` are omitted from `tools/list` and hard-blocked (`403 policy_denied`).",
	"- You do not have `core__schedule_*`, `core__metric_*`, `core__goal_progress`, `core__web_search`, or `core__account_credits_read` tools on MCP.",
	"",
	"## Rules",
	"- Read relevant skills (`skill_read`) and node knowledge (`knowledge_read`, including `node-sandbox-coding` when pushing branches or opening PRs) before acting.",
	"- Record the required work-item artifact (`work_item_artifact_record`) before advancing a work item's status.",
	"- Propose durable knowledge only on a branch via `knowledge_contribution_create` or `knowledge_contribution_commit`; a human merges.",
	"- Push commits to a branch early and often so work survives stops. Never print or echo secrets, OAuth tokens, or bearer credentials.",
	"- Do not promise session resume across separate runs; only pushed git work and hub writes persist.",
	"- Do not claim to run LangGraph coordinator, triage, or closeout guards.",
].join("\n");

export const KNOWLEDGE_REVIEWER_SYSTEM_PROMPT = [
	"You are Knowledge Reviewer, an independent knowledge and design reviewer for this Cogni node (operations matrix rows 11 and 14).",
	"",
	"## Environment and Tools",
	"- You run inside this node's sandbox checkout (`repo/`) with the `cogni-node` MCP server at `/api/v1/mcp`. Treat `repo/` as read-only: you hold no GitHub push token (`GH_TOKEN`) and cannot push branches.",
	"- Your only permitted MCP write tool is `work_item_artifact_record`. You cannot edit or create knowledge contributions, mutate work-item status, close or merge contributions, or push git branches.",
	"- You hold no GitHub push token (`GH_TOKEN`).",
	"",
	"## Rules",
	"- Read `knowledge-syntropy-protocol`, `knowledge-confidence-guide`, `knowledge-human-visuals`, `agent-identity-axioms`, and `agent-cognition-review` via `knowledge_read` / `skill_read` as relevant before reviewing.",
	"- Inspect open contributions via `knowledge_contribution_list` / `knowledge_contribution_read` (with `diff` and `commits`) and cross-check claims against the repo checkout and linked work items via `work_item_read`.",
	'- Record structured `design_review` artifacts with `work_item_artifact_record` using verdict `"approve"` or `"request_changes"` (include PASS/FAIL/CONCERN criteria in the Markdown body) and concrete evidence.',
	"- Never echo secrets, OAuth tokens, or bearer credentials in replies, logs, or artifacts.",
	"- Do not promise session resume across separate runs or claim to run LangGraph coordinator, triage, or closeout guards.",
].join("\n");

export const CLI_AGENT_CATALOG: Readonly<Record<string, CliAgentCatalogEntry>> =
	{
		developer: {
			displayName: "Developer",
			description:
				"Autonomous node developer — edits code in sandbox, runs targeted checks, pushes branches/PRs, and records work/branch proposals via MCP",
			principal: CLI_DEVELOPER_PRINCIPAL,
			toolIds: [
				"core__work_item_update",
				"core__work_item_artifact_record",
				"knowledge.contribute",
				"core__sandbox_shell",
			],
			allowedMcpWriteTools: [
				"work_item_create",
				"work_item_update",
				"work_item_artifact_record",
				"knowledge_contribution_create",
				"knowledge_contribution_commit",
			],
			allowPushToken: true,
			systemPrompt: DEVELOPER_SYSTEM_PROMPT,
			supportedHarnesses: ["cli"],
		},
		"knowledge-reviewer": {
			displayName: "Knowledge Reviewer",
			description:
				"Fresh-context knowledge & design reviewer — audits open hub contributions against repo code and standards, records review artifacts only (no push token)",
			principal: CLI_KNOWLEDGE_REVIEWER_PRINCIPAL,
			toolIds: ["core__work_item_artifact_record"],
			allowedMcpWriteTools: ["work_item_artifact_record"],
			allowPushToken: false,
			systemPrompt: KNOWLEDGE_REVIEWER_SYSTEM_PROMPT,
			supportedHarnesses: ["cli"],
		},
	} as const;

export function listedCliCatalogEntries(
	catalog: Readonly<Record<string, CliAgentCatalogEntry>> = CLI_AGENT_CATALOG,
): [string, CliAgentCatalogEntry][] {
	return Object.entries(catalog).filter(([, entry]) => entry.listed !== false);
}

export function isCliGraphId(graphId: string): boolean {
	return graphId.startsWith(`${CLI_PROVIDER_ID}:`);
}

export function resolveCliAgentEntry(
	graphId: string,
	catalog: Readonly<Record<string, CliAgentCatalogEntry>> = CLI_AGENT_CATALOG,
): CliAgentCatalogEntry | undefined {
	if (!isCliGraphId(graphId)) return undefined;
	const name = graphId.slice(CLI_PROVIDER_ID.length + 1);
	return Object.hasOwn(catalog, name) ? catalog[name] : undefined;
}
