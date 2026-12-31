// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/node-mcp`
 * Purpose: Server entry: the stateless Streamable HTTP MCP handler, the tool catalog, the event names and the host port types.
 * Scope: Server only. The browser imports `@cogni-dao/node-mcp/webmcp`, which never reaches this file.
 * Invariants: see `./server` and `./tools`.
 * Side-effects: none at import
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

export { NODE_MCP_EVENTS } from "./events";
export {
	attachDidYouMean,
	createKnowledgeSearchPort,
	KnowledgeSearchArgsSchema,
	type KnowledgeSearchPortDeps,
	type KnowledgeSearchRankedResultLike,
	type KnowledgeSearchRowLike,
	type KnowledgeSearchStoreLike,
	normalizeContributionAuthzError,
	OUTER_ONLY_MCP_HEADERS,
	stripOuterMcpHeaders,
} from "./knowledge-ports";
export { createNodeMcpHandler } from "./server";
export {
	COGNITION_EXCLUDED_FIELDS,
	CORE_MCP_READ_TOOL_NAMES,
	CORE_MCP_TOOL_NAMES,
	CORE_MCP_WRITE_TOOL_NAMES,
	hasAgentContract,
	isBannedMcpToolName,
	isSkillEntry,
	KNOWLEDGE_SEARCH_DEFAULT_LIMIT,
	MCP_BANNED_TOOL_PREFIXES,
	MCP_READ_ROUTES,
	MCP_SERVICE_GATED_WRITE_TOOLS,
	MCP_TOOL_ANNOTATIONS,
	MCP_TOOL_DESCRIPTIONS,
	MCP_TOOL_INPUT_SCHEMAS,
	MCP_TOOL_TITLES,
	MCP_WRITE_TOOL_AUTHORITY,
	type McpToolAnnotation,
	NODE_MCP_INSTRUCTIONS,
	type NodeMcpReadToolName,
	type NodeMcpToolName,
	type NodeMcpWriteToolName,
	narrowToSkills,
	normalizeKnowledgeId,
	projectCognitionEnvelope,
	type RouteBackedReadToolName,
	type ScopeGatedMcpWriteToolName,
	type ServiceGatedMcpWriteToolName,
	WEBMCP_TOOL_NAMES,
	type WebMcpToolName,
} from "./tools";
export type {
	NodeMcpAuthzDecision,
	NodeMcpCallContext,
	NodeMcpCaller,
	NodeMcpDeps,
	NodeMcpExtraTool,
	NodeMcpLogger,
	NodeMcpReadPort,
	NodeMcpRequestContext,
	NodeMcpToolResult,
	NodeMcpWritePort,
} from "./types";
