// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/agent-mine.route`
 * Purpose: The account owner's routes (task.5465, bug.0112): `/api/v1/agent-access/mine` (GET, POST On, DELETE Off or deny) and `/mine/preview`. A session
 *   and a bearer reach the same core (SAME_DOOR): an agent that registered owns its account and decides on it with its own key. No caller is 401. The
 *   approver is the caller, the account is the one the caller owns, and a node-admin adds nothing. The decision is the package's real one gate over a memory store.
 * Scope: The real route handlers and the real package services over the package's memory store; fake session and container; no database, no network.
 * Invariants: SAME_DOOR, ONE_GATE, APPROVER_FOLLOWS_RESOURCE, NO_SELF_APPROVAL, NON_DISCLOSING, HUMAN_SURFACE_TOKENLESS (no token in any response).
 * Side-effects: none
 */

import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { memoryStore } from "../../../../../packages/agent-grants/tests/memory-store";

const fake = vi.hoisted(() => ({
  user: null as unknown,
  authority: null as unknown,
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// The real wrapper's `auth: required` contract: it resolves the caller (a bearer or a session) and answers 401 when there is none; the handler gets the caller.
vi.mock("@/bootstrap/http", () => ({
  wrapRouteHandlerWithLogging:
    (o: { auth?: { mode: string; getSessionUser: () => Promise<unknown> } }, handler: (ctx: unknown, request: Request, user: unknown) => Promise<NextResponse>) =>
    async (request: Request) => {
      if (o.auth?.mode !== "required") throw new Error("mine routes must require a caller");
      const user = await o.auth.getSessionUser();
      if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      return handler({ log: fake.log }, request, user);
    },
}));
vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: vi.fn(async () => fake.user) }));
vi.mock("@/shared/env/server-env", () => ({ serverEnv: () => ({ APP_BASE_URL: "http://node.test" }) }));
vi.mock("@/bootstrap/container", () => ({ getContainer: () => ({ log: fake.log, agentAuthority: fake.authority }) }));

import { hashLinkToken, newLinkToken } from "@cogni/agent-grants";
import { DELETE, GET, POST } from "@/app/api/v1/agent-access/mine/route";
import { POST as PREVIEW } from "@/app/api/v1/agent-access/mine/preview/route";

