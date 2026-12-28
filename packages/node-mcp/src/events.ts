// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/node-mcp/events`
 * Purpose: The three log event names the MCP server emits. A node spreads them into its own event registry.
 * Scope: Constants only.
 * Invariants: NO_SECRETS_IN_LOGS: events carry reqId, method/tool/routeId, outcome, status, counts, booleans, durationMs and callerVia; never a token, cookie, query text or body.
 * Side-effects: none
 * @public
 */

export const NODE_MCP_EVENTS = {
	/** One per HTTP request to the MCP route. Fields: reqId, method, outcome, status, durationMs, callerVia. */
	MCP_REQUEST: "mcp.request",
	/** One per tool call. Fields: reqId, tool, outcome, status, durationMs, callerVia, errorCode on failure. */
	MCP_TOOL_CALL: "mcp.tool_call",
	/** One per executed 200 knowledge_search call (zero query text). Fields: reqId, routeId, domainScoped, resultCount, zeroResults, durationMs. */
	KNOWLEDGE_SEARCH: "knowledge.search",
} as const;
