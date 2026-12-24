// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/node-mcp/tests/node-mcp`
 * Purpose: The design's unit falsifiers 1–7 (node-mcp-design §6) against the real SDK transport, fake host ports and the real agent-grants route maps.
 * Scope: Package only. No network, no store.
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { composeAgentRoutes, DEFERRED_WRITE_ROUTES } from "@cogni/agent-grants";
import { describe, expect, it, vi } from "vitest";
import {
  CORE_MCP_READ_TOOL_NAMES,
  CORE_MCP_TOOL_NAMES,
  CORE_MCP_WRITE_TOOL_NAMES,
  createNodeMcpHandler,
  MCP_WRITE_TOOL_AUTHORITY,
  NODE_MCP_EVENTS,
  type NodeMcpAuthzDecision,
  type NodeMcpDeps,
  type NodeMcpToolResult,
  WEBMCP_TOOL_NAMES,
} from "../src/index";
import { type ModelContextLike, registerNodeWebMcpTools, type WebMcpTool } from "../src/webmcp";

const BANNED = [
  "core__sandbox_shell",
  "core__repo_open",
  "core__web_search",
  "core__knowledge_write",
  "core__vcs_merge_pr",
  "core__schedule_manage",
  "core__account_credits_read",
];

type Attribution = { actorUserId: string; requester: null; runId: null };

function harness(decision: NodeMcpAuthzDecision = { decision: "allow" }) {
  const ok = (body: unknown): Promise<NodeMcpToolResult> => Promise.resolve({ status: 200, body });
  const reads = Object.fromEntries(CORE_MCP_READ_TOOL_NAMES.map((n) => [n, vi.fn(() => ok({ tool: n }))])) as unknown as NodeMcpDeps<Attribution>["reads"];
  const writes = Object.fromEntries(
    CORE_MCP_WRITE_TOOL_NAMES.map((n) => [n, vi.fn(() => Promise.resolve({ status: 201, body: { wrote: n } }))])
  ) as unknown as NodeMcpDeps<Attribution>["writes"];
  const authorizeRoute = vi.fn(async () => decision);
  const routeAttribution = vi.fn((actorUserId: string): Attribution => ({ actorUserId, requester: null, runId: null }));
  const log = { info: vi.fn(), warn: vi.fn() };
  const handler = createNodeMcpHandler<Attribution>({
    serverInfo: { name: "test-node", version: "0.0.0" },
    reads,
    writes,
    authorizeRoute,
    routeAttribution,
    log,
    allowedOrigins: ["https://node.example"],
  });
  return { handler, reads, writes, authorizeRoute, routeAttribution, log };
}

const caller = { userId: "user-1", via: "bearer" as const };