const URL_ = "http://node.test/api/v1/agent-access/mine";
const person = (id: string, via: "session" | "bearer" = "session") => ({ id, walletAddress: null, displayName: null, avatarColor: null, via });
const call = (handler: typeof GET, init: { method?: string; headers?: Record<string, string>; body?: unknown; url?: string } = {}) =>
  handler(
    new NextRequest(init.url ?? URL_, {
      method: init.method ?? "GET",
      // The profile page's own fetch carries the canonical Origin; a test that drops or changes it says so.
      headers: { "content-type": "application/json", origin: "http://node.test", ...init.headers },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
    undefined as never
  );
const post = (body: unknown, headers: Record<string, string> = {}) => call(POST, { method: "POST", body, headers });
const del = (body: unknown, headers: Record<string, string> = {}) => call(DELETE, { method: "DELETE", body, headers });
const preview = (body: unknown, headers: Record<string, string> = {}) => call(PREVIEW, { method: "POST", url: `${URL_}/preview`, body, headers });

let store: ReturnType<typeof memoryStore>;

const TOKEN_RE = /[A-Za-z0-9_-]{43}/;

beforeEach(() => {
  vi.clearAllMocks();
  store = memoryStore({
    principals: { "node-ai": "ai-1" },
    names: { "ext-1": "Reader bot" },
    accounts: { alice: "acct-alice", bob: "acct-bob", "agent-a": "acct-agent-a", "agent-b": "acct-agent-b" },
  });
  fake.user = person("alice");
});

// For these route tests the behavior under test is the route and the real package functions, so the authority is a thin object over the package
// functions and the memory store (the SQL itself is proven in the component suite over real Postgres).
import * as pkg from "@cogni/agent-grants";
function wire() {
  const declaredScopes = ["account:read", "work_item:transition"];
  const scopeKinds = { "account:read": "account", "work_item:transition": "node" } as const;
  const declarations = { "account:read": { label: "Read your account data", description: "See everything this account owns: credits, usage and history." } };
  fake.authority = {
    previewAsk: async ({ token, resource }: { token: string; resource: "node" | "account" }) => {
      const ask = await pkg.previewAsk(store, { token, resource });
      return ask ? pkg.buildAskView(ask, declarations) : null;
    },
    listMine: (userId: string) => pkg.listMine(store, { userId, declarations, scopesByPrincipal: { "node-ai": ["account:read"] } }),
    scopeKinds,
    turnMineOn: async (me: pkg.ApprovalCaller, on: pkg.MineOnInput) => ({ changed: (await pkg.turnMineOn(store, { me, on, declaredScopes, scopeKinds })).changed }),
    turnMineOff: async (me: pkg.ApprovalCaller, off: pkg.MineOffInput) => ({ changed: (await pkg.turnMineOff(store, { me, off })).changed }),
  };
}
const ask = async (principal: string) => {
  const token = newLinkToken();
  await store.requestRole({ principalUserId: principal, scope: "account:read", resource: "account", link: { hash: await hashLinkToken(token), expiresAt: new Date(Date.now() + 60_000) }, maxPending: 3, maxPendingTotal: 50 });
  return token;
};

describe("same door (bug.0112): a session and a bearer reach the same gate; no caller is 401", () => {
  beforeEach(wire);

  it("signed out is 401 on every verb and the preview, and nothing is decided", async () => {
    fake.user = null;
    const token = await ask("ext-1");
    expect((await call(GET)).status).toBe(401);
    expect((await post({ token })).status).toBe(401);
    expect((await post({ principalUserId: "ai-1", scope: "account:read" })).status).toBe(401);
    expect((await del({ rowId: "11111111-1111-4111-8111-111111111111" })).status).toBe(401);
    expect((await preview({ token })).status).toBe(401);
    expect(await store.hasLiveAccountGrant("ext-1", "account:read", "acct-alice")).toBe(false);
  });

  it("an agent that owns its account turns this node's AI On for that account with its own key, lists it On, and turns it Off", async () => {
    fake.user = person("agent-a", "bearer");
    const listed = await (await call(GET)).json();
    const nodeAi = listed.permissions.find((p: { who: string }) => p.who === "node-ai");
    expect(nodeAi).toMatchObject({ principalUserId: "ai-1", scope: "account:read", on: false, resource: "account" });
    expect(await (await post({ principalUserId: nodeAi.principalUserId, scope: nodeAi.scope })).json()).toEqual({ changed: true });
    expect(await store.hasLiveAccountGrant("ai-1", "account:read", "acct-agent-a")).toBe(true);
    expect(await store.hasLiveAccountGrant("ai-1", "account:read", "acct-alice")).toBe(false); // only the caller's own account
    const row = store.roles.find((r) => r.principal === "ai-1" && r.accountId === "acct-agent-a");
    expect(row?.approvedBy).toBe("agent-a");
    const after = await (await call(GET)).json();
    expect(after.permissions).toEqual(expect.arrayContaining([expect.objectContaining({ who: "node-ai", on: true, rowId: row?.id })]));
    expect(await (await del({ rowId: row?.id })).json()).toEqual({ changed: true });
    expect(await store.hasLiveAccountGrant("ai-1", "account:read", "acct-agent-a")).toBe(false);
  });

  it("another agent's key cannot turn that row Off, and its own On lands on its own account only", async () => {
    fake.user = person("agent-a", "bearer");
    await post({ principalUserId: "ai-1", scope: "account:read" });
    const rowId = store.roles.find((r) => r.principal === "ai-1" && r.accountId === "acct-agent-a")?.id as string;
    fake.user = person("agent-b", "bearer");
    expect(await (await del({ rowId })).json()).toEqual({ changed: false });
    expect(await store.hasLiveAccountGrant("ai-1", "account:read", "acct-agent-a")).toBe(true);
    expect(await (await post({ principalUserId: "ai-1", scope: "account:read" })).json()).toEqual({ changed: true });
    expect(await store.hasLiveAccountGrant("ai-1", "account:read", "acct-agent-b")).toBe(true);
    expect(await store.hasLiveAccountGrant("ai-1", "account:read", "acct-agent-a")).toBe(true); // untouched by agent-b
  });

  it("an agent's key approves an outside AI's ask on its own account by token, and never its own ask (NO_SELF_APPROVAL)", async () => {
    fake.user = person("agent-a", "bearer");
    expect((await preview({ token: await ask("ext-1") })).status).toBe(200);
    expect(await (await post({ token: await ask("ext-1") })).json()).toEqual({ changed: true });
    expect(await store.hasLiveAccountGrant("ext-1", "account:read", "acct-agent-a")).toBe(true);
    expect(await store.hasLiveAccountGrant("ext-1", "account:read", "acct-alice")).toBe(false);
    const own = await ask("agent-a");
    expect(await (await post({ token: own })).json()).toEqual({ changed: false });
    expect(store.roles.some((r) => r.principal === "agent-a" && !!r.approvedBy)).toBe(false);
  });

  it("a session and a bearer get the same answer for the same owner", async () => {
    const bySession = await (await post({ principalUserId: "ai-1", scope: "account:read" })).json();
    await del({ rowId: store.roles.find((r) => r.principal === "ai-1")?.id });
    fake.user = person("alice", "bearer");
    expect(await (await post({ principalUserId: "ai-1", scope: "account:read" })).json()).toEqual(bySession);
    expect((await post({ principalUserId: "ai-1", scope: "work_item:transition" })).status).toBe(400); // a node scope is refused for either credential
  });

  it("a session write needs the canonical Origin and is refused before anything is read or written; a bearer needs none (SESSION_POST_ORIGIN)", async () => {
    for (const origin of ["https://evil.example", "null", ""]) {
      const res = await post({ principalUserId: "ai-1", scope: "account:read" }, { origin });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "invalid_origin" });
    }
    expect((await del({ rowId: "11111111-1111-4111-8111-111111111111" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await preview({ token: "x".repeat(43) }, { origin: "https://evil.example" })).status).toBe(403);
    expect(await store.hasLiveAccountGrant("ai-1", "account:read", "acct-alice")).toBe(false);
    expect((await call(GET, { headers: { origin: "https://evil.example" } })).status).toBe(200); // a read is not a write
    fake.user = person("agent-a", "bearer");
    expect(await (await post({ principalUserId: "ai-1", scope: "account:read" }, { origin: "" })).json()).toEqual({ changed: true });
  });

  it("every answer is no-store", async () => {
    expect((await call(GET)).headers.get("cache-control")).toBe("no-store");
    expect((await post({})).headers.get("cache-control")).toBe("no-store");
  });
});

describe("the person's own table and decisions", () => {
  beforeEach(wire);

  it("lists this node's AI Off for the signed-in person, with no node rows and no token", async () => {
    const res = await call(GET);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.permissions).toEqual([expect.objectContaining({ section: "node", who: "node-ai", scope: "account:read", on: false, resource: "account", rowId: null })]);
    expect(JSON.stringify(body)).not.toMatch(TOKEN_RE);
  });

  it("the preview shows the waiting ask by token, and one 404 for a node token, a used token and an unknown token", async () => {
    const token = await ask("ext-1");
    const ok = await preview({ token });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ permission: expect.objectContaining({ section: "pending", who: "Reader bot", outside: true, viaLink: true, rowId: null }) });
    expect((await preview({ token: "z".repeat(43) })).status).toBe(404);
    expect((await preview({ token: "short" })).status).toBe(404);
    expect((await preview({})).status).toBe(404);
    expect(await post({ token })).toBeTruthy();
    expect((await preview({ token })).status).toBe(404); // used up
  });

  it("On by token: the signed-in person is the approver, the row names THEIR account, and it has NO end date (it lasts until Off); the response carries no token", async () => {
    const token = await ask("ext-1");
    const res = await post({ token });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ changed: true });
    expect(await store.hasLiveAccountGrant("ext-1", "account:read", "acct-alice")).toBe(true);
    expect(await store.hasLiveAccountGrant("ext-1", "account:read", "acct-bob")).toBe(false);
    const row = store.roles.find((r) => r.principal === "ext-1");
    expect(row?.approvedBy).toBe("alice");
    expect(row?.expiresAt).toBeNull(); // durable: no end date
  });

  it("Off by row id works for the owner only; another person's click on the same row changes nothing and says nothing", async () => {
    await post({ token: await ask("ext-1") });
    const rowId = store.roles.find((r) => r.principal === "ext-1")?.id as string;
    fake.user = person("bob");
    expect(await (await del({ rowId })).json()).toEqual({ changed: false });
    expect(await store.hasLiveAccountGrant("ext-1", "account:read", "acct-alice")).toBe(true);
    fake.user = person("alice");
    expect(await (await del({ rowId })).json()).toEqual({ changed: true });
    expect(await store.hasLiveAccountGrant("ext-1", "account:read", "acct-alice")).toBe(false);
  });

  it("the x dismisses a waiting ask with its token (R15); a token is needed, a row id is not enough", async () => {
    const token = await ask("ext-1");
    expect((await del({ token })).status).toBe(400); // `deny` is required with a token
    expect(await (await del({ token, deny: true })).json()).toEqual({ changed: true });
    expect(await (await post({ token })).json()).toEqual({ changed: false });
  });

  it("this node's AI turns On directly for the person's own account, once, and an outside principal is refused", async () => {
    const on = await post({ principalUserId: "ai-1", scope: "account:read" });
    expect(await on.json()).toEqual({ changed: true });
    expect(await store.hasLiveAccountGrant("ai-1", "account:read", "acct-alice")).toBe(true);
    expect(await (await post({ principalUserId: "ai-1", scope: "account:read" })).json()).toEqual({ changed: false }); // already open on this account
    expect((await post({ principalUserId: "ext-1", scope: "account:read" })).status).toBe(409); // an outside AI must ask
    expect(await store.hasLiveAccountGrant("ext-1", "account:read", "acct-alice")).toBe(false);
  });

  it("validates the body: a token, or a principal with scope; an old `days` field is ignored (no Until)", async () => {
    expect((await post({})).status).toBe(400);
    expect((await post({ token: await ask("ext-1"), principalUserId: "ai-1", scope: "account:read" })).status).toBe(400);
    expect((await post({ principalUserId: "ai-1", scope: "made:up" })).status).toBe(400);
    // A declared NODE scope is an admin's: the profile route refuses it, and nothing is written (SCOPE_KIND_PICKS_THE_PLANE).
    expect((await post({ principalUserId: "ai-1", scope: "work_item:transition" })).status).toBe(400);
    expect(store.roles.some((r) => r.scope === "work_item:transition")).toBe(false);
  });
});
