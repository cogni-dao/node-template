// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/admin-agent-credentials.route`
 * Purpose: Emergency admin stop (`POST .../stop`), lift stop (`DELETE .../stop`), and one-time recovery reset (`POST .../reset`) end to end (task.0283):
 *   browser session and admin bearer both pass `requireAdminSession()`, non-admins get 403, stop kills both legacy v1 (via `everConfirmed`) and active v2
 *   without rotating `AUTH_SECRET`, `liftStop` keeps legacy v1 permanently superseded, reset refuses while stopped, and lift + reset mints an active v2 key on
 *   the same `users.id` without logging the key.
 * Scope: Real routes, `requireAdminSession`, `createNodeAdminPort`, `resolveRequestIdentity`, and memory credential store. No DB, no network.
 * Side-effects: none
 */

import { REVOCABLE_KEY_PREFIX, registerAgentKey } from "@cogni/agent-grants/credentials";
import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCredentialStore } from "../../../../../packages/agent-grants/tests/credentials-memory-store";

const fake = vi.hoisted(() => ({
  headers: new Map<string, string>(),
  sessionUser: null as { id: string; walletAddress: string | null; displayName: string | null; avatarColor: string | null } | null,
  adminOk: true,
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() },
  memory: undefined as unknown as ReturnType<typeof memoryCredentialStore>,
  port: undefined as unknown as import("@/ports").NodeAdminPort,
}));
fake.log.child.mockReturnValue(fake.log);

vi.mock("next/headers", () => ({
  headers: async () => ({ get: (n: string) => fake.headers.get(n.toLowerCase()) ?? null }),
}));
vi.mock("@/lib/auth/server", () => ({
  getServerSessionUser: async () => fake.sessionUser,
}));
vi.mock("@/shared/env/server", () => ({
  serverEnv: () => ({ AUTH_SECRET: "test-secret-for-unit-tests-only-0123456789" }),
}));
vi.mock("@/bootstrap/agent-credentials", () => ({
  getAgentCredentialStore: () => fake.memory.store,
  admitCredentialLookup: () => true,
  recordCredentialMiss: () => undefined,
}));
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    log: fake.log,
    config: { unhandledErrorPolicy: "respond_500" },
    clock: { now: () => "2026-11-10T00:00:00Z" },
    agentAuthority: {
      adminCheck: async () => (fake.adminOk ? "allow" : "deny"),
    },
    nodeAdminPort: fake.port,
  }),
}));

import { issueAgentApiKey } from "@/app/_lib/auth/request-identity";
import { getSessionUser } from "@/app/_lib/auth/session";
import { POST as resetPost } from "@/app/api/v1/admin/agent-credentials/[userId]/reset/route";
import { DELETE as stopDelete, POST as stopPost } from "@/app/api/v1/admin/agent-credentials/[userId]/stop/route";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { createNodeAdminPort } from "@/bootstrap/node-admin-port";

const ADMIN = "admin-user-1";
const AGENT_V2 = "agent-v2-1";
const AGENT_V1 = "agent-v1-1";

