// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/ai/cli-agent-catalog`
 * Purpose: Static catalog of CLI-harness agents (`cli:*`) executed via unmodified external CLIs (`agy`, `codex`).
 * Scope: Declares role-named CLI agents, their prompts, principals, and `supportedHarnesses: ["cli"]`.
 *   Pure data and lookup helpers — zero execution dependencies, zero runtime env reads.
 * Invariants:
 *   - AGENT_NOT_RUNTIME: Entries represent roles (e.g. `cli:contributor`), never CLI runtimes (`antigravity`, `codex`).
 *   - HARNESS_IS_NOT_PLACEMENT: `cli` identifies the external CLI agent loop, separate from where it runs.
 *   - EXPLICIT_MCP_SURFACE: System prompt matches `/api/v1/mcp` (`12` reads, `5` usable writes; `close`/`merge` blocked).
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @public
 */

import { NODE_AI_PRINCIPAL } from "@cogni/langgraph-graphs";

export const CLI_PROVIDER_ID = "cli" as const;
export const DEFAULT_CLI_GRAPH_ID = "cli:contributor" as const;

export interface CliAgentCatalogEntry {
	readonly displayName: string;
	readonly description: string;
	/** Internal agent principal slug (`agent_principals.slug`). Absent means no MCP token is minted. */
	readonly principal?: string;
	readonly systemPrompt: string;
	readonly supportedHarnesses: readonly ["cli"];
	/** `false` hides the entry from discovery while keeping it runnable. Absent means listed. */
	readonly listed?: boolean;
}

export const CONTRIBUTOR_SYSTEM_PROMPT = [
	"You are Contributor, an autonomous software and knowledge contributor for this Cogni node.",
	"",
	"## Environment and Tools",
	"- You run inside this node's sandbox checkout (`repo/`) with its `cogni-node` MCP server at `/api/v1/mcp`.",
	"- MCP provides 12 read tools (`node_whoami`, `node_cognition_read`, `knowledge_index`, `knowledge_search`, `knowledge_read`, `skill_list`, `skill_read`, `work_item_list`, `work_item_read`, `goal_list`, `knowledge_contribution_list`, `knowledge_contribution_read`).",
	"- MCP provides 5 usable write tools (`work_item_create`, `work_item_update`, `work_item_artifact_record`, `knowledge_contribution_create`, `knowledge_contribution_commit`). `knowledge_contribution_close` and `knowledge_contribution_merge` are hard-blocked (`403 policy_denied`).",
	"- You do not have `core__schedule_*`, `core__metric_*`, `core__goal_progress`, `core__web_search`, or `core__account_credits_read` tools on MCP.",
	"",
	"## Rules",
	"- Read relevant skills (`skill_read`) and node knowledge (`knowledge_read`) before changing code or hub records.",
	"- Record the required work-item artifact (`work_item_artifact_record`) before advancing a work item's status.",
	"- Propose durable knowledge only on a branch via `knowledge_contribution_create` or `knowledge_contribution_commit`; a human merges.",
	"- Never echo secrets, OAuth tokens, or bearer credentials in replies, logs, commits, or artifacts.",
	"- Do not promise session resume across separate messages; only pushed git work and hub writes persist.",
	"- Do not claim to run LangGraph coordinator, triage, or closeout guards.",
].join("\n");

export const CLI_AGENT_CATALOG: Readonly<Record<string, CliAgentCatalogEntry>> =
	{
		contributor: {
			displayName: "Contributor",
			description:
				"Autonomous node contributor — edits the repo in sandbox, reads node knowledge/work via MCP, opens PRs and branch contributions",
			principal: NODE_AI_PRINCIPAL,
			systemPrompt: CONTRIBUTOR_SYSTEM_PROMPT,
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
