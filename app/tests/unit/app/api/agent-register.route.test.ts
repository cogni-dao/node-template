// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/agent-register.route`
 * Purpose: Registration writes the external principal, creates the billing account, and mints an immediately active revocable `cogni_ag_sk_v2_` key (`created_from='register'`, task.0283) — never a stateless v1 key. Fails closed (503) on credential store outage.
 * Scope: The real route handler with a fake container and the package's memory credential store; no network.
 * Invariants: Nothing is written when the name is refused; response carries `cache-control: no-store`; logs never contain `apiKey`.
 * Side-effects: none
 */

import { REVOCABLE_KEY_PREFIX } from "@cogni/agent-grants/credentials";
import { NextRequest, type NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCredentialStore } from "../../../../../packages/agent-grants/tests/credentials-memory-store";

const fake = vi.hoisted(() => ({
  nameTaken: vi.fn(),
  registerAgent: vi.fn(),
  billing: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  memory: undefined as unknown as ReturnType<typeof memoryCredentialStore>,
}));

vi.mock("@/bootstrap/http", () => ({
  wrapRouteHandlerWithLogging:
    (_o: unknown, handler: (ctx: unknown, request: Request) => Promise<NextResponse>) =>
    (request: Request) =>
      handler({ log: fake.log }, request),
}));
vi.mock("@/bootstrap/agent-credentials", () => ({
  getAgentCredentialStore: () => fake.memory.store,
}));
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    agentAuthority: { nameTaken: fake.nameTaken, registerAgent: fake.registerAgent },
    serviceAccountService: { getOrCreateBillingAccountForUser: fake.billing },
  }),
}));

import { POST } from "@/app/api/v1/agent/register/route";

const register = (name: unknown) =>
  POST(
    new NextRequest("http://localhost/api/v1/agent/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    }),
    undefined as never,
  );

beforeEach(() => {
  vi.clearAllMocks();
  fake.nameTaken.mockResolvedValue(false);
  fake.billing.mockResolvedValue({ id: "ba-1" });
  fake.memory = memoryCredentialStore({ users: {} });
  fake.registerAgent.mockImplementation(async ({ userId }: { userId: string }) => {
    fake.memory.users[userId] = {};
  });
});

describe("agent register: active v2 key and name collision checks (task.0283)", () => {
  it("registers a fresh name and returns an active v2 key with no-store without logging the key", async () => {
    const res = await register("  Helper   bot ");
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(fake.nameTaken).toHaveBeenCalledWith("Helper bot");
    expect(fake.registerAgent).toHaveBeenCalledWith({ userId: expect.any(String), name: "Helper bot" });
    const body = await res.json();
    expect(body.userId).toBe(fake.registerAgent.mock.calls[0]?.[0].userId);
    expect(body.apiKey.startsWith(REVOCABLE_KEY_PREFIX)).toBe(true);
    expect(body.billingAccountId).toBe("ba-1");
    expect(fake.memory.rows).toHaveLength(1);
    expect(fake.memory.rows[0]?.createdFrom).toBe("register");
    expect(fake.memory.rows[0]?.confirmedAt).not.toBeNull();
    expect(JSON.stringify(fake.log.info.mock.calls)).not.toContain(body.apiKey);
    expect(fake.log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.credential.registered",
        userId: body.userId,
        credentialId: fake.memory.rows[0]?.id,
      }),
      "agent.credential.registered",
    );
  });

  it("answers 503 authz_unavailable when the credential store is down (never falls back to v1)", async () => {
    fake.memory.outage.failing = true;
    const res = await register("Outage bot");
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "authz_unavailable" });
  });

  it("a name that matches an existing user or this node's AI is 409 name_taken and writes nothing", async () => {
    fake.nameTaken.mockResolvedValue(true);
    const res = await register("node-ai");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "name_taken" });
    expect(fake.registerAgent).not.toHaveBeenCalled();
    expect(fake.billing).not.toHaveBeenCalled();
    expect(fake.memory.rows).toHaveLength(0);
  });

  it("a name with hidden or direction characters is 400 and is not even looked up", async () => {
    for (const bad of ["Gen\u200Beral assistant", "\u202Eevil", "a\u0000b"]) {
      const res = await register(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(fake.nameTaken).not.toHaveBeenCalled();
    expect(fake.registerAgent).not.toHaveBeenCalled();
  });

  it("an empty or over-long name is 400 as before", async () => {
    expect((await register("")).status).toBe(400);
    expect((await register("x".repeat(81))).status).toBe(400);
  });
});
