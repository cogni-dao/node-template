// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `knowledge-index-projection.test`
 * Purpose: Prove GET /api/v1/knowledge/index is a ROUTING projection — it emits
 *   id + entryType + useWhen and never `content` or `title`. The whole reason
 *   the endpoint exists is that reading 20 retrieval triggers through the browse
 *   list costs the full corpus body (349,692 chars on the operator hub at the
 *   time of writing), so content leaking back in would silently void it.
 * Scope: Route shell with auth + container mocked; the port is stubbed. No DB,
 *   no network.
 * Invariants: INDEX_CARRIES_NO_CONTENT, Q_MATCHES_USEWHEN_ONLY
 * Side-effects: none
 * Links: src/app/api/v1/knowledge/index/route.ts, packages/node-contracts/src/knowledge.index.v1.contract.ts
 */

import { KnowledgeBusyError } from "@cogni/knowledge-store";
import { beforeEach, describe, expect, it, vi } from "vitest";

const port = vi.hoisted(() => ({
  listDomains: vi.fn(),
  listKnowledge: vi.fn(),
  listKnowledgeIndex: undefined as ReturnType<typeof vi.fn> | undefined,
}));
const log = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/app/_lib/auth/session", () => ({
  getSessionUser: vi.fn(),
}));
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({ knowledgeStorePort: port }),
}));
vi.mock("@/bootstrap/http", () => ({
  wrapRouteHandlerWithLogging:
    (
      _options: unknown,
      handler: (
        ctx: { log: typeof log; reqId: string; routeId: string },
        request: Request,
        user: { userId: string }
      ) => Promise<Response>
    ) =>
    (request: Request) =>
      handler(
        { log, reqId: "req-test-1", routeId: "knowledge.index" },
        request,
        { userId: "agent-1" }
      ),
}));

import { GET } from "@/app/api/v1/knowledge/index/route";
import { EVENT_NAMES } from "@/shared/observability";

function storedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "postgres-crash-observability",
    domain: "build-health",
    title: "Instrument shared Postgres with bounded evidence",
    content: "A".repeat(4000),
    useWhen: "adding enough shared-Postgres evidence to name a crash cause",
    entryType: "guide",
    confidencePct: 55,
    sourceType: "agent",
    sourceRef: null,
    tags: null,
    createdAt: new Date("2026-10-07T00:00:00.000Z"),
    ...overrides,
  };
}

function indexRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "postgres-crash-observability",
    domain: "build-health",
    title: "Instrument shared Postgres with bounded evidence",
    useWhen: "adding enough shared-Postgres evidence to name a crash cause",
    entryType: "guide",
    ...overrides,
  };
}

function req(query = ""): Request {
  return new Request(
    `https://test.cognidao.org/api/v1/knowledge/index${query}`
  );
}

