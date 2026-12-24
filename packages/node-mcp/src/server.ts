// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/node-mcp/server`
 * Purpose: `createNodeMcpHandler`: one stateless Streamable HTTP MCP request in, one `Response` out, over the node's own handlers.
 * Scope: Protocol (the official SDK), the allowlist, the Origin check, the per-call write door and the two log events. Never a store or a route.
 * Invariants:
 *   - STATELESS_CONTAINERS: a fresh `McpServer` and `WebStandardStreamableHTTPServerTransport` per request (`sessionIdGenerator: undefined`, JSON responses).
 *   - MCP_EXPLICIT_ALLOWLIST: only `CORE_MCP_TOOL_NAMES` plus non-banned, non-colliding extra tools are registered.
 *   - SAME_AUTHORITY_PLANE: a write tool calls `authorizeRoute({ toolId, routeId: "mcp.<tool>", userId, via })` and runs its port only on allow.
 *   - DIRECT_CALLER_ATTRIBUTION: a write port gets `routeAttribution(caller.userId)`; no requester, no run id.
 *   - ORIGIN_CHECK: a present `Origin` must equal the request origin or an allowed origin, else 403 before the protocol runs.
 *   - NO_SECRETS_IN_LOGS: events carry ids, names, outcomes and durations only.
 * Side-effects: IO (calls the host ports; emits log lines through the injected logger)
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { NODE_MCP_EVENTS } from "./events";
import {
  CORE_MCP_READ_TOOL_NAMES,
  CORE_MCP_TOOL_NAMES,
  CORE_MCP_WRITE_TOOL_NAMES,
  isBannedMcpToolName,
  MCP_TOOL_DESCRIPTIONS,
  MCP_TOOL_INPUT_SCHEMAS,
  MCP_WRITE_TOOL_AUTHORITY,
} from "./tools";
import type { NodeMcpCallContext, NodeMcpDeps, NodeMcpRequestContext, NodeMcpToolResult } from "./types";

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toToolResult({ status, body }: NodeMcpToolResult): ToolResult {
  const ok = status >= 200 && status < 300;
  const payload = ok ? body : { status, ...(isPlainObject(body) ? body : { error: body ?? "error" }) };
  return {
    content: [{ type: "text", text: JSON.stringify(payload ?? null) }],
    ...(isPlainObject(payload) ? { structuredContent: payload } : {}),
    ...(ok ? {} : { isError: true }),
  };
}

function errorCodeOf(result: NodeMcpToolResult): string | undefined {
  if (result.status < 400) return undefined;
  const body = result.body;
  if (isPlainObject(body)) {
    for (const key of ["code", "errorCode", "error"] as const) {
      if (typeof body[key] === "string") return body[key] as string;
    }
  }
  return `http_${result.status}`;
}