const callRoute = (
  handler: (r: NextRequest, c: { params: Promise<{ userId: string }> }) => Promise<Response>,
  method: "POST" | "DELETE",
  userId: string,
  opts: { bearer?: string; body?: unknown } = {},
) => {
  fake.headers.clear();
  if (opts.bearer) fake.headers.set("authorization", `Bearer ${opts.bearer}`);
  return handler(
    new NextRequest(`http://localhost/api/v1/admin/agent-credentials/${userId}/x`, {
      method,
      headers: {
        ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    }),
    { params: Promise.resolve({ userId }) },
  );
};

const ordinary = wrapRouteHandlerWithLogging(
  { routeId: "test.ordinary", bearerWrite: "echoes authenticated caller identity only", auth: { mode: "required", getSessionUser } },
  async (_ctx, _req, user) => NextResponse.json({ id: user.id }),
);
const ping = (bearer: string) => {
  fake.headers.clear();
  fake.headers.set("authorization", `Bearer ${bearer}`);
  return (ordinary as (r: NextRequest, c: never) => Promise<Response>)(
    new NextRequest("http://localhost/ping", { method: "POST", headers: { authorization: `Bearer ${bearer}` } }),
    undefined as never,
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  fake.log.child.mockReturnValue(fake.log);
  fake.adminOk = true;
  fake.sessionUser = { id: ADMIN, walletAddress: "0xadmin", displayName: "Admin", avatarColor: null };
  fake.memory = memoryCredentialStore({ users: { [ADMIN]: { human: true }, [AGENT_V2]: {}, [AGENT_V1]: {} } });
  fake.port = createNodeAdminPort({} as never, () => fake.memory.store);
});

describe("admin emergency stop, lift stop, and reset (task.0283)", () => {
  it("refuses non-admin callers with 403 and accepts both browser session and admin bearer", async () => {
    fake.adminOk = false;
    expect((await callRoute(stopPost as never, "POST", AGENT_V2, { body: { reason: "leak" } })).status).toBe(403);
    expect((await callRoute(stopDelete as never, "DELETE", AGENT_V2)).status).toBe(403);
    expect((await callRoute(resetPost as never, "POST", AGENT_V2)).status).toBe(403);

    fake.adminOk = true;
    fake.sessionUser = null;
    const adminKey = await registerAgentKey(fake.memory.store, { userId: AGENT_V2 });
    if (!adminKey.ok) throw new Error("expected minted key");
    const viaBearer = await callRoute(stopPost as never, "POST", AGENT_V1, {
      bearer: adminKey.apiKey,
      body: { reason: "incident via bearer" },
    });
    expect(viaBearer.status).toBe(200);
    expect(await viaBearer.json()).toMatchObject({ userId: AGENT_V1, stopped: true, reason: "incident via bearer" });
  });

  it("stop kills active v2 keys immediately, requires lift before reset, and reset mints an active v2 key on the same users.id without logging the key", async () => {
    const minted = await registerAgentKey(fake.memory.store, { userId: AGENT_V2 });
    if (!minted.ok) throw new Error("expected minted key");
    expect((await ping(minted.apiKey)).status).toBe(200);

    const stopRes = await callRoute(stopPost as never, "POST", AGENT_V2, { body: { reason: "Key leaked" } });
    expect(stopRes.status).toBe(200);
    expect(stopRes.headers.get("cache-control")).toBe("no-store");
    expect(await stopRes.json()).toMatchObject({ userId: AGENT_V2, stopped: true, revokedCount: 1 });
    expect((await ping(minted.apiKey)).status).toBe(401);

    const blockedReset = await callRoute(resetPost as never, "POST", AGENT_V2);
    expect(blockedReset.status).toBe(403);
    expect(await blockedReset.json()).toEqual({ error: "principal_stopped" });

    const liftRes = await callRoute(stopDelete as never, "DELETE", AGENT_V2);
    expect(liftRes.status).toBe(200);
    expect(await liftRes.json()).toEqual({ userId: AGENT_V2, stopped: false, lifted: true });

    const resetRes = await callRoute(resetPost as never, "POST", AGENT_V2);
    expect(resetRes.status).toBe(200);
    expect(resetRes.headers.get("cache-control")).toBe("no-store");
    const resetBody = await resetRes.json();
    expect(resetBody.userId).toBe(AGENT_V2);
    expect(resetBody.status).toBe("active");
    expect(resetBody.apiKey.startsWith(REVOCABLE_KEY_PREFIX)).toBe(true);
    expect((await ping(minted.apiKey)).status).toBe(401);
    expect((await ping(resetBody.apiKey)).status).toBe(200);
    expect(JSON.stringify(fake.log.info.mock.calls)).not.toContain(resetBody.apiKey);
  });

  it("NO_V1_REVIVAL: stopping a v1-only principal kills the v1 key permanently even after liftStop", async () => {
    const v1 = issueAgentApiKey({ userId: AGENT_V1, displayName: "Legacy" });
    expect((await ping(v1)).status).toBe(200);

    const stopRes = await callRoute(stopPost as never, "POST", AGENT_V1, { body: { reason: "Stop legacy key" } });
    expect(stopRes.status).toBe(200);
    const denied = await ping(v1);
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: "v1_superseded" });

    expect((await callRoute(stopDelete as never, "DELETE", AGENT_V1)).status).toBe(200);
    const stillDenied = await ping(v1);
    expect(stillDenied.status).toBe(401);
    expect(await stillDenied.json()).toEqual({ error: "v1_superseded" });
  });
});
