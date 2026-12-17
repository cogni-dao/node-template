// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/tests/citation-links-read`
 * Purpose: Unit tests for bounded depth-1 citation formatting, `handleKnowledgeGet`, and `KnowledgeCapability.getLinks`.
 * Scope: Uses in-memory `FakeKnowledgeStoreAdapter` and test doubles; no database or HTTP server.
 * Invariants: ONE_LINKS_READ, LINKS_BOUNDED, UNAVAILABLE_NOT_EMPTY, UNKNOWN_INCLUDE_REFUSED.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-citation-read-design
 * @internal
 */

import { describe, expect, it, vi } from "vitest";
import { FakeKnowledgeStoreAdapter } from "../src/adapters/fake/index.js";
import { createKnowledgeCapability } from "../src/capability.js";
import {
  KNOWLEDGE_LINKS_PAGE_MAX,
  UNAVAILABLE_KNOWLEDGE_LINKS,
} from "../src/contracts.js";
import {
  formatCitationLinksPage,
  handleKnowledgeGet,
  KNOWLEDGE_READ_EVENTS,
  type KnowledgeLinksDegradedEvent,
  readKnowledgeLinksBounded,
} from "../src/domain/citation-links-read.js";
import type { CitationLink } from "../src/port/knowledge-store.port.js";

function makeLink(
  id: string,
  citingId: string,
  citedId: string,
  citationType = "supports",
): CitationLink {
  return {
    id,
    citingId,
    citedId,
    citationType,
    context: `ctx-${id}`,
    sourceTitle: `Title ${citingId}`,
    targetTitle: `Title ${citedId}`,
  };
}

describe("formatCitationLinksPage", () => {
  it("resolves directions, endpoint kinds, custom hrefs, and bounds page size to 5", () => {
    const raw = Array.from({ length: KNOWLEDGE_LINKS_PAGE_MAX + 2 }, (_, idx) =>
      idx % 2 === 0
        ? makeLink(`c-${idx}`, "atom-a", `task.${idx + 1}`, "tracks")
        : makeLink(`c-${idx}`, `atom-other-${idx}`, "atom-a", "supports"),
    );

    const formatted = formatCitationLinksPage(
      "atom-a",
      { links: raw, nextCursor: "cursor-2" },
      {
        workItemHref: (id) => `https://hub.example/work/${id}`,
        knowledgeHref: (id) => `https://hub.example/k/${id}`,
      },
    );

    expect(formatted.nextCursor).toBe("cursor-2");
    expect(formatted.links).toHaveLength(KNOWLEDGE_LINKS_PAGE_MAX);
    expect(formatted.links[0]).toEqual({
      id: "c-0",
      direction: "out",
      citationType: "tracks",
      source: {
        id: "atom-a",
        kind: "knowledge",
        title: "Title atom-a",
        href: "https://hub.example/k/atom-a",
      },
      target: {
        id: "task.1",
        kind: "work",
        title: "Title task.1",
        href: "https://hub.example/work/task.1",
      },
      context: "ctx-c-0",
      label: "tracks",
      tone: "muted",
    });
    expect(formatted.links[1]?.direction).toBe("in");
    expect(formatted.links[1]?.label).toBe("supported by");
    expect(formatted.links[1]?.tone).toBe("positive");
  });
});

