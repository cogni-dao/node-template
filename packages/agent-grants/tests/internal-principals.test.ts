// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants/tests/internal-principals`
 * Purpose: Guards deterministic internal catalog principal IDs and read-first idempotent sync (task.0335).
 * Scope: Fake SQL tag; no database, no network.
 * Links: ../src/internal-principals.ts, https://node-template.cognidao.org/knowledge/agent-run-authority
 */

import { describe, expect, it } from "vitest";

import {
  ensureInternalPrincipal,
  INTERNAL_AGENT_PRINCIPALS,
  internalPrincipalId,
  NODE_AI_PRINCIPAL_SLUG,
  NODE_AI_PRINCIPAL_USER_ID,
  PRIORITIZER_PRINCIPAL_SLUG,
  PRIORITIZER_PRINCIPAL_USER_ID,
  syncInternalPrincipals,
} from "../src/internal-principals";
import type { SqlTag } from "../src/postgres";

function makeFakeDb(initial: Array<{ user_id: string; kind: string; slug: string }> = []) {
  const rows = initial.map((r) => ({ ...r }));
  const users = new Map<string, string>(initial.map((r) => [r.user_id, r.slug]));
  const writes: string[] = [];
  let begins = 0;

  const exec = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?").replace(/\s+/g, " ").trim();
    if (sql.startsWith("SELECT slug, user_id FROM agent_principals")) {
      const wanted = (values[0] as string[]) ?? [];
      return rows.filter((r) => r.kind === "internal" && wanted.includes(r.slug)).map(({ slug, user_id }) => ({ slug, user_id }));
    }
    if (sql.startsWith("SELECT user_id FROM agent_principals")) {
      const slug = String(values[0]);
      return rows.filter((r) => r.kind === "internal" && r.slug === slug).map(({ user_id }) => ({ user_id }));
    }
    if (sql.startsWith("SELECT user_id, kind FROM agent_principals")) {
      const slug = String(values[0]);
      return rows.filter((r) => r.slug === slug).map(({ user_id, kind }) => ({ user_id, kind }));
    }
    if (sql.startsWith("INSERT INTO users")) {
      writes.push("users");
      const [id, name] = values as [string, string];
      if (!users.has(id)) users.set(id, name);
      return [];
    }
    if (sql.startsWith("INSERT INTO agent_principals")) {
      writes.push("agent_principals");
      const [user_id, slug] = values as [string, string];
      if (!rows.some((r) => r.slug === slug || r.user_id === user_id)) {
        rows.push({ user_id, kind: "internal", slug });
      }
      return [];
    }
    writes.push(sql);
    return [];
  };

  const sql = Object.assign(exec as unknown as SqlTag, {
    begin: async <T>(fn: (tx: SqlTag) => Promise<T>): Promise<T> => {
      begins += 1;
      const snapRows = rows.map((r) => ({ ...r }));
      const snapUsers = new Map(users);
      try {
        return await fn(exec as unknown as SqlTag);
      } catch (err) {
        rows.splice(0, rows.length, ...snapRows);
        users.clear();
        for (const [k, v] of snapUsers) users.set(k, v);
        throw err;
      }
    },
  });

  return { sql, rows, users, writes, getBegins: () => begins };
}

describe("internal-principals auto-sync", () => {
  it("preserves legacy seeded UUIDs and INTERNAL_AGENT_PRINCIPALS", async () => {
    expect(INTERNAL_AGENT_PRINCIPALS).toEqual([
      { slug: NODE_AI_PRINCIPAL_SLUG, userId: NODE_AI_PRINCIPAL_USER_ID },
      { slug: PRIORITIZER_PRINCIPAL_SLUG, userId: PRIORITIZER_PRINCIPAL_USER_ID },
    ]);
    expect(await internalPrincipalId(NODE_AI_PRINCIPAL_SLUG)).toBe(NODE_AI_PRINCIPAL_USER_ID);
    expect(await internalPrincipalId(PRIORITIZER_PRINCIPAL_SLUG)).toBe(PRIORITIZER_PRINCIPAL_USER_ID);
  });

  it("derives deterministic v4-shaped UUIDs for new slugs and rejects invalid slugs", async () => {
    const a = await internalPrincipalId("cli-developer");
    const b = await internalPrincipalId("cli-developer");
    const c = await internalPrincipalId("cli-knowledge-reviewer");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    for (const bad of ["", "Upper", "bad_slug", "-lead", "trail-", "a".repeat(49)]) {
      await expect(internalPrincipalId(bad)).rejects.toBeInstanceOf(TypeError);
    }
  });

  it("performs zero writes when all declared slugs already exist and never touches credentials or grants", async () => {
    const devId = await internalPrincipalId("cli-developer");
    const db = makeFakeDb([{ user_id: devId, kind: "internal", slug: "cli-developer" }]);
    const res = await syncInternalPrincipals(db.sql, ["cli-developer", "cli-developer"]);
    expect(res.get("cli-developer")).toBe(devId);
    expect(db.getBegins()).toBe(0);
    expect(db.writes).toEqual([]);
  });

  it("inserts only missing slugs in one transaction with zero credential or role writes", async () => {
    const devId = await internalPrincipalId("cli-developer");
    const revId = await internalPrincipalId("cli-knowledge-reviewer");
    const db = makeFakeDb([{ user_id: devId, kind: "internal", slug: "cli-developer" }]);
    const res = await syncInternalPrincipals(db.sql, ["cli-developer", "cli-knowledge-reviewer", "cli-knowledge-reviewer"]);
    expect(res.get("cli-developer")).toBe(devId);
    expect(res.get("cli-knowledge-reviewer")).toBe(revId);
    expect(db.getBegins()).toBe(1);
    expect(db.writes).toEqual(["users", "agent_principals"]);
    expect(db.rows).toHaveLength(2);
  });

  it("throws internal_principal_slug_conflict and rolls back users insert on non-internal collision", async () => {
    const db = makeFakeDb([{ user_id: "existing-ext-id", kind: "external", slug: "cli-developer" }]);
    await expect(syncInternalPrincipals(db.sql, ["cli-developer"])).rejects.toThrow("internal_principal_slug_conflict");
    expect(db.users.size).toBe(1);
  });

  it("throws internal_principal_slug_conflict when re-read row is missing after conflict-ignored insert", async () => {
    const fakeTx = (async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      if (sql.includes("SELECT")) return [];
      return [];
    }) as unknown as SqlTag;
    await expect(ensureInternalPrincipal(fakeTx, "cli-developer")).rejects.toThrow("internal_principal_slug_conflict");
  });
});