describe("GET /api/v1/knowledge/index — routing projection", () => {
  const listKnowledgeIndex = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    port.listKnowledgeIndex = listKnowledgeIndex;
  });

  it("uses cached projected port.listKnowledgeIndex with MAX_SAFE_INTEGER limit for exact total and never calls listKnowledge", async () => {
    port.listDomains.mockResolvedValue(["build-health"]);
    listKnowledgeIndex.mockResolvedValue([indexRow()]);

    const res = await GET(req());
    expect(res.status).toBe(200);
    const raw = await res.text();

    // INDEX_CARRIES_NO_CONTENT — title and content must be absent on the wire.
    expect(raw).not.toContain("Instrument shared Postgres");
    expect(listKnowledgeIndex).toHaveBeenCalledWith({
      limit: Number.MAX_SAFE_INTEGER,
      useWhenOnly: true,
    });
    expect(port.listKnowledge).not.toHaveBeenCalled();

    const body = JSON.parse(raw) as {
      items: Array<Record<string, unknown>>;
      domains: string[];
      total: number;
    };
    expect(Object.keys(body.items[0]).sort()).toEqual([
      "domain",
      "entryType",
      "id",
      "useWhen",
    ]);
    expect(body.domains).toEqual(["build-health"]);
    expect(body.total).toBe(1);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: EVENT_NAMES.KNOWLEDGE_INDEX_SUCCESS,
        reqId: "req-test-1",
        routeId: "knowledge.index",
        domainScoped: false,
        qPresent: false,
        source: "index",
        total: 1,
        returned: 1,
        durationMs: expect.any(Number),
      }),
      EVENT_NAMES.KNOWLEDGE_INDEX_SUCCESS
    );
  });

  it("preserves exact total before slicing when limit truncates results", async () => {
    port.listDomains.mockResolvedValue(["build-health"]);
    listKnowledgeIndex.mockResolvedValue([
      indexRow({ id: "entry-1" }),
      indexRow({ id: "entry-2" }),
      indexRow({ id: "entry-3" }),
      indexRow({ id: "entry-4" }),
      indexRow({ id: "entry-5" }),
    ]);

    const res = await GET(req("?limit=2"));
    expect(res.status).toBe(200);
    expect(listKnowledgeIndex).toHaveBeenCalledWith({
      limit: Number.MAX_SAFE_INTEGER,
      useWhenOnly: true,
    });
    const body = (await res.json()) as {
      items: Array<{ id: string }>;
      total: number;
    };
    expect(body.items.map((r) => r.id)).toEqual(["entry-1", "entry-2"]);
    expect(body.total).toBe(5);
  });

  it("returns empty 200 without scanning for an unknown domain and emits unknown_domain telemetry", async () => {
    port.listDomains.mockResolvedValue(["build-health", "method"]);

    const res = await GET(req("?domain=nonexistent"));
    expect(res.status).toBe(200);
    expect(listKnowledgeIndex).not.toHaveBeenCalled();
    expect(port.listKnowledge).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({
      items: [],
      domains: ["build-health", "method"],
      total: 0,
    });
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: EVENT_NAMES.KNOWLEDGE_INDEX_SUCCESS,
        reqId: "req-test-1",
        routeId: "knowledge.index",
        domainScoped: true,
        qPresent: false,
        source: "unknown_domain",
        total: 0,
        returned: 0,
        durationMs: expect.any(Number),
      }),
      EVENT_NAMES.KNOWLEDGE_INDEX_SUCCESS
    );
  });

  it("forwards domain and q with useWhenOnly: true and logs zero query text", async () => {
    port.listDomains.mockResolvedValue(["build-health", "method"]);
    listKnowledgeIndex.mockResolvedValue([indexRow({ domain: "method" })]);

    const res = await GET(req("?domain=method&q=naming%20a%20crash%20cause"));
    expect(res.status).toBe(200);
    expect(listKnowledgeIndex).toHaveBeenCalledWith({
      domain: "method",
      q: "naming a crash cause",
      limit: Number.MAX_SAFE_INTEGER,
      useWhenOnly: true,
    });
    expect(port.listKnowledge).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: EVENT_NAMES.KNOWLEDGE_INDEX_SUCCESS,
        reqId: "req-test-1",
        routeId: "knowledge.index",
        domainScoped: true,
        qPresent: true,
        source: "index",
        total: 1,
        returned: 1,
        durationMs: expect.any(Number),
      }),
      EVENT_NAMES.KNOWLEDGE_INDEX_SUCCESS
    );
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(
      "naming a crash cause"
    );
  });

  it("maps KnowledgeBusyError from listDomains to 503 with Retry-After: 2", async () => {
    port.listDomains.mockRejectedValue(
      new KnowledgeBusyError("Domain read deadline unavailable")
    );

    const res = await GET(req());
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("2");
    expect(await res.json()).toEqual({
      error: "Domain read deadline unavailable",
      retryable: true,
    });
    expect(listKnowledgeIndex).not.toHaveBeenCalled();
  });

  it("maps KnowledgeBusyError to 503 with Retry-After: 2", async () => {
    port.listDomains.mockResolvedValue(["build-health"]);
    listKnowledgeIndex.mockRejectedValue(
      new KnowledgeBusyError("Knowledge read deadline unavailable")
    );

    const res = await GET(req());
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("2");
    expect(await res.json()).toEqual({
      error: "Knowledge read deadline unavailable",
      retryable: true,
    });
  });

  it("returns a null trigger rather than failing on un-backfilled rows", async () => {
    port.listDomains.mockResolvedValue(["build-health"]);
    listKnowledgeIndex.mockResolvedValue([indexRow({ useWhen: null })]);

    const res = await GET(req());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ useWhen: unknown }> };
    expect(body.items[0].useWhen).toBeNull();
  });

  it("falls back to port.listKnowledge only when listKnowledgeIndex is absent", async () => {
    port.listKnowledgeIndex = undefined;
    const rows = Array.from({ length: 20 }, (_, i) =>
      storedRow({ id: `entry-${i}` })
    );
    port.listDomains.mockResolvedValue(["build-health"]);
    port.listKnowledge.mockResolvedValue(rows);

    const res = await GET(req());
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain("AAAA");
    expect(raw).not.toContain("Instrument shared Postgres");
    expect(raw.length).toBeLessThan(JSON.stringify(rows).length / 20);
    expect(port.listKnowledge).toHaveBeenCalledWith("build-health", {
      limit: 500,
    });
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: EVENT_NAMES.KNOWLEDGE_INDEX_SUCCESS,
        reqId: "req-test-1",
        routeId: "knowledge.index",
        domainScoped: false,
        qPresent: false,
        source: "fallback",
        total: 20,
        returned: 20,
        durationMs: expect.any(Number),
      }),
      EVENT_NAMES.KNOWLEDGE_INDEX_SUCCESS
    );
  });

  it("rejects an invalid limit instead of silently clamping", async () => {
    const res = await GET(req("?limit=99999"));
    expect(res.status).toBe(400);
  });

  it("rejects an over-long q instead of passing it through", async () => {
    const res = await GET(req(`?q=${"x".repeat(321)}`));
    expect(res.status).toBe(400);
  });
});