describe("readKnowledgeLinksBounded & handleKnowledgeGet", () => {
  it("serves plain 200 without invoking readLinksPage", async () => {
    const readLinksPage = vi.fn();
    const res = await handleKnowledgeGet("atom-1", {
      searchParams: new URLSearchParams(),
      readEntry: async (id) => ({ id, title: "Atom One" }),
      readLinksPage,
      formatEntry: (entry, links) => ({ ...entry, ...(links ? { links } : {}) }),
    });

    expect(res.status).toBe(200);
    expect(res.found).toBe(true);
    expect(res.body).toEqual({ id: "atom-1", title: "Atom One" });
    expect(res.event).toEqual({
      event: KNOWLEDGE_READ_EVENTS.getSuccess,
      routeId: "knowledge.get",
      outcome: "success",
      status: 200,
      entryId: "atom-1",
    });
    expect(readLinksPage).not.toHaveBeenCalled();
  });

  it("rejects unknown include tokens (single, comma, repeated) with 400 invalid_input", async () => {
    const readEntry = vi.fn();
    const readLinksPage = vi.fn();

    for (const qs of [
      "include=bogus",
      "include=links,bogus",
      "include=links&include=extra",
    ]) {
      const res = await handleKnowledgeGet("atom-1", {
        searchParams: new URLSearchParams(qs),
        readEntry,
        readLinksPage,
        formatEntry: (entry) => entry,
      });

      expect(res.status, qs).toBe(400);
      expect(res.found, qs).toBe(false);
      expect(res.event).toMatchObject({
        event: KNOWLEDGE_READ_EVENTS.getRefused,
        status: 400,
        entryId: "atom-1",
        errorCode: "invalid_input",
      });
    }

    expect(readEntry).not.toHaveBeenCalled();
    expect(readLinksPage).not.toHaveBeenCalled();
  });

  it("runs readEntry and readLinksPage in parallel on ?include=links", async () => {
    const order: string[] = [];
    let releaseEntry!: () => void;
    const entryGate = new Promise<void>((r) => {
      releaseEntry = r;
    });

    const promise = handleKnowledgeGet("atom-1", {
      searchParams: new URLSearchParams("include=links"),
      readEntry: async (id) => {
        order.push("entry:start");
        await entryGate;
        order.push("entry:done");
        return { id };
      },
      readLinksPage: async (id) => {
        order.push("links:start");
        return {
          links: [makeLink("c-1", id, "atom-2", "extends")],
          nextCursor: null,
        };
      },
      formatEntry: (entry, links) => ({ ...entry, links }),
    });

    await vi.waitFor(() => {
      expect(order).toEqual(["links:start", "entry:start"]);
    });
    releaseEntry();
    const res = await promise;
    expect(res.status).toBe(200);
    expect(res.event.include).toEqual(["links"]);
    expect((res.body as { links?: unknown }).links).toMatchObject({
      nextCursor: null,
      items: [{ id: "c-1", direction: "out", citationType: "extends" }],
    });
  });

  it("degrades to UNAVAILABLE_KNOWLEDGE_LINKS on link timeout/error and logs once", async () => {
    const events: KnowledgeLinksDegradedEvent[] = [];

    // Mock readPage synchronously rejects with generic AbortError when aborted so this
    // proves TimeoutError still wins Promise.race on deadline expiration.
    const timedOut = await handleKnowledgeGet("atom-slow", {
      searchParams: new URLSearchParams("include=links"),
      deadlineMs: 15,
      readEntry: async (id) => ({ id }),
      readLinksPage: (_id, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
      formatEntry: (entry, links) => ({ ...entry, links }),
      onLinksDegraded: (e) => events.push(e),
    });

    expect(timedOut.status).toBe(200);
    expect((timedOut.body as { links?: unknown }).links).toEqual(
      UNAVAILABLE_KNOWLEDGE_LINKS,
    );
    expect(events).toEqual([
      { part: "links", entryId: "atom-slow", reason: "TimeoutError" },
    ]);

    // External TimeoutError signal must preserve TimeoutError instead of rewriting to AbortError.
    const extController = new AbortController();
    const extTimeout = new Error("upstream timeout");
    extTimeout.name = "TimeoutError";
    setTimeout(() => extController.abort(extTimeout), 10);
    const extDegraded = await readKnowledgeLinksBounded(
      "atom-ext-timeout",
      (_id, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      { signal: extController.signal, log: (e) => events.push(e) },
    );
    expect(extDegraded).toEqual(UNAVAILABLE_KNOWLEDGE_LINKS);
    expect(events[1]).toEqual({
      part: "links",
      entryId: "atom-ext-timeout",
      reason: "TimeoutError",
    });

    // Pre-aborted signal returns unavailable without invoking readPage.
    const preAborted = new AbortController();
    const preErr = new Error("pre-timeout");
    preErr.name = "TimeoutError";
    preAborted.abort(preErr);
    const neverCalled = vi.fn();
    const preRes = await readKnowledgeLinksBounded("atom-pre", neverCalled, {
      signal: preAborted.signal,
      deadlineMs: Number.NaN,
      log: (e) => events.push(e),
    });
    expect(preRes).toEqual(UNAVAILABLE_KNOWLEDGE_LINKS);
    expect(neverCalled).not.toHaveBeenCalled();
    expect(events[2]).toEqual({
      part: "links",
      entryId: "atom-pre",
      reason: "TimeoutError",
    });

    const directDegraded = await readKnowledgeLinksBounded(
      "atom-err",
      async () => {
        throw new TypeError("db down");
      },
      { deadlineMs: Number.POSITIVE_INFINITY, log: (e) => events.push(e) },
    );
    expect(directDegraded).toEqual(UNAVAILABLE_KNOWLEDGE_LINKS);
    expect(events).toHaveLength(4);
    expect(events[3]).toEqual({
      part: "links",
      entryId: "atom-err",
      reason: "TypeError",
    });
  });

  it("logs reason=no_port when ?include=links is requested without readLinksPage", async () => {
    const events: KnowledgeLinksDegradedEvent[] = [];
    const res = await handleKnowledgeGet("atom-1", {
      searchParams: new URLSearchParams("include=links"),
      readEntry: async (id) => ({ id }),
      formatEntry: (entry, links) => ({ ...entry, links }),
      onLinksDegraded: (e) => events.push(e),
    });

    expect(res.status).toBe(200);
    expect((res.body as { links?: unknown }).links).toEqual(
      UNAVAILABLE_KNOWLEDGE_LINKS,
    );
    expect(events).toEqual([
      { part: "links", entryId: "atom-1", reason: "no_port" },
    ]);
  });

  it("cancels concurrent link read immediately on 404 without emitting degraded logs", async () => {
    const events: KnowledgeLinksDegradedEvent[] = [];
    let aborted = false;

    const res = await handleKnowledgeGet("missing-atom", {
      searchParams: new URLSearchParams("include=links"),
      deadlineMs: 5_000,
      readEntry: async () => null,
      readLinksPage: (_id, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
      formatEntry: (entry, links) => ({ ...entry, links }),
      onLinksDegraded: (e) => events.push(e),
    });

    expect(res.status).toBe(404);
    expect(res.found).toBe(false);
    expect(res.event).toEqual({
      event: KNOWLEDGE_READ_EVENTS.getRefused,
      routeId: "knowledge.get",
      outcome: "refused",
      status: 404,
      entryId: "missing-atom",
      errorCode: "not_found",
      include: ["links"],
    });
    expect(aborted).toBe(true);
    // Allow microtask queue flush from cancelled promise
    await Promise.resolve();
    expect(events).toEqual([]);
  });

  it("cancels concurrent link read immediately when readEntry rejects without emitting degraded logs", async () => {
    const events: KnowledgeLinksDegradedEvent[] = [];
    let aborted = false;

    await expect(
      handleKnowledgeGet("boom-atom", {
        searchParams: new URLSearchParams("include=links"),
        deadlineMs: 5_000,
        readEntry: async () => {
          throw new Error("storage offline");
        },
        readLinksPage: (_id, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          }),
        formatEntry: (entry, links) => ({ ...entry, links }),
        onLinksDegraded: (e) => events.push(e),
      }),
    ).rejects.toThrow("storage offline");

    expect(aborted).toBe(true);
    await Promise.resolve();
    expect(events).toEqual([]);
  });
});

describe("createKnowledgeCapability(FakeKnowledgeStoreAdapter).getLinks", () => {
  it("returns bounded outgoing and incoming depth-1 citation pages", async () => {
    const store = new FakeKnowledgeStoreAdapter();
    await store.registerDomain({ id: "meta", name: "Meta" });
    await store.withWrite(
      { operationId: "seed-1", message: "seed entries and citation" },
      async (write) => {
        await write.upsertKnowledge({
          id: "entry-a",
          domain: "meta",
          title: "Entry A",
          content: "See [Entry B](/knowledge/entry-b).",
          sourceType: "human",
        });
        await write.upsertKnowledge({
          id: "entry-b",
          domain: "meta",
          title: "Entry B",
          content: "Target atom.",
          sourceType: "human",
        });
        await write.addCitation({
          citingId: "entry-a",
          citedId: "entry-b",
          citationType: "supports",
          context: "direct link",
        });
      },
    );

    const cap = createKnowledgeCapability(store);
    const outLinks = await cap.getLinks?.("entry-a");
    expect(outLinks).toEqual({
      nextCursor: null,
      items: [
        expect.objectContaining({
          direction: "out",
          citationType: "supports",
          source: {
            id: "entry-a",
            kind: "knowledge",
            title: "Entry A",
            href: "/knowledge/entry-a",
          },
          target: {
            id: "entry-b",
            kind: "knowledge",
            title: "Entry B",
            href: "/knowledge/entry-b",
          },
          context: "direct link",
          label: "supports",
          tone: "positive",
        }),
      ],
    });

    const inLinks = await cap.getLinks?.("entry-b");
    expect(inLinks?.items).toHaveLength(1);
    expect(inLinks?.items[0]).toMatchObject({
      direction: "in",
      label: "supported by",
    });
  });
});