async function rpc(
  handler: ReturnType<typeof harness>["handler"],
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {}
) {
  const request = new Request("https://node.internal/api/v1/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const response = await handler(request, { caller, reqId: "req-1" });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const callTool = (h: ReturnType<typeof harness>["handler"], name: string, args: Record<string, unknown> = {}) =>
  rpc(h, "tools/call", { name, arguments: args });

describe("falsifier 1: initialize + tools/list expose the allowlist only", () => {
  it("initializes statelessly and lists exactly the 14 core tools, none banned", async () => {
    const { handler } = harness();
    const init = await rpc(handler, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe("test-node");

    const listed = await rpc(handler, "tools/list");
    const names: string[] = listed.body.result.tools.map((t: { name: string }) => t.name);
    expect(names.sort()).toEqual([...CORE_MCP_TOOL_NAMES].sort());
    for (const banned of BANNED) expect(names.some((n) => n.startsWith(banned))).toBe(false);
    const readOnly = listed.body.result.tools.filter((t: { annotations?: { readOnlyHint?: boolean } }) => t.annotations?.readOnlyHint);
    expect(readOnly.map((t: { name: string }) => t.name).sort()).toEqual([...CORE_MCP_READ_TOOL_NAMES].sort());
  });

  it("refuses a banned or colliding extra tool at build time", () => {
    const base = harness();
    const deps = (name: string) => ({
      serverInfo: { name: "x", version: "0" },
      reads: base.reads,
      writes: base.writes,
      authorizeRoute: base.authorizeRoute,
      routeAttribution: base.routeAttribution,
      log: base.log,
      extraTools: [{ name, description: "x", inputSchema: undefined as never, run: async () => ({ status: 200, body: {} }) }],
    });
    expect(() => createNodeMcpHandler(deps("core__sandbox_shell"))).toThrow(/banned/);
    expect(() => createNodeMcpHandler(deps("knowledge_read"))).toThrow(/collides/);
  });
});

describe("falsifier 2: reads delegate to the host's bounded handlers", () => {
  it("passes args through untouched and returns the handler body whole", async () => {
    const { handler, reads, authorizeRoute, log } = harness();
    const res = await callTool(handler, "work_item_list", { statuses: ["needs_implement"], limit: 5 });
    expect(reads.work_item_list).toHaveBeenCalledWith({ statuses: ["needs_implement"], limit: 5 }, expect.objectContaining({ caller }));
    expect(JSON.parse(res.body.result.content[0].text)).toEqual({ tool: "work_item_list" });
    expect(authorizeRoute).not.toHaveBeenCalled();
    const toolEvent = log.info.mock.calls.find(([f]) => f.event === NODE_MCP_EVENTS.MCP_TOOL_CALL)?.[0];
    expect(toolEvent).toMatchObject({ tool: "work_item_list", outcome: "success", status: 200, callerVia: "bearer", reqId: "req-1" });
  });

  it("knowledge_read goes to the host's read port (the counted read) with the id", async () => {
    const { handler, reads } = harness();
    await callTool(handler, "knowledge_read", { id: "node-mcp-design" });
    expect(reads.knowledge_read).toHaveBeenCalledTimes(1);
    expect(reads.knowledge_read).toHaveBeenCalledWith({ id: "node-mcp-design" }, expect.anything());
  });

  it("a host refusal (e.g. limit above the owner's maximum) comes back as a tool error with the owner's body", async () => {
    const { handler, reads } = harness();
    vi.mocked(reads.work_item_list).mockResolvedValueOnce({ status: 400, body: { error: "invalid query", issues: [{ path: ["limit"] }] } });
    const res = await callTool(handler, "work_item_list", { limit: 1000 });
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.structuredContent).toMatchObject({ status: 400, error: "invalid query" });
  });
});

describe("falsifier 3: an ungranted caller is refused before any store", () => {
  it("policy_denied from authorizeRoute; the write port never runs", async () => {
    const { handler, writes, authorizeRoute, log } = harness({ decision: "deny", code: "policy_denied", reason: "no_role" });
    const res = await callTool(handler, "work_item_update", { id: "task.1", reason: "x", set: { status: "done" } });
    expect(authorizeRoute).toHaveBeenCalledWith({
      toolId: "core__work_item_update",
      routeId: "mcp.work_item_update",
      userId: "user-1",
      via: "bearer",
    });
    expect(writes.work_item_update).not.toHaveBeenCalled();
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.structuredContent).toMatchObject({ status: 403, code: "policy_denied", retryable: false });
    expect(log.warn.mock.calls.find(([f]) => f.event === NODE_MCP_EVENTS.MCP_TOOL_CALL)?.[0]).toMatchObject({ outcome: "denied", errorCode: "policy_denied" });
  });

  it("a grant-store outage is a retryable 503, never an allow", async () => {
    const { handler, writes } = harness({ decision: "deny", code: "authz_unavailable" });
    const res = await callTool(handler, "knowledge_contribution_create", { message: "m" });
    expect(writes.knowledge_contribution_create).not.toHaveBeenCalled();
    expect(res.body.result.structuredContent).toMatchObject({ status: 503, retryable: true });
  });
});

describe("falsifier 4: a granted caller writes as itself", () => {
  it.each(CORE_MCP_WRITE_TOOL_NAMES)("%s: routeAttribution(caller.userId), no requester or run", async (name) => {
    const { handler, writes, routeAttribution, authorizeRoute } = harness();
    const res = await callTool(handler, name, {
      id: "task.1",
      reason: "r",
      kind: "validation",
      subject: "s",
      type: "task",
      title: "t",
      message: "m",
      actorUserId: "someone-else",
    });
    expect(authorizeRoute).toHaveBeenCalledWith(expect.objectContaining({ toolId: MCP_WRITE_TOOL_AUTHORITY[name], routeId: `mcp.${name}` }));
    expect(routeAttribution).toHaveBeenCalledWith("user-1");
    expect(writes[name]).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ attribution: { actorUserId: "user-1", requester: null, runId: null } })
    );
    expect(res.body.result.isError).toBeUndefined();
  });
});

