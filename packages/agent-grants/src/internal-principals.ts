// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants` internal principals
 * Purpose: Seeded internal agent principals and deterministic catalog auto-sync helpers (`slug -> user_id`).
 * Scope: Deterministic UUIDs, slugs, and Web Crypto / neutral-safe SQL sync helpers. No authorization logic.
 * Invariants: Legacy IDs match the rows `migrations/agent_authority.sql` seeds. Each user has no credential, and AGENT_WALLET_IS_NOT_A_PAYEE
 *   keeps any wallet it binds out of payouts. `ensureInternalPrincipal` and `syncInternalPrincipals` never create credentials or grant rows.
 * Side-effects: IO only in `ensureInternalPrincipal` and `syncInternalPrincipals` (service-role database reads/writes)
 * Links: https://node-template.cognidao.org/knowledge/node-capability-grants-standard, https://node-template.cognidao.org/knowledge/agent-run-authority
 * @public
 */

import type { SqlTag } from "./postgres";

/** `node-ai`: the general node agent (brain). `prioritizer`: the mission-loop scorer (work-prioritizer). */
export const NODE_AI_PRINCIPAL_SLUG = "node-ai" as const;
export const NODE_AI_PRINCIPAL_USER_ID = "00000000-0000-4000-a000-0000000a0001" as const;
export const PRIORITIZER_PRINCIPAL_SLUG = "prioritizer" as const;
export const PRIORITIZER_PRINCIPAL_USER_ID = "00000000-0000-4000-a000-0000000a0002" as const;
export const INTERNAL_AGENT_PRINCIPALS = [
  { slug: NODE_AI_PRINCIPAL_SLUG, userId: NODE_AI_PRINCIPAL_USER_ID },
  { slug: PRIORITIZER_PRINCIPAL_SLUG, userId: PRIORITIZER_PRINCIPAL_USER_ID },
] as const;

/** Canonical slug shape for internal catalog principals (1..48 chars, lowercase kebab-case). */
export const INTERNAL_PRINCIPAL_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const textEncoder = new TextEncoder();

function assertValidInternalSlug(slug: string): void {
  if (slug.length < 1 || slug.length > 48 || !INTERNAL_PRINCIPAL_SLUG_RE.test(slug)) {
    throw new TypeError(`Invalid internal principal slug: ${slug}`);
  }
}

/** Deterministic `users.id` for an internal catalog principal slug (preserves legacy seeded UUIDs). */
export async function internalPrincipalId(slug: string): Promise<string> {
  assertValidInternalSlug(slug);
  if (slug === NODE_AI_PRINCIPAL_SLUG) return NODE_AI_PRINCIPAL_USER_ID;
  if (slug === PRIORITIZER_PRINCIPAL_SLUG) return PRIORITIZER_PRINCIPAL_USER_ID;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", textEncoder.encode(`cogni-internal-principal\u0000${slug}`))
  );
  const b = digest.slice(0, 16);
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const hex = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Ensure one internal principal row exists inside a service-role transaction.
 * Throws `internal_principal_slug_conflict` when the slug collides with a non-internal row or is missing after insert.
 */
export async function ensureInternalPrincipal(tx: SqlTag, slug: string): Promise<string> {
  assertValidInternalSlug(slug);
  const existing = (await tx`
    SELECT user_id FROM agent_principals
    WHERE kind = 'internal' AND slug = ${slug}
    LIMIT 1`) as ReadonlyArray<{ user_id: string }>;
  if (existing[0]) return String(existing[0].user_id);

  const userId = await internalPrincipalId(slug);
  await tx`INSERT INTO users (id, name) VALUES (${userId}, ${slug}) ON CONFLICT (id) DO NOTHING`;
  await tx`
    INSERT INTO agent_principals (user_id, kind, slug)
    VALUES (${userId}, 'internal', ${slug})
    ON CONFLICT DO NOTHING`;
  const reread = (await tx`
    SELECT user_id, kind FROM agent_principals
    WHERE slug = ${slug}
    LIMIT 1`) as ReadonlyArray<{ user_id: string; kind: string }>;
  const row = reread[0];
  if (!row || row.kind !== "internal") {
    throw new Error("internal_principal_slug_conflict");
  }
  return String(row.user_id);
}

/** Read-first batch sync for declared internal principal slugs. Performs zero writes when all rows already exist. */
export async function syncInternalPrincipals(
  sql: SqlTag & { begin<T>(fn: (tx: SqlTag) => Promise<T>): Promise<T> },
  slugs: readonly string[]
): Promise<Map<string, string>> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const slug of slugs) {
    assertValidInternalSlug(slug);
    if (seen.has(slug)) continue;
    seen.add(slug);
    unique.push(slug);
  }
  const resolved = new Map<string, string>();
  if (unique.length === 0) return resolved;

  const existing = (await sql`
    SELECT slug, user_id FROM agent_principals
    WHERE kind = 'internal' AND slug = ANY(${unique})`) as ReadonlyArray<{ slug: string; user_id: string }>;
  for (const row of existing) {
    resolved.set(String(row.slug), String(row.user_id));
  }
  const missing = unique.filter((slug) => !resolved.has(slug));
  if (missing.length === 0) return resolved;

  await sql.begin(async (tx) => {
    for (const slug of missing) {
      resolved.set(slug, await ensureInternalPrincipal(tx, slug));
    }
  });
  return resolved;
}
