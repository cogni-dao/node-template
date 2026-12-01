// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/langgraph-graphs/tests/catalog-duties`
 * Purpose: The node operator learns recurring duties from catalog data, never from a duty named in its prompt.
 */

import { describe, expect, it } from "vitest";
import { NODE_LANGGRAPH_CATALOG } from "../src/catalog";
import {
  COORDINATOR_PROMPT,
  renderGraphCard,
} from "../src/graphs/coordinator/prompts";
import { catalogWorkflowGuidanceOf, type CatalogEntry } from "../src/catalog";

describe("catalog duties", () => {
  it("lists each duty with its purpose, instruction and schedulability in the operator prompt", () => {
    const prompt = NODE_LANGGRAPH_CATALOG.cogni.systemPrompt;
    const listed = JSON.parse(prompt.slice(prompt.indexOf("[")));
    const triage = listed.find((w: { id: string }) => w.id === "langgraph:work-prioritizer");
    const closeout = listed.find((w: { id: string }) => w.id === "langgraph:work-closeout");
    expect(triage.duty.purpose).toBe("node-work-triage");
    expect(triage.duty.instruction).toContain("work-item-triage");
    expect(triage.schedulable).toBe(true);
    expect(closeout.duty.purpose).toBe("node-work-closeout");
    expect(closeout.schedulable).toBe(false);
  });

  it("names no specific duty in the operator prompt itself", () => {
    expect(COORDINATOR_PROMPT).not.toContain("node-work-triage");
    expect(COORDINATOR_PROMPT).not.toContain("langgraph:work-prioritizer");
  });

  it("lets only entries with use lines be scheduled", () => {
    const guided = catalogWorkflowGuidanceOf(NODE_LANGGRAPH_CATALOG).map((w) => w.graphId);
    expect(guided).toContain("langgraph:work-prioritizer");
    expect(guided).not.toContain("langgraph:work-closeout");
    expect(NODE_LANGGRAPH_CATALOG["work-closeout"]).not.toHaveProperty("use");
    expect(NODE_LANGGRAPH_CATALOG).not.toHaveProperty("work-prioritizer.guidanceId");
  });
});

describe("graph cards render from the catalog entry", () => {
  const entries = Object.entries(NODE_LANGGRAPH_CATALOG) as [string, CatalogEntry][];

  it("reads principal, tool ids, duty and use lines from the entry, not from hand-written text", () => {
    const entry: CatalogEntry = {
      ...NODE_LANGGRAPH_CATALOG["work-prioritizer"],
      principal: "probe-principal",
      toolIds: ["probe__tool_a", "probe__tool_b"],
      use: ["probe use line"],
      doNotUse: ["probe do-not-use line"],
    };
    const card = renderGraphCard("langgraph:probe", entry);
    expect(card).toContain("`probe-principal`");
    expect(card).toContain("`probe__tool_a`, `probe__tool_b`");
    expect(card).toContain("probe use line");
    expect(card).toContain("probe do-not-use line");
    expect(card).toContain(entry.duty?.purpose);
    // Nothing from the prioritizer's real entry survives a swap of its data.
    expect(card).not.toContain(NODE_LANGGRAPH_CATALOG["work-prioritizer"].principal);
    for (const id of NODE_LANGGRAPH_CATALOG["work-prioritizer"].toolIds)
      expect(card).not.toContain(id);
  });

  it("states each real entry's principal and every tool id exactly as the catalog holds them", () => {
    for (const [id, entry] of entries) {
      if (!entry.use?.length) continue;
      const card = renderGraphCard(`langgraph:${id}`, entry);
      if (entry.principal) expect(card).toContain(`\`${entry.principal}\``);
      for (const toolId of entry.toolIds) expect(card).toContain(`\`${toolId}\``);
    }
  });

  it("keeps every entry that has duty and use lines under 9 KB", () => {
    const carded = entries.filter(([, entry]) => entry.duty && entry.use?.length);
    expect(carded.length).toBeGreaterThan(0);
    for (const [id, entry] of carded)
      expect(Buffer.byteLength(renderGraphCard(`langgraph:${id}`, entry))).toBeLessThan(9 * 1024);
  });
});
