// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/langgraph-graphs`
 * Purpose: Barrel export for LangGraph graph definitions and runtime utilities.
 * Scope: Re-exports public types. All @langchain/* code lives here (per NO_LANGCHAIN_IN_SRC). Does not contain implementation logic.
 * Invariants:
 *   - SINGLE_SOURCE_OF_TRUTH: These are the canonical LangGraph definitions
 *   - NO_LANGCHAIN_IN_SRC: Only this package imports @langchain/*
 *   - PACKAGES_NO_SRC_IMPORTS: Never import from src/
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/graph-execution-invariants
 * @public
 */

// Re-export catalog (single source of truth for graph definitions)
export {
	type CatalogEntry,
	DEFAULT_LANGGRAPH_GRAPH_ID,
	GRAPH_REPORT_CLOSE,
	GRAPH_REPORT_OPEN,
	type GraphReportDecl,
	graphReportDelta,
	graphReportLogFields,
	LANGGRAPH_CATALOG,
	LANGGRAPH_GRAPH_IDS,
	LANGGRAPH_PROVIDER_ID,
	type LangGraphCatalog,
	type LangGraphCatalogKeys,
	type LangGraphGraphId,
	NODE_AI_PRINCIPAL,
	NODE_LANGGRAPH_CATALOG,
	NODE_LANGGRAPH_GRAPH_IDS,
	PRIORITIZER_PRINCIPAL,
} from "./catalog";
// Re-export swarm identity core and catalog alignment checklist validator
export {
	assertCatalogAlignment,
	type CatalogAlignmentFinding,
	type CatalogAlignmentResult,
	validateCatalogEntryAlignment,
} from "./graphs/alignment-checklist";
// Re-export shared host-owned prompt helpers so sandbox CLI executors reuse LangGraph prompts verbatim.
export {
	COGNI_SYSTEM_PROMPT,
	composeCogniPrompt,
	hostClockPrompt,
	SWARM_IDENTITY_CORE,
} from "./graphs/cogni/prompts";

// Re-export inproc runner (all LangChain logic contained in package)
export { createInProcGraphRunner } from "./inproc/runner";

// Re-export inproc types for provider to use
export type {
	CompletionFn,
	CompletionResult,
	CreateGraphFn,
	GraphResult,
	InProcGraphRequest,
	InProcRunnerOptions,
	Message,
	ToolExecFn,
	ToolExecResult,
} from "./inproc/types";

// Re-export runtime types (interfaces only, not implementations)
export type { MakeLangChainToolOptions } from "./runtime/index";
export type { McpServerConfig, McpServersConfig } from "./runtime/mcp/index";
// Re-export MCP client utilities + tool source
export {
	loadMcpTools,
	McpToolSource,
	parseMcpConfigFromEnv,
} from "./runtime/mcp/index";
