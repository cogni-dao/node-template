// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/node-mcp/types`
 * Purpose: The host ports a node implements to serve MCP: who the caller is, the read and write handlers, the authority door and the logger.
 * Scope: Types only. The package owns the protocol, the allowlist and the write door; the node owns every handler and store.
 * Invariants:
 *   - A port answers with the HTTP status and body its existing route would answer. The package never truncates a body.
 *   - DIRECT_CALLER_ATTRIBUTION: the attribution a write port receives comes from `routeAttribution(caller.userId)`, never from a tool argument.
 * Side-effects: none
 * @public
 */

import type { z } from "zod";
import type {
	McpToolAnnotation,
	NodeMcpReadToolName,
	NodeMcpWriteToolName,
} from "./tools";

/** The verified caller of one MCP request. The route resolves it before the package runs. */
export interface NodeMcpCaller {
	readonly userId: string;
	readonly via: "bearer" | "session";
}

/** What a host port answers: the status and JSON body of the node's existing handler. */
export interface NodeMcpToolResult {
	readonly status: number;
	readonly body: unknown;
}

/** The agent-grants decision shape (`AuthzDecision`), narrowed to what the package reads. */
export type NodeMcpAuthzDecision =
	| { readonly decision: "allow" }
	| {
			readonly decision: "deny";
			readonly code: string;
			readonly reason?: string;
	  };

export interface NodeMcpLogger {
	info(fields: Record<string, unknown>, message?: string): void;
	warn(fields: Record<string, unknown>, message?: string): void;
}

/** One request's context for a port: the caller and the incoming request (for headers, signal and origin). */
export interface NodeMcpCallContext {
	readonly caller: NodeMcpCaller;
	readonly request: Request;
}

export type NodeMcpReadPort = (
	args: Record<string, unknown>,
	ctx: NodeMcpCallContext,
) => Promise<NodeMcpToolResult>;

export type NodeMcpWritePort<TAttribution> = (
	args: Record<string, unknown>,
	ctx: NodeMcpCallContext & { readonly attribution: TAttribution },
) => Promise<NodeMcpToolResult>;

/**
 * A node-specific tool beyond the core allowlist (P2 `mcpTools` slot). A banned or colliding name is refused at handler build.
 * A tool that writes names the agent-grants capability `authorizeRoute` decides; a read-only tool names none.
 */
export interface NodeMcpExtraTool<TAttribution = unknown> {
	readonly name: string;
	readonly title?: string;
	readonly description: string;
	readonly inputSchema: z.ZodType<Record<string, unknown>>;
	readonly annotations?: Partial<McpToolAnnotation>;
	/** Absent: read-only. Present: the capability id `authorizeRoute` decides before `run`. */
	readonly authority?: string;
	run(
		args: Record<string, unknown>,
		ctx: NodeMcpCallContext & { readonly attribution?: TAttribution },
	): Promise<NodeMcpToolResult>;
}

export interface NodeMcpDeps<TAttribution = unknown> {
	readonly serverInfo: { readonly name: string; readonly version: string };
	/** Override default server instructions returned from `initialize`. */
	readonly instructions?: string;
	/** Optional write-tool allowlist (narrows core writes and non-read-only extra tools; `?toolset=read` takes precedence). */
	readonly allowedWriteTools?: ReadonlySet<string> | readonly string[];
	readonly reads: Readonly<Record<NodeMcpReadToolName, NodeMcpReadPort>>;
	readonly writes: Readonly<
		Record<NodeMcpWriteToolName, NodeMcpWritePort<TAttribution>>
	>;
	/** SAME_AUTHORITY_PLANE: `agentAuthority.authorizeRoute`. Called once per scope-gated write tool call, before the write port. */
	authorizeRoute(input: {
		toolId: string;
		routeId: string;
		userId: string;
		via: "bearer" | "session";
	}): Promise<NodeMcpAuthzDecision>;
	/** DIRECT_CALLER_ATTRIBUTION: `routeAttribution` from `@cogni-dao/work-items`. */
	routeAttribution(callerUserId: string): TAttribution;
	readonly log: NodeMcpLogger;
	/** ORIGIN_CHECK: origins accepted besides the request URL's own (the node's public origin behind a proxy). */
	readonly allowedOrigins?: readonly string[];
	readonly extraTools?: readonly NodeMcpExtraTool<TAttribution>[];
}

/** One request's identity for the handler. */
export interface NodeMcpRequestContext {
	readonly caller: NodeMcpCaller;
	/** The request id the node logs with, so MCP events join the request envelope. */
	readonly reqId: string;
}
