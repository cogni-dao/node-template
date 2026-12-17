// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/ai-tools/tests/knowledge-read`
 * Purpose: core__knowledge_read reads the atom a work item's design ref names (story.0069). On candidate an agent passed
 *   `knowledge:agent-human-boundary` straight from specRefs and got totalFound 0.
 * Scope: Tool implementation over a fake capability. Does not touch a store or the network.
 * Invariants: SPEC_REF_READS_ITS_ATOM.
 * Side-effects: none
 * Links: src/tools/knowledge-read.ts
 * @internal
 */

import { describe, expect, it } from "vitest";

import type { KnowledgeCapability, KnowledgeEntry } from "../src/capabilities/knowledge";
import { createKnowledgeReadImplementation } from "../src/tools/knowledge-read";

const unused = () => {
  throw new Error("not used");
};
const atom: KnowledgeEntry = {
  id: "agent-human-boundary",
  domain: "build-agents",
  entityId: null,
  entryType: "design",
  evaluateAt: null,
  resolutionStrategy: null,
  createdAt: null,
  title: "Human-help and agent-readiness boundaries",
  content: "body",
  confidencePct: null,
  sourceType: "agent",
  sourceRef: null,
  tags: null,
};

describe("core__knowledge_read", () => {
  it("SPEC_REF_READS_ITS_ATOM: a knowledge:<id> ref and the bare id read the same atom", async () => {
    const asked: string[] = [];
    const capability: KnowledgeCapability = {
      get: async (id: string) => {
        asked.push(id);
        return id === atom.id ? atom : null;
      },
      search: unused,
      list: unused,
      write: unused,
    };
    const read = createKnowledgeReadImplementation({ knowledgeCapability: capability });
    for (const id of ["knowledge:agent-human-boundary", "agent-human-boundary"]) {
      const out = await read.execute({ id });
      expect(out.totalFound, id).toBe(1);
      expect(out.entries[0]?.title).toBe(atom.title);
    }
    expect(asked).toEqual(["agent-human-boundary", "agent-human-boundary"]);
  });
});

describe("core__knowledge_read local includeLinks (task.0268)", () => {
  it("returns depth-1 links on includeLinks=true, degrades cleanly on error/missing getLinks, and aborts links on 404", async () => {
    const {
      KnowledgeReadInputSchema,
      KnowledgeReadLocalInputSchema,
      createKnowledgeReadImplementation,
    } = await import("../src/tools/knowledge-read");
    const { UNAVAILABLE_KNOWLEDGE_LINKS } = await import("@cogni-dao/knowledge-store/contracts");

    const baseRow = {
      id: "entry-1",
      domain: "meta",
      entityId: null,
      title: "Entry One",
      content: "body",
      entryType: "finding",
      confidencePct: 80,
      sourceType: "human",
      sourceRef: null,
      tags: null,
      evaluateAt: null,
      resolutionStrategy: null,
      createdAt: null,
    };

    const happyLinks = { items: [], nextCursor: "c1" };
    let abortedOnMissing = false;
    const toolHappy = createKnowledgeReadImplementation({
      nodePublicOrigin: "https://hub.example.org",
      knowledgeCapability: {
        search: async () => [],
        list: async () => [],
        get: async (id) => (id === "missing" ? null : { ...baseRow, id }),
        getLinks: async (id, signal) => {
          if (id === "missing") {
            return await new Promise((_res, rej) => {
              signal?.addEventListener("abort", () => {
                abortedOnMissing = true;
                rej(new Error("aborted"));
              });
            });
          }
          if (id === "broken") throw new Error("boom");
          return happyLinks;
        },
        write: async () => baseRow,
        update: async () => baseRow,
        listDomains: async () => [],
        registerDomain: async () => {
          throw new Error("unused");
        },
        cite: async () => {
          throw new Error("unused");
        },
        listActiveGoals: async () => [],
      },
    });

    const got = await toolHappy.execute(
      { id: "knowledge:entry-1", includeLinks: true },
      undefined as never
    );
    expect(got.entries[0]?.links).toEqual(happyLinks);
    expect(got.entries[0]?.sourceUrl).toBe("https://hub.example.org/knowledge/entry-1");

    const degraded = await toolHappy.execute(
      { id: "broken", includeLinks: true },
      undefined as never
    );
    expect(degraded.entries[0]?.links).toEqual(UNAVAILABLE_KNOWLEDGE_LINKS);

    const missing = await toolHappy.execute(
      { id: "missing", includeLinks: true },
      undefined as never
    );
    expect(missing.totalFound).toBe(0);
    expect(abortedOnMissing).toBe(true);

    let abortedOnReject = false;
    const toolReject = createKnowledgeReadImplementation({
      knowledgeCapability: {
        search: async () => [],
        list: async () => [],
        get: async () => {
          throw new Error("db error");
        },
        getLinks: async (_id, signal) =>
          await new Promise((_res, rej) => {
            signal?.addEventListener("abort", () => {
              abortedOnReject = true;
              rej(new Error("aborted"));
            });
          }),
        write: async () => baseRow,
        update: async () => baseRow,
        listDomains: async () => [],
        registerDomain: async () => {
          throw new Error("unused");
        },
        cite: async () => {
          throw new Error("unused");
        },
        listActiveGoals: async () => [],
      },
    });
    await expect(
      toolReject.execute({ id: "entry-1", includeLinks: true }, undefined as never)
    ).rejects.toThrow("db error");
    expect(abortedOnReject).toBe(true);

    const toolNoGetLinks = createKnowledgeReadImplementation({
      knowledgeCapability: {
        search: async () => [],
        list: async () => [],
        get: async () => baseRow,
        write: async () => baseRow,
        update: async () => baseRow,
        listDomains: async () => [],
        registerDomain: async () => {
          throw new Error("unused");
        },
        cite: async () => {
          throw new Error("unused");
        },
        listActiveGoals: async () => [],
      },
    });
    const withoutCap = await toolNoGetLinks.execute(
      { id: "entry-1", includeLinks: true },
      undefined as never
    );
    expect(withoutCap.entries[0]?.links).toEqual(UNAVAILABLE_KNOWLEDGE_LINKS);

    expect(KnowledgeReadInputSchema.safeParse({ domain: "meta", includeLinks: true }).success).toBe(false);
    expect(KnowledgeReadLocalInputSchema.safeParse({ domain: "meta", includeLinks: true }).success).toBe(false);
  });
});
