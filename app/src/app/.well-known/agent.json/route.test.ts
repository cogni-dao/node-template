// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";

vi.mock("@/shared/env", () => ({
  serverEnv: () => ({ APP_BUILD_SHA: "test-sha" }),
}));

vi.mock("@/shared/config/repoSpec.server", () => ({
  getNodeBrandColor: () => "#000000",
  getNodeBrandIcon: () => "circle",
  getNodeHook: () => "Test hook",
  getNodeId: () => "00000000-0000-4000-8000-000000000000",
  getNodeMission: () => "Test mission",
  getNodeName: () => "Test node",
  getNodeThumbnail: () => null,
}));

describe("GET /.well-known/agent.json", () => {
  it("publishes node-relative work-item write actions from typed contracts", async () => {
    const { GET } = await import("./route");
    const response = await GET(
      new Request("http://0.0.0.0:3000/.well-known/agent.json", {
        headers: {
          "x-forwarded-host": "node.example",
          "x-forwarded-proto": "https",
        },
      })
    );
    const body = await response.json();

    expect(body.workMergeReadinessContract).toBe("work.merge-readiness.v1");
    expect(body.endpoints.openapi).toBe("https://node.example/openapi.json");
    expect(body.endpoints.workItems).toBe(
      "https://node.example/api/v1/work/items"
    );
    expect(body.endpoints.workItemMergeReadiness).toBe(
      "https://node.example/api/v1/work/items/{id}/merge-readiness"
    );
    expect(body.endpoints.knowledgeContributionMergeCheck).toBe(
      "https://node.example/api/v1/knowledge/contributions/{id}/merge-check"
    );
    expect(body.endpoints.knowledgeContributionStatus).toBe(
      "https://node.example/api/v1/knowledge/contributions/status"
    );
    expect(body.actions.createWorkItem).toMatchObject({
      method: "POST",
      endpoint: "https://node.example/api/v1/work/items",
      auth: { type: "bearer" },
      inputSchema: { type: "object", required: ["type", "title"] },
    });
    expect(
      body.actions.createWorkItem.inputSchema.properties.type.enum
    ).toEqual(["task", "bug", "story", "spike", "subtask"]);
    expect(body.actions.listWorkItems.method).toBe("GET");
    expect(body.actions.getWorkItem.method).toBe("GET");
    expect(body.actions.updateWorkItem).toMatchObject({
      method: "PATCH",
      endpoint: "https://node.example/api/v1/work/items/{id}",
      auth: { type: "bearer" },
    });
    expect(body.actions.updateWorkItem.inputSchema.properties).toHaveProperty(
      "set"
    );
    // task.0086: the reason is required and cites are offered.
    expect(body.actions.updateWorkItem.inputSchema.required).toContain("reason");
    expect(body.actions.updateWorkItem.inputSchema.properties).toHaveProperty(
      "cites"
    );
    // Hard delete is retired (HTTP 410); discovery does not advertise it.
    expect(body.actions.deleteWorkItem).toBeUndefined();
    expect(body.actions.claimWorkItem).toMatchObject({
      method: "POST",
      endpoint: "https://node.example/api/v1/work/items/{id}/claims",
      auth: { type: "bearer" },
    });
    expect(body.actions.heartbeatWorkItem.method).toBe("POST");
    expect(body.actions.releaseWorkItem.method).toBe("DELETE");
    expect(body.actions.getWorkItemCoordination.method).toBe("GET");
  });

  it("advertises the MCP endpoint, its tool allowlist and the browser WebMCP subset (task.0289)", async () => {
    const { GET } = await import("./route");
    const response = await GET(
      new Request("http://0.0.0.0:3000/.well-known/agent.json", {
        headers: { "x-forwarded-host": "node.example", "x-forwarded-proto": "https" },
      })
    );
    const body = await response.json();

    expect(body.endpoints.mcp).toBe("https://node.example/api/v1/mcp");
    expect(body.mcp).toMatchObject({
      endpoint: "https://node.example/api/v1/mcp",
      transport: "streamable-http",
      stateless: true,
      auth: { type: "bearer" },
    });
    expect(body.mcp.readTools).toHaveLength(14);
    expect(body.mcp.readTools).toContain("knowledge_contribution_status");
    expect(body.mcp.writeTools).toEqual({
      work_item_create: "core__work_item_update",
      work_item_update: "core__work_item_update",
      work_item_artifact_record: "core__work_item_artifact_record",
      knowledge_contribution_create: "knowledge.contribute",
      knowledge_contribution_commit: "knowledge.contribute",
    });
    expect(body.mcp.serviceGatedWriteTools).toEqual({
      knowledge_contribution_close: "owner_or_node_admin",
      knowledge_contribution_merge: "node_admin",
    });
    expect(body.mcp.browser.tools).toHaveLength(8);
    // MCP_EXPLICIT_ALLOWLIST: nothing banned is advertised.
    expect(JSON.stringify(body.mcp)).not.toMatch(/core__(sandbox_shell|repo_|web_search|knowledge_write|vcs_|schedule_manage|account_credits_read)/);
  });
});
