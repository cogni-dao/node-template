// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: org-accounts.routes.test
 * Purpose: Session and bearer callers reach the same org authority; stranger and cross-origin writes fail closed.
 * Scope: Real route wrappers, caller resolver and HTTP cores over an injected authority.
 * Side-effects: none
 */
import { OrgAccountError } from "@cogni/agent-grants/org-accounts";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  headers: new Headers(),
  session: null as null | { id: string; walletAddress: string | null; displayName: null; avatarColor: null },
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() },
  list: vi.fn(), view: vi.fn(), grant: vi.fn(), remove: vi.fn(),
}));
vi.mock("@/shared/env/server", async (original) => ({ ...(await original<typeof import("@/shared/env/server")>()), serverEnv: () => ({ AUTH_SECRET: "test-secret-for-route-authentication" }) }));
vi.mock("next/headers", () => ({ headers: async () => fake.headers }));
vi.mock("@/lib/auth/server", () => ({ getServerSessionUser: async () => fake.session }));
vi.mock("@/bootstrap/agent-credentials", () => ({ getAgentCredentialStore: () => ({ everConfirmed: async () => false }) }));
vi.mock("@/bootstrap/container", () => ({ getContainer: () => ({ config: { unhandledErrorPolicy: "rethrow" }, log: fake.log, clock: { now: () => new Date().toISOString() }, agentAuthority: { listMyOrgs: fake.list, orgView: fake.view, grantSpend: fake.grant, removeSpend: fake.remove } }) }));

import { issueAgentApiKey } from "@/app/_lib/auth/request-identity";
import { GET as list } from "@/app/api/v1/orgs/route";
import { GET as view } from "@/app/api/v1/orgs/[orgId]/route";
import { POST as grant, DELETE as remove } from "@/app/api/v1/orgs/[orgId]/spend/route";

const orgId = "org-1";
const wallet = "0x00000000000000000000000000000000000000a1";
const context = { params: Promise.resolve({ orgId }) };
const row = { orgUserId: orgId, billingAccountId: "ba-1", name: "Org", role: "admin", balance: 0, status: "connected" };
const org = { ...row, suspendReason: null, canManage: true, adminLapsed: false, people: [], peopleNext: null, history: [], historyNext: null };
const authorize = (userId: string) => { if (userId !== "bound-admin") throw new OrgAccountError("not_allowed", "no role"); };
const req = (method: string, origin = "https://node.example", userId?: string) => {
  fake.headers = new Headers({ host: "node.example", origin });
  if (userId) fake.headers.set("authorization", `Bearer ${issueAgentApiKey({ userId, displayName: null })}`);
  const request = new NextRequest(`https://node.example/api/v1/orgs/${orgId}/spend`, { method, headers: fake.headers, ...(method === "GET" ? {} : { body: JSON.stringify({ wallet }) }) });
  return request;
};

beforeEach(() => {
  vi.clearAllMocks(); fake.log.child.mockReturnValue(fake.log); fake.session = null;
  fake.list.mockImplementation(async (id: string) => ({ orgs: id === "bound-admin" ? [row] : [], next: null }));
  fake.view.mockImplementation(async (id: string) => id === "bound-admin" ? org : null);
  fake.grant.mockImplementation(async (me: { userId: string }) => { authorize(me.userId); return { changed: true, held: false }; });
  fake.remove.mockImplementation(async (me: { userId: string }) => { authorize(me.userId); return { changed: true }; });
});

describe("org routes share authority across credentials", () => {
  it("a bearer principal with the org admin wallet can list, view, grant and remove", async () => {
    let r = req("GET", "https://node.example", "bound-admin"); expect((await list(r)).status).toBe(200);
    r = req("GET", "https://node.example", "bound-admin"); expect((await view(r, context)).status).toBe(200);
    r = req("POST", "https://node.example", "bound-admin"); expect((await grant(r, context)).status).toBe(200);
    r = req("DELETE", "https://node.example", "bound-admin"); expect((await remove(r, context)).status).toBe(200);
    expect(fake.grant).toHaveBeenCalledWith({ userId: "bound-admin" }, orgId, wallet);
    expect(fake.remove).toHaveBeenCalledWith({ userId: "bound-admin" }, orgId, wallet);
  });
  it("a bearer without an org role receives the same non-disclosing denial", async () => {
    let r = req("GET", "https://node.example", "stranger"); expect((await view(r, context)).status).toBe(404);
    r = req("POST", "https://node.example", "stranger"); expect((await grant(r, context)).status).toBe(404);
    r = req("DELETE", "https://node.example", "stranger"); expect((await remove(r, context)).status).toBe(404);
  });
  it("a browser session can act only with a same-origin request", async () => {
    fake.session = { id: "bound-admin", walletAddress: wallet, displayName: null, avatarColor: null };
    expect((await grant(req("POST"), context)).status).toBe(200);
    fake.grant.mockClear();
    expect((await grant(req("POST", "https://attacker.example"), context)).status).toBe(401);
    expect(fake.grant).not.toHaveBeenCalled();
  });
});
