// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/edo-chain.route`
 * Purpose: Prove GET /api/v1/edo/chain/:id enforces safe depth bounds (default 2, max 5),
 *   forwards request.signal, maps KnowledgeBusyError to 503 + Retry-After: 2,
 *   and prove contribution & domain read handlers map KnowledgeBusyError to 503 + Retry-After: 2.
 * Scope: Route handlers with mocked container; no database.
 * Side-effects: none
 * Links: src/app/api/v1/edo/_handlers.ts, src/app/api/v1/knowledge/contributions/_handlers.ts, bug.0130
 * @internal
 */

import { KnowledgeBusyError } from "@cogni/knowledge-store";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getChain = vi.fn();
const contribList = vi.fn();
const contribGetById = vi.fn();
const contribListCommits = vi.fn();
const contribDiff = vi.fn();
const contribDiffCitations = vi.fn();
const listDomainsFull = vi.fn();
const getDomain = vi.fn();
const info = vi.fn();
const warn = vi.fn();

vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    edoCapability: { getChain },
    knowledgeContributionService: {
      list: contribList,
      getById: contribGetById,
      listCommits: contribListCommits,
      diff: contribDiff,
      diffCitations: contribDiffCitations,
    },
    knowledgeStorePort: {
      listDomainsFull,
      getDomain,
    },
    log: { info, warn },
  }),
}));

import { handleChainGet } from "@/app/api/v1/edo/_handlers";
import {
  handleDiff,
  handleGetById,
  handleList,
  handleListCommits,
} from "@/app/api/v1/knowledge/contributions/_handlers";
import {
  handleGet as handleDomainGet,
  handleList as handleDomainList,
} from "@/app/api/v1/knowledge/domains/_handlers";

const session = { id: "user-1", displayName: "tester" } as never;

describe("GET /api/v1/edo/chain/:id (bug.0130)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getChain.mockResolvedValue({ root: { id: "r" }, chain: [] });
  });

  it("defaults to direction=both, maxDepth=2, and forwards request.signal", async () => {
    const controller = new AbortController();
    const req = new Request("http://localhost/api/v1/edo/chain/r", {
      signal: controller.signal,
    });
    const res = await handleChainGet(req, session, "r");
    expect(res.status).toBe(200);
    expect(getChain).toHaveBeenCalledWith({
      rootId: "r",
      direction: "both",
      maxDepth: 2,
      signal: req.signal,
    });
    const forwarded = getChain.mock.calls[0]?.[0]?.signal as AbortSignal;
    expect(forwarded.aborted).toBe(false);
    controller.abort();
    expect(forwarded.aborted).toBe(true);
  });

  it("allows maxDepth=5 and rejects maxDepth 0, 6, 10 with 400", async () => {
    const ok = await handleChainGet(
      new Request("http://localhost/api/v1/edo/chain/r?direction=out&maxDepth=5"),
      session,
      "r"
    );
    expect(ok.status).toBe(200);
    expect(getChain).toHaveBeenCalledWith(
      expect.objectContaining({ direction: "out", maxDepth: 5 })
    );

    for (const depth of ["0", "6", "10"]) {
      const bad = await handleChainGet(
        new Request(`http://localhost/api/v1/edo/chain/r?maxDepth=${depth}`),
        session,
        "r"
      );
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({
        error: "invalid maxDepth; expected integer 1..5",
      });
    }
    expect(getChain).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid direction with 400 and maps missing root to 404", async () => {
    const badDir = await handleChainGet(
      new Request("http://localhost/api/v1/edo/chain/r?direction=sideways"),
      session,
      "r"
    );
    expect(badDir.status).toBe(400);

    getChain.mockRejectedValueOnce(new Error("getChain: root entry 'missing' not found"));
    const missing = await handleChainGet(
      new Request("http://localhost/api/v1/edo/chain/missing"),
      session,
      "missing"
    );
    expect(missing.status).toBe(404);
  });

  it("maps KnowledgeBusyError to 503 with Retry-After: 2", async () => {
    getChain.mockRejectedValueOnce(new KnowledgeBusyError("read deadline"));
    const res = await handleChainGet(
      new Request("http://localhost/api/v1/edo/chain/r"),
      session,
      "r"
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("2");
    expect(await res.json()).toEqual({
      error: "read deadline",
      retryable: true,
    });
  });
});

describe("contribution and domain read handlers map KnowledgeBusyError to 503 (bug.0130, bug.0137)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("maps KnowledgeBusyError on contribution list, getById, listCommits, and diff with Retry-After: 3", async () => {
    const busy = new KnowledgeBusyError("pool busy");
    contribList.mockRejectedValueOnce(busy);
    contribGetById.mockRejectedValueOnce(busy);
    contribGetById.mockResolvedValueOnce({ contributionId: "c1", branch: "contrib/x" });
    contribListCommits.mockRejectedValueOnce(busy);
    contribGetById.mockRejectedValueOnce(busy);

    const r1 = await handleList(
      new Request("http://localhost/api/v1/knowledge/contributions?state=open"),
      session
    );
    const r2 = await handleGetById("c1", session);
    const r3 = await handleListCommits("c1", session);
    const r4 = await handleDiff("c1", session);

    for (const res of [r1, r2, r3, r4]) {
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("3");
      expect(await res.json()).toMatchObject({
        code: "KNOWLEDGE_BUSY",
        retryable: true,
      });
    }
  });

  it("maps KnowledgeBusyError on domain list and get", async () => {
    const busy = new KnowledgeBusyError("domain busy");
    listDomainsFull.mockRejectedValueOnce(busy);
    getDomain.mockRejectedValueOnce(busy);

    const r1 = await handleDomainList(
      new Request("http://localhost/api/v1/knowledge/domains"),
      session
    );
    const r2 = await handleDomainGet("meta", session);

    expect(r1.status).toBe(503);
    expect(r1.headers.get("Retry-After")).toBe("2");
    expect(r2.status).toBe(503);
    expect(r2.headers.get("Retry-After")).toBe("2");
    expect(await r2.json()).toMatchObject({
      errorCode: "knowledge_busy",
      retryable: true,
    });
  });
});
