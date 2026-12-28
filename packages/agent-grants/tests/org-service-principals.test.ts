// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants/tests/org-service-principals`
 * Purpose: Regression test for `bug.0124`: connecting or reconnecting an org provisions external service principals (`users` + `agent_principals`) for every enabled service in the same transaction before writing `org_service_principals`, with zero credential rows, while an unchanged refresh writes nothing.
 * Scope: Drives `applyStatement` over a recording fake `SqlTag`. No database, no network.
 * Side-effects: none
 * @internal
 */

import { describe, expect, it } from "vitest";
import { applyStatement } from "../src/org-accounts";
import type { OrgStatement } from "../src/org-statement";
import type { SqlTag } from "../src/postgres";
import { servicePrincipalId } from "../src/service-auth";

const ORIGIN = "https://toks5.example.com";
const A1 = "0x00000000000000000000000000000000000000a1";

const makeStatement = (over: Partial<OrgStatement> = {}): OrgStatement => ({
  origin: ORIGIN,
  nodeId: "toks5",
  dao: null,
  admins: [A1],
  services: ["node-ai", "git-review"],
  version: 1_800_000_000,
  commit: null,
  iat: 1_800_000_000,
  exp: 1_800_000_300,
  ...over,
});

function createFakeSql() {
  const users = new Map<string, string>();
  const principals = new Map<string, string>();
  const orgAccounts = new Map<
    string,
    {
      org_user_id: string;
      billing_account_id: string;
      node_id: string;
      origin: string;
      dao: string | null;
      admins: string[];
      services: string[];
      statement_version: number;
      statement_commit: string | null;
      disconnected_at: Date | null;
      suspended_at: Date | null;
      suspend_reason: string | null;
      old: boolean;
    }
  >();
  const orgServicePrincipals = new Map<string, { orgUserId: string; service: string }>();
  const queries: string[] = [];
  const credentialWrites: string[] = [];

  const tag = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?").replace(/\s+/g, " ").trim();
    queries.push(text);
    if (text.includes("agent_credentials")) {
      credentialWrites.push(text);
      return [];
    }
    if (text.includes("pg_advisory_xact_lock")) return [];
    if (text.startsWith("SELECT user_id FROM agent_principals WHERE owner_source_kind =")) {
      return [];
    }
    if (text.startsWith("SELECT org_user_id, billing_account_id, node_id, origin")) {
      if (text.includes("WHERE origin =")) {
        const origin = String(values[0]);
        const row = [...orgAccounts.values()].find((r) => r.origin === origin);
        return row ? [row] : [];
      }
      const orgUserId = String(values[0]);
      const row = orgAccounts.get(orgUserId);
      return row ? [row] : [];
    }
    if (text.startsWith("SELECT 1 AS taken FROM org_accounts")) return [];
    if (text.startsWith("SELECT id FROM billing_accounts")) return [];
    if (text.startsWith("INSERT INTO users (id, name)")) {
      const id = String(values[0]);
      const name = String(values[1]);
      if (!users.has(id)) users.set(id, name);
      return [];
    }
    if (text.startsWith("INSERT INTO agent_principals (kind, user_id")) {
      if (text.includes("'external'")) {
        principals.set(String(values[0]), "external");
      } else {
        principals.set(String(values[0]), String(values[1] ?? "org"));
      }
      return [];
    }
    if (text.startsWith("INSERT INTO billing_accounts")) return [];
    if (text.startsWith("INSERT INTO virtual_keys")) return [];
    if (text.startsWith("DELETE FROM org_service_principals")) {
      const orgUserId = String(values[0]);
      const keep = new Set((values[1] as string[]) ?? []);
      for (const [id, entry] of orgServicePrincipals) {
        if (entry.orgUserId === orgUserId && !keep.has(entry.service)) {
          orgServicePrincipals.delete(id);
        }
      }
      return [];
    }
    if (text.startsWith("INSERT INTO org_service_principals")) {
      const orgUserId = String(values[0]);
      const ids = values[1] as string[];
      const services = values[2] as string[];
      for (let i = 0; i < services.length; i += 1) {
        orgServicePrincipals.set(String(ids[i]), { orgUserId, service: String(services[i]) });
      }
      return [];
    }
    if (text.startsWith("INSERT INTO org_accounts")) {
      orgAccounts.set(String(values[0]), {
        org_user_id: String(values[0]),
        billing_account_id: String(values[1]),
        node_id: String(values[2]),
        origin: String(values[3]),
        dao: (values[4] as string | null) ?? null,
        admins: [...(values[5] as string[])],
        services: [...(values[6] as string[])],
        statement_version: Number(values[7]),
        statement_commit: (values[8] as string | null) ?? null,
        disconnected_at: null,
        suspended_at: null,
        suspend_reason: null,
        old: false,
      });
      return [];
    }
    if (text.startsWith("UPDATE org_accounts")) return [];
    if (text.startsWith("INSERT INTO org_events")) return [];
    return [];
  }) as unknown as SqlTag;

  return { tag, users, principals, orgAccounts, orgServicePrincipals, queries, credentialWrites };
}

describe("applyStatement service principal provisioning (bug.0124)", () => {
  it("creates users and external agent_principals for every enabled service on connect with zero credentials", async () => {
    const db = createFakeSql();
    const res = await applyStatement(db.tag, makeStatement(), "connect");
    expect(res?.applied).toBe(true);

    for (const service of ["node-ai", "git-review"]) {
      const id = await servicePrincipalId({ issuer: ORIGIN, service });
      expect(db.users.get(id)).toBe(`${service}@toks5.example.com`);
      expect(db.principals.get(id)).toBe("external");
      expect(db.orgServicePrincipals.get(id)).toEqual({ orgUserId: res?.orgUserId, service });
    }
    expect(db.credentialWrites).toEqual([]);
  });

  it("self-heals missing external principals on reconnect, while an unchanged refresh writes nothing", async () => {
    const db = createFakeSql();
    await applyStatement(db.tag, makeStatement(), "connect");
    const aiId = await servicePrincipalId({ issuer: ORIGIN, service: "node-ai" });
    db.users.delete(aiId);
    db.principals.delete(aiId);

    // Unchanged refresh writes nothing (preserves no-op refresh invariant).
    db.queries.length = 0;
    const refreshed = await applyStatement(db.tag, makeStatement({ version: 1_800_000_000 }), "refresh");
    expect(refreshed?.applied).toBe(true);
    expect(db.principals.has(aiId)).toBe(false);
    expect(db.queries.some((q) => q.startsWith("INSERT INTO"))).toBe(false);

    // Reconnect re-runs syncServicePrincipals and recreates the missing external principal.
    const reconnected = await applyStatement(db.tag, makeStatement({ version: 1_800_000_010 }), "connect");
    expect(reconnected?.applied).toBe(true);
    expect(db.users.get(aiId)).toBe("node-ai@toks5.example.com");
    expect(db.principals.get(aiId)).toBe("external");
    expect(db.credentialWrites).toEqual([]);
  });
});
