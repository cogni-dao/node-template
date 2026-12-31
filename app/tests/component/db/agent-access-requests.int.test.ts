// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyright: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/agent-access-requests.int.test`
 * Purpose: REQUEST = OFF ROW (task.5466 first slice), against real Postgres through the real route handlers:
 *   an outside bearer asks for a scope (a pending row), the admin sees the ask and flips it ON, the bearer's door opens,
 *   the admin flips it OFF and the door closes. Also: sessions can ask with the canonical Origin, the human plane is session-only,
 *   a pending row opens no lock, asks are idempotent, scope-checked and capped, and a deny is seen by the agent.
 * Scope: Real `agent.access.requests` and `agent-access.roles` handlers, real wrapper, real `agent-authority`, real repo-spec
 *   admin. Only the NextAuth/bearer identity decode is replaced (`getSessionUser`).
 * Invariants: NO_SELF_APPROVAL (an ask never approves itself), HUMAN_ROUTES_SESSION_ONLY, KIND_PICKS_THE_PLANE.
 * Side-effects: IO (testcontainers or local Postgres)
 */

import { randomUUID } from "node:crypto";
import { CORE_TOOL_BUNDLE } from "@cogni/ai-tools";
import { MAX_PENDING_PER_AGENT, MAX_PENDING_TOTAL } from "@cogni/agent-grants";
import { NextRequest } from "next/server";
import pino from "pino";
import type { Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ user: null as unknown }));
vi.mock("@/app/_lib/auth/session", () => ({
  getSessionUser: vi.fn(async () => session.user),
}));
const holder = vi.hoisted(() => ({ container: null as unknown }));
const canonicalBaseUrl = "https://node.example.test/base";
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => holder.container,
}));
vi.mock("@/shared/env/server-env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/shared/env/server-env")>();
  return { ...original, serverEnv: () => ({ ...original.serverEnv(), APP_BASE_URL: canonicalBaseUrl }) };
});

import { GET as askList, POST as askCreate } from "@/app/api/v1/agent/access-requests/route";
import { DELETE as rolesDelete, GET as rolesGet, POST as rolesPost } from "@/app/api/v1/admin/ai-access/route";
import {
  type AgentAuthoritySql,
  createAgentToolAuthority,
  MAX_ADMIN_OUTSIDE_ROWS,
} from "@/bootstrap/agent-authority";
import { getServiceDb } from "@/adapters/server/db/drizzle.service-client";
import { createNodeAdminPort } from "@/bootstrap/node-admin-port";

import { runAccountGrantSuites } from "./agent-account-grants.suite";
// A wallet of its own, so this file never fights another component file for the repo-spec approver's unique wallet binding.
const ADMIN_WALLET = `0x${randomUUID().replaceAll("-", "").padEnd(40, "a").slice(0, 40)}`;
const SCOPE = "work_item:transition";