function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function jsonRpcError(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function methodOf(body: unknown): string {
  if (Array.isArray(body)) return "batch";
  if (isPlainObject(body) && typeof body.method === "string") return body.method;
  return "unknown";
}

/** Build the per-node MCP handler once; call it once per HTTP request. Refuses a banned or colliding extra tool at build time. */
export function createNodeMcpHandler<TAttribution>(
  deps: NodeMcpDeps<TAttribution>
): (request: Request, context: NodeMcpRequestContext) => Promise<Response> {
  const coreNames = new Set<string>(CORE_MCP_TOOL_NAMES);
  for (const tool of deps.extraTools ?? []) {
    if (isBannedMcpToolName(tool.name)) throw new Error(`MCP_EXPLICIT_ALLOWLIST: extra tool "${tool.name}" is banned`);
    if (coreNames.has(tool.name)) throw new Error(`MCP_EXPLICIT_ALLOWLIST: extra tool "${tool.name}" collides with a core tool`);
    coreNames.add(tool.name);
  }
  const allowedOrigins = new Set((deps.allowedOrigins ?? []).map(originOf).filter((o): o is string => o !== null));

  return async (request, { caller, reqId }) => {
    const startedAt = performance.now();
    const logRequest = (method: string, status: number, outcome: string) =>
      deps.log.info(
        {
          event: NODE_MCP_EVENTS.MCP_REQUEST,
          reqId,
          method,
          outcome,
          status,
          durationMs: Math.round(performance.now() - startedAt),
          callerVia: caller.via,
        },
        NODE_MCP_EVENTS.MCP_REQUEST
      );

    const origin = request.headers.get("origin");
    if (origin !== null) {
      const requestOrigin = originOf(request.url);
      const given = originOf(origin);
      if (given === null || (given !== requestOrigin && !allowedOrigins.has(given))) {
        logRequest("unknown", 403, "origin_denied");
        return jsonRpcError(403, -32000, "Forbidden: Origin not allowed");
      }
    }

    let parsedBody: unknown;
    if (request.method === "POST") {
      try {
        parsedBody = JSON.parse(await request.text());
      } catch {
        logRequest("unknown", 400, "parse_error");
        return jsonRpcError(400, -32700, "Parse error: Invalid JSON");
      }
    }
    const method = methodOf(parsedBody);
    const callContext: NodeMcpCallContext = { caller, request };

    const runTool = async (
      tool: string,
      authority: string | undefined,
      run: (attribution: TAttribution) => Promise<NodeMcpToolResult>
    ): Promise<ToolResult> => {
      const toolStartedAt = performance.now();
      const logTool = (outcome: string, status: number, errorCode?: string) =>
        (outcome === "success" ? deps.log.info : deps.log.warn).call(
          deps.log,
          {
            event: NODE_MCP_EVENTS.MCP_TOOL_CALL,
            reqId,
            tool,
            outcome,
            status,
            durationMs: Math.round(performance.now() - toolStartedAt),
            callerVia: caller.via,
            ...(errorCode ? { errorCode } : {}),
          },
          NODE_MCP_EVENTS.MCP_TOOL_CALL
        );
      try {
        if (authority !== undefined) {
          const decision = await deps.authorizeRoute({
            toolId: authority,
            routeId: `mcp.${tool}`,
            userId: caller.userId,
            via: caller.via,
          });
          if (decision.decision === "deny") {
            const unavailable = decision.code === "authz_unavailable";
            const status = unavailable ? 503 : 403;
            logTool("denied", status, decision.code);
            return toToolResult({
              status,
              body: {
                error: decision.code,
                code: decision.code,
                retryable: unavailable,
                action: unavailable
                  ? "Retry shortly; the grant store did not answer."
                  : `Ask an admin for the scope this tool needs (POST /api/v1/agent/access-requests), then retry. Check your grants with node_whoami.`,
              },
            });
          }
        }
        const result = await run(deps.routeAttribution(caller.userId));
        const errorCode = errorCodeOf(result);
        logTool(errorCode ? "error" : "success", result.status, errorCode);
        return toToolResult(result);
      } catch {
        logTool("error", 500, "internal_error");
        return toToolResult({ status: 500, body: { error: "internal_error", retryable: true } });
      }
    };

    const server = new McpServer(deps.serverInfo, { capabilities: { tools: {} } });
    for (const name of CORE_MCP_READ_TOOL_NAMES) {
      server.registerTool(
        name,
        {
          description: MCP_TOOL_DESCRIPTIONS[name],
          inputSchema: MCP_TOOL_INPUT_SCHEMAS[name],
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async (args: Record<string, unknown>) => runTool(name, undefined, () => deps.reads[name](args, callContext))
      );
    }
    for (const name of CORE_MCP_WRITE_TOOL_NAMES) {
      server.registerTool(
        name,
        {
          description: MCP_TOOL_DESCRIPTIONS[name],
          inputSchema: MCP_TOOL_INPUT_SCHEMAS[name],
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        async (args: Record<string, unknown>) =>
          runTool(name, MCP_WRITE_TOOL_AUTHORITY[name], (attribution) =>
            deps.writes[name](args, { ...callContext, attribution })
          )
      );
    }
    for (const tool of deps.extraTools ?? []) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: { readOnlyHint: tool.authority === undefined, openWorldHint: false },
        },
        async (args: Record<string, unknown>) => runTool(tool.name, tool.authority, () => tool.run(args, callContext))
      );
    }

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request, { parsedBody });
      logRequest(method, response.status, response.status < 400 ? "success" : "error");
      return response;
    } catch {
      logRequest(method, 500, "error");
      return jsonRpcError(500, -32603, "Internal error");
    } finally {
      await server.close().catch(() => undefined);
    }
  };
}
