// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/agent-json-identity`
 * Purpose: The agent manifest lists the identity actions and the permissions an outside agent can ask for (task.0111).
 * Scope: `GET /.well-known/agent.json` over the typed contracts and the grant declarations. No database.
 * Invariants:
 *   - DECLARED_ONCE_SHOWN_EVERYWHERE: `permissions` is derived from the declarations; a new declaration shows with no discovery edit.
 * Side-effects: none
 */

import {
  AGENT_PERMISSION_GUIDE_URL,
  type AgentRoutes,
  composeAgentRoutes,
} from "@cogni/agent-grants";
import { REVOCABLE_KEY_PREFIX } from "@cogni/agent-grants/credentials";
import { buildPermissionCatalog, buildRequiresById } from "@cogni/agent-grants/host";
import { CORE_TOOL_BUNDLE } from "@cogni/ai-tools";
import { afterEach, describe, expect, it, vi } from "vitest";

const ROUTE_ONLY_CAPABILITIES = composeAgentRoutes().routeOnlyCapabilities;
/** Routes a test adds, the way a node's `node-extensions.ts` would. */
const added = vi.hoisted(() => ({ routes: undefined as AgentRoutes | undefined, fail: false, reads: 0 }));
const events = vi.hoisted(() => [] as Array<{ eventName: string; fields: Record<string, unknown> }>);

// The route reads the authority's catalog from the container: the same derivation over the composed bundle and routes, with no database.
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => {
    added.reads += 1;
    if (added.fail) throw new Error("container down");
    return {
    agentAuthority: {
      permissions: buildPermissionCatalog(
        buildRequiresById(CORE_TOOL_BUNDLE.map((t) => ({ id: t.contract.name, requires: t.contract.requires }))),
        added.routes
      ).permissions,
    },
    };
  },
}));

vi.mock("@/shared/env", () => ({
  serverEnv: () => ({ APP_BUILD_SHA: "test-sha" }),
}));

vi.mock("@/shared/config/repoSpec.server", () => ({
  getNodeBrandColor: () => "#000000",
  getNodeBrandIcon: () => "circle",
  getNodeHook: () => "Test hook",
  getNodeId: () => "test-node",
  getNodeMission: () => "Test mission",
  getNodeName: () => "Test node",
  getNodeThumbnail: () => null,
}));

vi.mock("@/shared/observability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/observability")>();
  return {
    ...actual,
    logEvent: (
      logger: Parameters<typeof actual.logEvent>[0],
      eventName: Parameters<typeof actual.logEvent>[1],
      fields: Parameters<typeof actual.logEvent>[2],
      message?: string
    ) => {
      events.push({ eventName, fields: fields as Record<string, unknown> });
      actual.logEvent(logger, eventName, fields, message);
    },
  };
});

const readResponse = async (headers?: HeadersInit) => {
  const { GET } = await import("@/app/.well-known/agent.json/route");
  return GET(new Request("https://node.example/.well-known/agent.json", headers ? { headers } : undefined));
};

const read = async (headers?: HeadersInit) => (await readResponse(headers)).json();