describe("access requests: an ask is an off row (real Postgres)", () => {
  let service: Sql;
  const users: string[] = [];
  let admin: string;
  let agent: string;
  let other: string;
  let authority: ReturnType<typeof createAgentToolAuthority>;
  const lines: Array<Record<string, unknown>> = [];

  const mkUser = async (name: string | null, wallet?: string) => {
    const id = randomUUID();
    await service`INSERT INTO users (id, name) VALUES (${id}, ${name})`;
    if (wallet)
      await service`INSERT INTO user_bindings (id, user_id, provider, external_id) VALUES (${randomUUID()}, ${id}, 'wallet', ${wallet})`;
    users.push(id);
    return id;
  };
  const mkAgent = async (name: string | null) => {
    const id = await mkUser(name);
    await service`INSERT INTO agent_principals (kind, slug, user_id) VALUES ('external', NULL, ${id})`;
    return id;
  };
  const as = (id: string | null, via: "bearer" | "session") => {
    session.user = id ? { id, walletAddress: id === admin ? ADMIN_WALLET : null, displayName: null, avatarColor: null, via } : null;
  };
  const ask = (scope: unknown, headers: Record<string, string> = {}) =>
    askCreate(
      new NextRequest("http://localhost/api/v1/agent/access-requests", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ scope }),
      }),
      undefined as never
    );
  const mine = () => askList(new NextRequest("http://localhost/api/v1/agent/access-requests"), undefined as never);
  const roles = (handler: typeof rolesPost, body: unknown) =>
    handler(
      new NextRequest("http://localhost/api/v1/admin/ai-access", {
        method: handler === rolesPost ? "POST" : "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      undefined as never
    );
  const door = (userId: string) => authority.authorizeRoute({ toolId: "core__work_item_update", routeId: "work.items.patch", userId, via: "bearer" });
  const adminViewFull = async () => {
    as(admin, "session");
    return (await (await rolesGet(new NextRequest("http://localhost/api/v1/admin/ai-access"), undefined as never)).json()) as {
      more: number;
      permissions: Array<{ section: string }>;
    };
  };
  const adminView = async () => {
    as(admin, "session");
    return (await (await rolesGet(new NextRequest("http://localhost/api/v1/admin/ai-access"), undefined as never)).json()) as {
      permissions: Array<{
        section: string;
        principalUserId: string;
        who: string;
        outside: boolean;
        principalKind?: string;
        scope: string;
        on: boolean;
        hint: string | null;
      }>;
    };
  };

  beforeAll(async () => {
    // The PRODUCTION service client (`getServiceDb().$client`, what the container hands the authority), not a bare postgres.js client: drizzle replaces its
    // timestamp serializers, so a JS Date parameter that a bare client accepts fails on this one (the 503 on candidate-a).
    service = getServiceDb().$client as unknown as Sql;
    admin = await mkUser("req-admin", ADMIN_WALLET);
    agent = await mkAgent("helper-bot");
    other = await mkAgent("other-bot");
    await service`INSERT INTO user_bindings (id, user_id, provider, external_id) VALUES (${randomUUID()}, ${agent}, 'github', ${`gh-${randomUUID()}`})`;
    const logger = pino({ level: "info", timestamp: false }, { write: (c: string) => void lines.push(JSON.parse(c)) });
    const nodeAdmin = {
      check: async (who: { walletAddress?: string | null }) =>
        who.walletAddress === ADMIN_WALLET ? { ok: true as const } : { ok: false as const, errorCode: "authz_denied" as const },
    };
    authority = createAgentToolAuthority({
      sql: service as unknown as AgentAuthoritySql,
      nodeAdmin,
      log: logger,
      toolBundle: [...CORE_TOOL_BUNDLE],
    });
    holder.container = { log: logger, config: { unhandledErrorPolicy: "rethrow" }, agentAuthority: authority, nodeAdmin, nodeAdminPort: createNodeAdminPort(authority) };
  });
  afterAll(async () => {
    await service?.unsafe("DELETE FROM agent_roles WHERE principal_user_id = ANY($1) OR approved_by = ANY($1)", [users]);
    await service?.unsafe("DELETE FROM agent_principals WHERE user_id = ANY($1)", [users]);
    await service?.unsafe("DELETE FROM user_bindings WHERE user_id = ANY($1)", [users]);
    await service?.unsafe("DELETE FROM users WHERE id = ANY($1)", [users]);
  });

  it("the whole loop: ask -> pending row, closed door -> admin sees it and flips ON -> door opens -> flips OFF -> door closes", async () => {
    as(agent, "bearer");
    const first = await ask(SCOPE);
    expect(first.status).toBe(201);
    const askBody = await first.json();
    expect(askBody).toEqual({ scope: SCOPE, state: "pending", created: true, approvalUrl: expect.stringMatching(/^https?:\/\/[^/]+\/admin\/ai-access#agent-request=[\w-]{43}$/) });
    // Only the hash is stored (TOKEN_HASH_ONLY): the row holds a 64-hex hash, never the token in the link.
    const token = String(askBody.approvalUrl).split("#agent-request=")[1] as string;
    const stored = (await service`SELECT link_hash, link_expires_at FROM agent_roles WHERE principal_user_id = ${agent}`)[0];
    expect(stored?.link_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored?.link_hash).not.toBe(token);
    expect(new Date(stored?.link_expires_at as Date).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    const row = (await service`SELECT approved_by, granted_at, requested_by, revoked_at FROM agent_roles WHERE principal_user_id = ${agent}`)[0];
    expect(row).toMatchObject({ approved_by: null, granted_at: null, requested_by: agent, revoked_at: null }); // an OFF row

    expect(await door(agent)).toMatchObject({ decision: "deny", reason: "no_role" }); // a pending ask opens nothing

    const pending = (await adminView()).permissions.filter((r) => r.section === "pending" && r.principalUserId === agent);
    expect(pending).toEqual([expect.objectContaining({ who: "helper-bot", outside: true, principalKind: "external", scope: SCOPE, on: false, hint: expect.stringMatching(/^GitHub id gh-/), principalUserId: agent })]);

    const approve = await roles(rolesPost, { principalUserId: agent, scope: SCOPE });
    expect(approve.status).toBe(200);
    expect(await approve.json()).toMatchObject({ principalUserId: agent, changed: true });
    const live = (await service`SELECT approved_by, granted_at FROM agent_roles WHERE principal_user_id = ${agent} AND revoked_at IS NULL`)[0];
    expect(live?.approved_by).toBe(admin);
    expect(live?.granted_at).not.toBeNull();
    expect(await door(agent)).toMatchObject({ decision: "allow", basis: "role" });
    const outside = (await adminView()).permissions.filter((r) => r.section === "outside" && r.principalUserId === agent);
    expect(outside).toEqual([expect.objectContaining({ who: "helper-bot", outside: true, principalKind: "external", on: true, scope: SCOPE })]);

    as(agent, "bearer");
    expect((await (await mine()).json()).requests).toEqual([expect.objectContaining({ scope: SCOPE, state: "granted", accountId: null })]);

    as(admin, "session");
    const off = await roles(rolesDelete, { principalUserId: agent, scope: SCOPE });
    expect(await off.json()).toMatchObject({ changed: true });
    expect(await door(agent)).toMatchObject({ decision: "deny", reason: "no_role" });
    as(agent, "bearer");
    expect((await (await mine()).json()).requests).toEqual([expect.objectContaining({ scope: SCOPE, state: "revoked" })]);

    expect(lines.map((l) => l.event).filter((e) => String(e).startsWith("agent_role."))).toEqual(["agent_role.requested", "agent_role.granted", "agent_role.revoked"]);
    expect(JSON.stringify(lines)).not.toMatch(/Bearer|cogni_ag_sk|AUTH_SECRET/);
  });

  it("an ask is idempotent, scope-checked, and capped; a denied ask shows as denied and can be asked again", async () => {
    as(other, "bearer");
    expect((await ask("knowledge:contribute")).status).toBe(201);
    const again = await ask("knowledge:contribute");
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ state: "pending", created: false });
    expect((await service`SELECT 1 FROM agent_roles WHERE principal_user_id = ${other}`)).toHaveLength(1);

    const bad = await ask("made:up");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid_scope" });
    expect((await ask(42)).status).toBe(400);
    expect((await askCreate(new NextRequest("http://localhost/x", { method: "POST", body: "{" }), undefined as never)).status).toBe(400);

    // the admin dismisses it (the x)
    as(admin, "session");
    const denied = await roles(rolesDelete, { principalUserId: other, scope: "knowledge:contribute", deny: true });
    expect(await denied.json()).toMatchObject({ changed: true });
    expect(await door(other)).toMatchObject({ decision: "deny" });
    as(other, "bearer");
    expect((await (await mine()).json()).requests).toEqual([expect.objectContaining({ scope: "knowledge:contribute", state: "denied" })]);
    expect((await ask("knowledge:contribute")).status).toBe(201); // asked again after a deny
  });

  it("the per-agent cap fires through the real route with only declared, askable scopes", async () => {
    const capped = await mkAgent("capped-bot");
    as(capped, "bearer");
    const askable = ["work_item:transition", "schedule:manage", "edo:write", "metric:compute", "knowledge:contribute"];
    for (const scope of askable.slice(0, MAX_PENDING_PER_AGENT)) expect((await ask(scope)).status).toBe(201);
    const res = await ask(askable[MAX_PENDING_PER_AGENT] as string);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "too_many_requests" });
    expect((await ask(askable[0] as string)).status).toBe(200); // an ask it already holds is still reported, not refused
  });

  it("the global pending cap stops a flood from throwaway agents, and clearing room lets the next ask in", async () => {
    const fillers: string[] = [];
    // The cap is global by design and other component files share this database, so re-read the global pending count each pass
    // (a one-shot snapshot goes stale if another file adds or clears pending asks) and fill until the cap is actually reached.
    const pending = async () =>
      ((await service`SELECT count(*)::int AS n FROM agent_roles WHERE approved_by IS NULL AND revoked_at IS NULL`) as unknown as [{ n: number }])[0].n;
    try {
      for (let i = 0; (await pending()) < MAX_PENDING_TOTAL; i++) {
        const id = await mkAgent(`flood-${i}-${randomUUID().slice(0, 4)}`);
        fillers.push(id);
        await service`INSERT INTO agent_roles (principal_user_id, scope, approved_by, requested_by) VALUES (${id}, 'edo:write', NULL, ${id})`;
      }
      const late = await mkAgent("late-bot");
      as(late, "bearer");
      const res = await ask("edo:write");
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ error: "too_many_requests" });
      expect((await service`SELECT 1 FROM agent_roles WHERE principal_user_id = ${late}`)).toHaveLength(0);
      // the admin dismisses one ask: there is room again
      if (fillers[0]) {
        as(admin, "session");
        expect((await roles(rolesDelete, { principalUserId: fillers[0], scope: "edo:write", deny: true })).status).toBe(200);
        as(late, "bearer");
        expect((await ask("edo:write")).status).toBe(201);
      }
    } finally {
      await service`DELETE FROM agent_roles WHERE principal_user_id = ANY(${fillers})`;
    }
  });

  it("an ask for a scope with no door an outside agent can call is 400 no_external_door, and nothing is written", async () => {
    const quiet = await mkAgent("door-bot");
    as(quiet, "bearer");
    // knowledge:write is declared (a core tool) but only the tool can use it: no route twin. (The vcs scopes are not declared in this bundle.)
    for (const scope of ["knowledge:write"]) {
      const res = await ask(scope);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "no_external_door" });
    }
    expect((await service`SELECT 1 FROM agent_roles WHERE principal_user_id = ${quiet}`)).toHaveLength(0);
  });

  it("the admin read is bounded: this node's AI in full, outside rows capped with a count of the rest", async () => {
    const seeded: string[] = [];
    try {
      for (let i = 0; i < MAX_ADMIN_OUTSIDE_ROWS + 3; i++) {
        const id = await mkAgent(`row-${i}-${randomUUID().slice(0, 4)}`);
        seeded.push(id);
        await service`INSERT INTO agent_roles (principal_user_id, scope, approved_by, granted_at) VALUES (${id}, 'edo:write', ${admin}, now())`;
      }
      const view = await adminViewFull();
      expect(view.permissions.filter((r) => r.section !== "node")).toHaveLength(MAX_ADMIN_OUTSIDE_ROWS);
      expect(view.more).toBeGreaterThanOrEqual(3);
      expect(view.permissions.filter((r) => r.section === "node").length).toBeGreaterThan(0); // this node's AI is never cut
    } finally {
      await service`DELETE FROM agent_roles WHERE principal_user_id = ANY(${seeded})`;
    }
  });

  it("sessions ask and list only their own pending grants, with canonical Origin required for writes", async () => {
    const requester = await mkUser("Session requester");
    const stranger = await mkUser("Other session");
    const origin = new URL(canonicalBaseUrl).origin;
    as(requester, "session");
    const invalidOrigins: Array<Record<string, string>> = [{}, { origin: "https://foreign.example" }, { origin: "not an origin" }];
    for (const headers of invalidOrigins) {
      const res = await ask(SCOPE, headers);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "invalid_origin" });
      expect(await service`SELECT 1 FROM agent_roles WHERE principal_user_id = ${requester}`).toHaveLength(0);
    }
    const created = await ask(SCOPE, { origin });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ scope: SCOPE, state: "pending", created: true });
    expect((await service`SELECT requested_by, approved_by, granted_at FROM agent_roles WHERE principal_user_id = ${requester} AND scope = ${SCOPE}`)[0])
      .toMatchObject({ requested_by: requester, approved_by: null, granted_at: null });
    expect(await door(requester)).toMatchObject({ decision: "deny", reason: "no_role" });
    const listed = await mine();
    expect(listed.status).toBe(200);
    expect((await listed.json()).requests).toEqual([expect.objectContaining({ scope: SCOPE, state: "pending" })]);
    as(stranger, "session");
    expect((await (await mine()).json()).requests).toEqual([]);
    session.user = { id: stranger, walletAddress: null, displayName: null, avatarColor: null }; // no `via` is not a verified bearer
    expect((await ask(SCOPE)).status).toBe(403);
    expect(await service`SELECT 1 FROM agent_roles WHERE principal_user_id = ${stranger}`).toHaveLength(0);
    as(requester, "session");
    expect((await roles(rolesPost, { principalUserId: requester, scope: SCOPE })).status).toBe(403);
    expect(await door(requester)).toMatchObject({ decision: "deny", reason: "no_role" });
  });

  it("one admin check for every credential: the asking agent's bearer (no admin wallet) is 403 authz_denied, and a non-admin cannot approve", async () => {
    as(agent, "bearer");
    await service`DELETE FROM agent_roles WHERE principal_user_id = ${agent}`;
    await ask(SCOPE);
    for (const handler of [rolesPost, rolesDelete]) {
      const res = await handler(
        new NextRequest("http://localhost/api/v1/admin/ai-access", {
          method: handler === rolesPost ? "POST" : "DELETE",
          headers: { "content-type": "application/json", authorization: "Bearer cogni_ag_sk_v1_x" },
          body: JSON.stringify({ principalUserId: agent, scope: SCOPE }),
        }),
        undefined as never
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "authz_denied" });
    }
    // NO_SELF_APPROVAL: the asking agent, even as a signed-in non-admin session, cannot approve its own ask.
    as(agent, "session");
    expect((await roles(rolesPost, { principalUserId: agent, scope: SCOPE })).status).toBe(403);
    expect(await door(agent)).toMatchObject({ decision: "deny", reason: "no_role" });
  });

  it("approving a scope nobody asked for, for an outside agent, is 409; a bad body is 400", async () => {
    as(admin, "session");
    const none = await mkAgent("quiet-bot");
    const res = await roles(rolesPost, { principalUserId: none, scope: SCOPE });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "not_pending" });
    expect((await roles(rolesPost, { scope: SCOPE })).status).toBe(400);
    expect((await roles(rolesPost, { principal: "node-ai", principalUserId: none, scope: SCOPE })).status).toBe(400);
  });

  it("NAME_SAYS_WHO & KIND_IS_SHOWN_TRUTHFULLY: rejects bad external/unbound callers with 400 invalid_name and renders bound nameless humans truthfully", async () => {
    const badExternal = await mkAgent("Helper bot");
    const nullExternal = await mkAgent(null);
    for (const id of [badExternal, nullExternal]) {
      as(id, "bearer");
      const res = await ask(SCOPE);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_name" });
      expect(await service`SELECT 1 FROM agent_roles WHERE principal_user_id = ${id}`).toHaveLength(0);
    }

    const unboundHuman = await mkUser(null);
    as(unboundHuman, "session");
    const rejected = await ask(SCOPE, { origin: new URL(canonicalBaseUrl).origin });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "invalid_name" });
    expect(await service`SELECT 1 FROM agent_roles WHERE principal_user_id = ${unboundHuman}`).toHaveLength(0);

    const boundWallet = `0x${randomUUID().replaceAll("-", "").padEnd(40, "b").slice(0, 40)}`;
    const boundHuman = await mkUser(null, boundWallet);
    as(boundHuman, "session");
    const ok = await ask(SCOPE, { origin: new URL(canonicalBaseUrl).origin });
    expect(ok.status).toBe(201);

    const pendingRow = (await adminView()).permissions.find((r) => r.section === "pending" && r.principalUserId === boundHuman);
    expect(pendingRow).toMatchObject({
      principalKind: "human",
      outside: false,
      who: expect.stringMatching(/^Wallet 0x/),
      hint: null,
    });
    expect(pendingRow?.who).not.toBe("Unnamed agent");
    await service`DELETE FROM agent_roles WHERE principal_user_id = ${boundHuman}`;
  });

  // The candidate-a failure (11-13): every bearer ask was a 503 and Loki showed nothing. Drive the REAL route and the REAL production service client against a
  // database that carries the reverted #366 leftovers and ordinary pending node asks from other agents.
  describe("an ask on a database with the #366 leftovers and other agents' pending asks", () => {
    let ddl: Sql;
    const lines2 = lines;
    beforeAll(async () => {
      ddl = (await import("postgres")).default(process.env.DATABASE_URL as string, { max: 1 });
      // What #366 left behind (and 0041 deliberately keeps): columns, tables. The stale CHECKs are gone, as after the real migration.
      await ddl.unsafe(`ALTER TABLE agent_roles ADD COLUMN IF NOT EXISTS resource_kind text DEFAULT 'node' NOT NULL, ADD COLUMN IF NOT EXISTS owner_user_id text`);
      await ddl.unsafe(`ALTER TABLE agent_principals ADD COLUMN IF NOT EXISTS owner_user_id text`);
      await ddl.unsafe(`CREATE TABLE IF NOT EXISTS agent_claims (id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL, agent_user_id text NOT NULL, created_at timestamptz DEFAULT now() NOT NULL, expires_at timestamptz NOT NULL)`);
      await ddl.unsafe(`CREATE TABLE IF NOT EXISTS agent_spawn_grants (id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL, issuer_user_id text NOT NULL, token_hash text NOT NULL, expires_at timestamptz NOT NULL)`);
    });
    afterAll(async () => {
      await ddl.unsafe(`DROP TABLE IF EXISTS agent_claims, agent_spawn_grants`);
      await ddl.unsafe(`ALTER TABLE agent_principals DROP COLUMN IF EXISTS owner_user_id`);
      await ddl.unsafe(`ALTER TABLE agent_roles DROP COLUMN IF EXISTS resource_kind, DROP COLUMN IF EXISTS owner_user_id`);
      await ddl.end({ timeout: 1 });
    });

    it("a freshly registered agent's ask is 201 with approvalUrl for a node scope and an account scope, and lists as pending; the failure class would be logged", async () => {
      // Ordinary pending node asks from other agents (old shape: no link), so the global and per-agent counts are in play.
      const others: string[] = [];
      for (let i = 0; i < 3; i++) {
        const id = await mkAgent(`pending-${i}`);
        others.push(id);
        await service`INSERT INTO agent_roles (principal_user_id, scope, approved_by, requested_by) VALUES (${id}, 'edo:write', NULL, ${id})`;
      }
      const fresh = await mkUser("fresh-agent");
      await service`INSERT INTO agent_principals (kind, slug, user_id) VALUES ('external', NULL, ${fresh})`;
      as(fresh, "bearer");
      const node = await ask("knowledge:read", { "x-forwarded-host": "node.example", "x-forwarded-proto": "https" });
      expect(node.status).toBe(201);
      expect(await node.json()).toMatchObject({ scope: "knowledge:read", state: "pending", created: true, approvalUrl: expect.stringMatching(/^https:\/\/node\.example\/admin\/ai-access#agent-request=[\w-]{43}$/) });
      const account = await ask("account:read", { "x-forwarded-host": "node.example", "x-forwarded-proto": "https" });
      expect(account.status).toBe(201);
      expect(await account.json()).toMatchObject({ scope: "account:read", state: "pending", created: true, approvalUrl: expect.stringMatching(/^https:\/\/node\.example\/profile#agent-request=[\w-]{43}$/) });
      const listed = (await (await mine()).json()) as { requests: Array<{ scope: string; state: string; accountId: string | null }> };
      expect(listed.requests.map((r) => `${r.scope}:${r.state}`).sort()).toEqual(["account:read:pending", "knowledge:read:pending"]);
      // Neither the happy path nor the other agents' rows logged an unavailable event.
      expect(lines2.filter((l) => l.event === "agent.roles.unavailable")).toEqual([]);
    });

    it("a failure the route turns into a 503 is LOGGED with its class (name, code, constraint, table, column) and never a message or token", async () => {
      const broken = createAgentToolAuthority({
        sql: Object.assign(
          (() => Promise.reject(Object.assign(new Error("duplicate key value violates (link_hash)=(SECRET-HASH)"), { name: "PostgresError", code: "23505", constraint_name: "agent_roles_link_hash_unique", table_name: "agent_roles", column_name: "link_hash" }))) as never,
          { begin: async () => { throw Object.assign(new Error("Key (link_hash)=(SECRET-HASH) already exists"), { name: "PostgresError", code: "23505", constraint_name: "agent_roles_link_hash_unique", table_name: "agent_roles", column_name: "link_hash" }); } }
        ) as unknown as AgentAuthoritySql,
        nodeAdmin: { check: async () => ({ ok: false as const, errorCode: "authz_denied" as const }) },
        log: (holder.container as { log: never }).log,
        toolBundle: [...CORE_TOOL_BUNDLE],
      });
      const before = lines2.length;
      const saved = holder.container as Record<string, unknown>;
      holder.container = { ...saved, agentAuthority: broken };
      try {
        as(await mkAgent("logged-failure"), "bearer");
        const res = await ask("knowledge:read");
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: "authz_unavailable" });
      } finally {
        holder.container = saved;
      }
      const logged = lines2.slice(before).filter((l) => l.event === "agent.roles.unavailable");
      expect(logged.length).toBeGreaterThanOrEqual(1);
      expect(logged).toContainEqual(expect.objectContaining({ routeId: "agent.access.requests.create", errorName: "PostgresError", errorCode: "23505", constraint: "agent_roles_link_hash_unique", table: "agent_roles", column: "link_hash" }));
      expect(JSON.stringify(logged)).not.toMatch(/SECRET-HASH|duplicate key|already exists/);
    });
  });
});

// The account grant suites (task.5465) run here, after the open-ask cap test above, because both touch the node-wide pending count.
runAccountGrantSuites();
