# node-mcp

Published `@cogni-dao/node-mcp` (independent version, tag `node-mcp-v*`, outside the release train) owns how a Cogni node speaks MCP: one stateless Streamable HTTP server for remote harnesses and one read-only W3C WebMCP provider for open browser tabs. Design: [node-mcp-design](https://node-template.cognidao.org/knowledge/node-mcp-design).

Public surface:
- `.` (server): `createNodeMcpHandler(deps)`, shared host-port helpers (`createKnowledgeSearchPort`, `KnowledgeSearchArgsSchema`, `attachDidYouMean`, `normalizeContributionAuthzError`, `stripOuterMcpHeaders`, `OUTER_ONLY_MCP_HEADERS`), `NODE_MCP_INSTRUCTIONS`, `COGNITION_EXCLUDED_FIELDS`, `projectCognitionEnvelope`, catalog (`CORE_MCP_TOOL_NAMES`, `CORE_MCP_READ_TOOL_NAMES`, `CORE_MCP_WRITE_TOOL_NAMES`, `WEBMCP_TOOL_NAMES`, `MCP_WRITE_TOOL_AUTHORITY`, `MCP_SERVICE_GATED_WRITE_TOOLS`, `MCP_READ_ROUTES`, `MCP_TOOL_INPUT_SCHEMAS`, `MCP_TOOL_DESCRIPTIONS`, `MCP_TOOL_TITLES`, `MCP_TOOL_ANNOTATIONS`), `NODE_MCP_EVENTS`, and host port types (`NodeMcpDeps`, `NodeMcpCaller`, `NodeMcpExtraTool`, ...).
- `./webmcp` (client): `registerNodeWebMcpTools()`, `NodeWebMcpProvider`.

Rules (a published contract; changing any is a version bump):
- MCP_EXPLICIT_ALLOWLIST: only the catalog's tools; a banned or colliding extra tool throws at build. Extra tools are sorted deterministically.
- SAME_AUTHORITY_PLANE: each scope-gated write tool calls the host's `authorizeRoute({ toolId, routeId: "mcp.<tool>", userId, via })` and runs its port only on allow. Service-gated writes (`MCP_SERVICE_GATED_WRITE_TOOLS`: `knowledge_contribution_close`, `knowledge_contribution_merge`) enforce owner-or-admin / `ONE_ADMIN_CHECK` inside the owning service for sessions and bearers alike. Deny is a tool error (`policy_denied` / `authz_denied` 403, `authz_unavailable` 503 retryable).
- DIRECT_CALLER_ATTRIBUTION: a write port receives `routeAttribution(caller.userId)`.
- STATELESS_CONTAINERS: a fresh `McpServer` + `WebStandardStreamableHTTPServerTransport` (`sessionIdGenerator: undefined`, `enableJsonResponse: true`) per request. JSON-only `Accept: application/json` requests are normalized in JSON mode.
- STABLE_CONTEXT_ENVELOPE: `initialize` returns `NODE_MCP_INSTRUCTIONS`; `projectCognitionEnvelope` drops only `COGNITION_EXCLUDED_FIELDS`; `>=400` errors normalize additively (`status`, slug `code`, `error`, `retryable`, `action`).
- ORIGIN_CHECK: a present `Origin` must match the request origin or `allowedOrigins`, else 403.
- BOUNDED_MCP_READS: no page cap or body cut here (except `knowledge_search` host port caps `1..20`); a port answers with its owning handler's status and body.
- NO_SECRETS_IN_LOGS: `mcp.tool_call` logs bounded slug `errorCode` (`^[a-z0-9_.-]{1,64}$`), never free-text errors; `knowledge.search` emits `{ reqId, routeId, domainScoped, resultCount, zeroResults, durationMs }` only (zero query text).
- Surface counts: 13 remote reads (incl. `knowledge_citations`), 7 remote writes (20 total), 8 browser WebMCP reads.
- CLIENT_BUNDLE_ZERO_SERVER_SDK: `./webmcp` imports only react, zod and the catalog; strips `$schema` from JSON Schema. The build splits the two entries.

Leaf package: no app, logger, DB or framework imports beyond the MCP SDK and zod (react only in `./webmcp`). Dev-only parity tests (`tests/node-mcp.test.ts`) check unit falsifiers 1–11 against real workspace contracts.