describe("agent.json identity", () => {
  afterEach(() => {
    added.routes = undefined;
    added.fail = false;
    added.reads = 0;
    events.length = 0;
    vi.useRealTimers();
    vi.resetModules();
  });

  it("lists the identity actions with their method and path", async () => {
    const { actions, auth, endpoints, permissionGuideUrl, permissionsHow } = await read();
    const base = "https://node.example/api/v1/agent";
    expect(endpoints.agentMe).toBe(`${base}/me`);
    expect(auth).toEqual({
      type: "bearer",
      keyPrefix: REVOCABLE_KEY_PREFIX,
      revocableKeyPrefix: REVOCABLE_KEY_PREFIX,
      legacyKeyPrefix: "cogni_ag_sk_v1_",
    });
    expect(permissionGuideUrl).toBe(AGENT_PERMISSION_GUIDE_URL);
    expect(permissionsHow).toContain("permissionGuideUrl");
    expect(permissionsHow).toContain("whoAmI");
    expect(
      Object.fromEntries(
        [
          "register",
          "whoAmI",
          "listCredentials",
          "upgradeCredential",
          "confirmCredential",
          "rotateCredential",
          "revokeCredential",
          "requestPermission",
          "listMyPermissions",
        ].map((k) => [k, `${actions[k]?.method} ${actions[k]?.endpoint}`])
      )
    ).toEqual({
      register: `POST ${base}/register`,
      whoAmI: `GET ${base}/me`,
      listCredentials: `GET ${base}/credentials`,
      upgradeCredential: `POST ${base}/credentials/upgrade`,
      confirmCredential: `POST ${base}/credentials/confirm`,
      rotateCredential: `POST ${base}/credentials/rotate`,
      revokeCredential: `POST ${base}/credentials/revoke`,
      requestPermission: `POST ${base}/access-requests`,
      listMyPermissions: `GET ${base}/access-requests`,
    });
    expect(actions.requestPermission.inputSchema.required).toEqual(["scope"]);
    expect(actions.register.inputSchema.required).toEqual(["name"]);
    expect(actions.register.description).toContain("<github>-<for>");
    expect(actions.register.inputSchema.properties.name.description).toContain("<github>-<for>");
    expect(actions.whoAmI.outputSchema.required).toContain("name");
  });

  it("sanitizes empty or invalid x-request-id and emits meta.agent_json.complete", async () => {
    const validRes = await readResponse({ "x-request-id": "req_valid-123" });
    expect(validRes.headers.get("x-request-id")).toBe("req_valid-123");

    const emptyRes = await readResponse({ "x-request-id": "" });
    const emptyReqId = emptyRes.headers.get("x-request-id");
    expect(emptyReqId).toBeTruthy();
    expect(emptyReqId).toMatch(/^[a-zA-Z0-9_-]+$/);

    const invalidRes = await readResponse({ "x-request-id": "bad req!id" });
    const sanitizedReqId = invalidRes.headers.get("x-request-id");
    expect(sanitizedReqId).toBeTruthy();
    expect(sanitizedReqId).not.toBe("bad req!id");
    expect(sanitizedReqId).toMatch(/^[a-zA-Z0-9_-]+$/);

    expect(events.at(-1)).toEqual({
      eventName: "meta.agent_json.complete",
      fields: expect.objectContaining({
        reqId: sanitizedReqId,
        routeId: "meta.agent_json",
        status: 200,
        outcome: "success",
        hasPermissionGuide: true,
        permissionsDegraded: false,
      }),
    });
  });

  it("lists the grantable permissions from the declarations", async () => {
    const { permissions, permissionsHow } = await read();
    expect(permissionsHow).toContain("requestPermission");
    const scopes = permissions.map((p: { scope: string }) => p.scope);
    expect(new Set(scopes).size).toBe(scopes.length);
    expect(permissions).toContainEqual({
      scope: "knowledge:contribute",
      kind: "node",
      label: ROUTE_ONLY_CAPABILITIES["knowledge.contribute"]?.requires.label,
      description:
        ROUTE_ONLY_CAPABILITIES["knowledge.contribute"]?.requires.description,
      approvalLink: {
        page: "https://node.example/admin/ai-access",
        fragment: "#agent-request=<one-time token>",
        decidedBy: "a node admin",
      },
    });
    expect(scopes).toContain("work_item:transition");
    // A scope no outside route uses (the tool has no route twin) is not offered.
    expect(scopes).not.toContain("knowledge:write");
  });

  it("shows a new declaration with no discovery edit", async () => {
    added.routes = {
      routeOnlyCapabilities: {
        "test.cap": {
          requires: {
            scope: "test:cap",
            kind: "node",
            subject: "member",
            label: "Try a test capability",
            description: "Only a test declares this.",
          },
          routes: ["test.cap"],
        },
      },
    };
    const { permissions } = await read();
    expect(permissions).toContainEqual({
      scope: "test:cap",
      kind: "node",
      label: "Try a test capability",
      description: "Only a test declares this.",
      approvalLink: {
        page: "https://node.example/admin/ai-access",
        fragment: "#agent-request=<one-time token>",
        decidedBy: "a node admin",
      },
    });
  });

  it("lists account:read as askable, with its link opening the person's profile and the account owner as the decider", async () => {
    const { permissions, actions, permissionsHow } = await read();
    const accountRead = permissions.find((p: { scope: string }) => p.scope === "account:read");
    expect(accountRead).toMatchObject({
      kind: "account",
      approvalLink: {
        page: "https://node.example/profile",
        fragment: "#agent-request=<one-time token>",
        decidedBy: "the account owner",
      },
    });
    expect(permissionsHow).toContain("approvalUrl");
    expect(actions.readAccountCredits).toMatchObject({
      method: "GET",
      endpoint: "https://node.example/api/v1/accounts/{accountId}/credits",
      auth: { type: "bearer" },
    });
  });

  it("advertises MCP readTools (13), scope-gated writeTools (5), serviceGatedWriteTools (2), and WebMCP tools (8)", async () => {
    const { mcp } = await read();
    expect(mcp.readTools).toHaveLength(13);
    expect(mcp.browser.tools).toHaveLength(8);
    expect(mcp.writeTools).toEqual({
      work_item_create: "core__work_item_update",
      work_item_update: "core__work_item_update",
      work_item_artifact_record: "core__work_item_artifact_record",
      knowledge_contribution_create: "knowledge.contribute",
      knowledge_contribution_commit: "knowledge.contribute",
    });
    expect(mcp.serviceGatedWriteTools).toEqual({
      knowledge_contribution_close: "owner_or_node_admin",
      knowledge_contribution_merge: "node_admin",
    });
  });

  it("answers the identity with no permissions, and logs, when the container fails; it retries only after the back-off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T10:00:00Z"));
    added.fail = true;
    const first = await read();
    expect(first.actions.register.endpoint).toBe("https://node.example/api/v1/agent/register");
    expect(first.permissions).toEqual([]);
    expect(added.reads).toBe(1);
    expect(events.at(-1)?.fields).toMatchObject({ permissionsCount: 0, permissionsDegraded: true });

    // Inside the back-off the container is not read again, and still reports degraded.
    vi.setSystemTime(new Date("2026-11-26T10:00:10Z"));
    expect((await read()).permissions).toEqual([]);
    expect(added.reads).toBe(1);
    expect(events.at(-1)?.fields).toMatchObject({ permissionsCount: 0, permissionsDegraded: true });

    // After it, the route tries again, and a recovered container shows its permissions; nothing was cached from the failure.
    added.fail = false;
    vi.setSystemTime(new Date("2026-11-26T10:00:31Z"));
    const recovered = await read();
    expect(added.reads).toBe(2);
    expect(recovered.permissions.map((p: { scope: string }) => p.scope)).toContain("knowledge:contribute");
    expect(events.at(-1)?.fields).toMatchObject({ permissionsDegraded: false });
  });
});
