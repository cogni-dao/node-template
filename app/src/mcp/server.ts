// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@mcp/server`
 * Purpose: Bind `@cogni-dao/node-mcp` to this node: the agent-grants door, direct-caller attribution, the request logger and the public origin.
 * Scope: Node binding only. The read and write ports come from the `/api/v1/mcp` route (`_ports.ts`), which owns the delegation to existing routes and handlers.
 * Invariants:
 *   - SAME_AUTHORITY_PLANE: `authorizeRoute` is the container's `agentAuthority.authorizeRoute`, the one door every route and tool uses.
 *   - DIRECT_CALLER_ATTRIBUTION: `routeAttribution` from `@cogni-dao/work-items`; no requester, no run id.
 *   - ORIGIN_CHECK: `APP_BASE_URL` is the one origin accepted besides the request URL's own.
 * Side-effects: none at import; the returned handler does IO through the container and the ports.
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import { routeAttribution, type WriteAttribution } from "@cogni/work-items";
import {
  createNodeMcpHandler,
  type NodeMcpDeps,
  type NodeMcpRequestContext,
} from "@cogni-dao/node-mcp";
import { getContainer } from "@/bootstrap/container";
import { getNodeName } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import type { RequestContext } from "@/shared/observability";

export type NodeMcpPorts = Pick<NodeMcpDeps<WriteAttribution>, "reads" | "writes">;

/** One MCP request's handler over this node's ports. Cheap to build: per request, so ports can close over the request's session. */
export function createNodeMcpServer(
  ports: NodeMcpPorts,
  log: RequestContext["log"]
): (request: Request, context: NodeMcpRequestContext) => Promise<Response> {
  const env = serverEnv();
  return createNodeMcpHandler<WriteAttribution>({
    serverInfo: { name: `${getNodeName()}-mcp`, version: env.APP_BUILD_SHA ?? "dev" },
    ...ports,
    authorizeRoute: (input) => getContainer().agentAuthority.authorizeRoute(input),
    routeAttribution,
    log,
    allowedOrigins: env.APP_BASE_URL ? [env.APP_BASE_URL] : [],
  });
}