describe("falsifier 5: a mismatched Origin is 403", () => {
  it("refuses a foreign origin and logs origin_denied", async () => {
    const { handler, log } = harness();
    const res = await rpc(handler, "tools/list", {}, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(log.info.mock.calls.find(([f]) => f.event === NODE_MCP_EVENTS.MCP_REQUEST)?.[0]).toMatchObject({ outcome: "origin_denied", status: 403 });
  });

  it("accepts the request's own origin and a configured public origin", async () => {
    const { handler } = harness();
    expect((await rpc(handler, "tools/list", {}, { origin: "https://node.internal" })).status).toBe(200);
    expect((await rpc(handler, "tools/list", {}, { origin: "https://node.example" })).status).toBe(200);
  });
});

describe("falsifier 6: WebMCP registers 7 read tools, fetches same-origin, unregisters cleanly", () => {
  it("registers, executes through same-origin GET, and unregisters on cleanup", async () => {
    const registered = new Map<string, WebMcpTool>();
    const signals: AbortSignal[] = [];
    const modelContext: ModelContextLike = {
      registerTool(tool, options) {
        registered.set(tool.name, tool);
        if (options?.signal) {
          signals.push(options.signal);
          options.signal.addEventListener("abort", () => registered.delete(tool.name));
        }
        return Promise.resolve();
      },
    };
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
    const cleanup = registerNodeWebMcpTools({ modelContext, fetch: fetcher as unknown as typeof fetch });

    expect([...registered.keys()].sort()).toEqual([...WEBMCP_TOOL_NAMES].sort());
    for (const tool of registered.values()) expect(tool.annotations.readOnlyHint).toBe(true);

    await registered.get("work_item_list")?.execute({ statuses: ["needs_merge"], limit: 3 });
    expect(fetcher).toHaveBeenCalledWith("/api/v1/work/summaries?statuses=needs_merge&limit=3", expect.objectContaining({ method: "GET", credentials: "same-origin" }));

    cleanup();
    expect(registered.size).toBe(0);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it("narrows skill_list to skill rows and surfaces an HTTP failure as an error", async () => {
    const registered = new Map<string, WebMcpTool>();
    const modelContext: ModelContextLike = { registerTool: (tool) => void registered.set(tool.name, tool) };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ governingIndex: [{ id: "a", entryType: "skill" }, { id: "b", entryType: "guide" }] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "not_found" }), { status: 404 }));
    registerNodeWebMcpTools({ modelContext, fetch: fetcher as unknown as typeof fetch });
    expect(await registered.get("skill_list")?.execute({})).toEqual({ items: [{ id: "a", entryType: "skill" }] });
    await expect(registered.get("knowledge_read")?.execute({ id: "missing" })).rejects.toThrow(/HTTP 404/);
  });

  it("no-ops when the browser has no modelContext", () => {
    expect(() => registerNodeWebMcpTools()()).not.toThrow();
  });

  it("the browser entry imports no server SDK and no Node built-in", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/webmcp.tsx", import.meta.url)), "utf8");
    const tools = readFileSync(fileURLToPath(new URL("../src/tools.ts", import.meta.url)), "utf8");
    const specifiers = [source, tools].flatMap((text) => [...text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((m) => m[1]));
    expect(new Set(specifiers)).toEqual(new Set(["react", "zod", "./tools"]));
  });
});

describe("falsifier 7: every write tool rides an existing door", () => {
  const routes = composeAgentRoutes();
  it.each(CORE_MCP_WRITE_TOOL_NAMES)("%s resolves to a requires and to no deferred route", (name) => {
    const authority = MCP_WRITE_TOOL_AUTHORITY[name];
    const twin = routes.sameDoorRoutes[authority];
    const capability = routes.routeOnlyCapabilities[authority];
    expect(Boolean(twin?.scope) || Boolean(capability?.requires.scope), authority).toBe(true);
    expect(authority in routes.noRouteTwin).toBe(false);
    const doorRoutes = [...(twin?.routes ?? []), ...(capability?.routes ?? [])];
    expect(doorRoutes.length).toBeGreaterThan(0);
    for (const route of [...doorRoutes, `mcp.${name}`]) expect(route in DEFERRED_WRITE_ROUTES, route).toBe(false);
  });
});
