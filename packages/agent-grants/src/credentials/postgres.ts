// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants/credentials` Postgres store
 * Purpose: `CredentialStore` over an injected postgres.js-style client, against `agent_credentials` and `agent_stops`.
 * Scope: Raw SQL. The package never creates a client, switches a role or runs a schema (the node owns the migration;
 *   the template is `migrations/agent_credentials.sql`).
 * Invariants:
 *   - SERVICE_ROLE_ONLY: `agent_credentials` and `agent_stops` have FORCE RLS and no policy; only a BYPASSRLS connection reads or writes them.
 *   - STATE_IS_DERIVED: the SQL function `agent_credential_state(row)` is the one derivation, read against `now()`.
 *     The app clock is never read.
 *   - FAIL_CLOSED_ON_WRONG_ROLE: every store call first verifies, once per store instance, that the connection role bypasses RLS
 *     (`rolbypassrls` or superuser). Under FORCE RLS with no policy a role that does not bypass sees ZERO rows, so `everConfirmed` would read
 *     false and the v1 supersession gate would silently turn off. Instead every call throws, so the service answers unavailable (503).
 *   - GLOBAL_LOCK_ORDER: every mutating transaction reads immutable `user_id` first if needed, then acquires
 *     `pg_advisory_xact_lock(hashtext(userId))` -> `agent_stops` -> `agent_credentials` (predecessor before successor, or `ORDER BY id FOR UPDATE` on bulk revokes).
 *   - NO_V1_REVIVAL: `everConfirmed(userId)` checks any confirmed credential row OR any `agent_stops` row (lifted or not), so lifting a stop never revives a legacy signed v1 key.
 * Side-effects: IO
 * @public
 */

import type { SqlTag } from "../postgres";
import type {
  ActiveMintResult,
  ConfirmResult,
  CredentialCreatedFrom,
  CredentialListResult,
  CredentialLookup,
  CredentialPolicy,
  CredentialState,
  CredentialStore,
  HasRoles,
  IssueResult,
  LiftStopResult,
  PrincipalCheckRefusal,
  StopPrincipalResult,
} from "./types";

/** A postgres.js `Sql`: a tagged template that can also open a transaction. */
export interface CredentialSql extends SqlTag {
  begin<T>(fn: (tx: SqlTag) => Promise<T>): Promise<T>;
}

const iso = (value: unknown): string => {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : "";
};
const isoOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : iso(value));
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
const MAX_STOP_REASON_CHARS = 500;
const LIST_LIMIT = 50;

/** The `agent_roles` read (node-template): an approved, unrevoked role row. Kept exported for callers that still reference it. */
export const agentRolesHasRoles =
  (client: SqlTag): HasRoles =>
  async (userId) => {
    const rows = await client`
      SELECT EXISTS (SELECT 1 FROM agent_roles r WHERE r.principal_user_id = ${userId}
                       AND r.approved_by IS NOT NULL AND r.revoked_at IS NULL) AS has_roles`;
    return rows[0]?.has_roles === true;
  };

export interface PostgresCredentialStoreOptions {
  /** Optional legacy node role read. Retained for caller compatibility; v2 upgrades are no longer blocked on GitHub binding. */
  readonly hasRoles?: HasRoles;
}

export function createPostgresCredentialStore(client: CredentialSql, _options?: PostgresCredentialStoreOptions): CredentialStore {
  // Cached per store instance, success only: a wrong role keeps failing every call and is re-checked, never cached as fine.
  let bypassVerified: Promise<void> | undefined;
  const assertBypassRls = (): Promise<void> => {
    bypassVerified ??= (async () => {
      const rows = await client`SELECT (rolbypassrls OR rolsuper) AS bypass FROM pg_roles WHERE rolname = current_user`;
      if (rows[0]?.bypass !== true) throw new Error("credential store role lacks BYPASSRLS");
    })().catch((error) => {
      bypassVerified = undefined;
      throw error;
    });
    return bypassVerified;
  };

  const lockUser = async (tx: SqlTag, userId: string): Promise<void> => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
  };

  const checkExternalPrincipal = async (tx: SqlTag, userId: string): Promise<PrincipalCheckRefusal | null> => {
    const facts = await tx`
      SELECT (SELECT p.kind FROM agent_principals p WHERE p.user_id = u.id) AS kind
      FROM users u WHERE u.id = ${userId}`;
    const f = facts[0];
    if (!f) return "unknown_user";
    if (!f.kind) return "wallet_user";
    if (f.kind === "internal") return "internal_principal";
    return null;
  };

  const hasActiveStop = async (tx: SqlTag, userId: string): Promise<boolean> => {
    const rows = await tx`SELECT 1 AS stopped FROM agent_stops WHERE user_id = ${userId} AND lifted_at IS NULL LIMIT 1`;
    return rows.length > 0;
  };

  const insertPending = async (
    tx: SqlTag,
    row: { userId: string; tokenHash: string; createdFrom: string; predecessorId: string | null; policy: CredentialPolicy }
  ): Promise<IssueResult> => {
    const { userId, tokenHash, createdFrom, predecessorId, policy: p } = row;
    const rows = await tx`
      INSERT INTO agent_credentials (user_id, token_hash, created_from, predecessor_id, expires_at, renew_until, pending_expires_at)
      VALUES (${userId}, ${tokenHash}, ${createdFrom}, ${predecessorId},
        now() + (${p.ttlSec}::int * interval '1 second'),
        now() + ((${p.ttlSec}::int + ${p.renewWindowSec}::int) * interval '1 second'),
        now() + (${p.pendingSec}::int * interval '1 second'))
      RETURNING id, pending_expires_at`;
    return { ok: true, credentialId: text(rows[0]?.id), userId, pendingExpiresAt: iso(rows[0]?.pending_expires_at) };
  };

  const insertActive = async (
    tx: SqlTag,
    row: { userId: string; tokenHash: string; createdFrom: "register" | "recovery_grant"; policy: CredentialPolicy }
  ): Promise<ActiveMintResult> => {
    const { userId, tokenHash, createdFrom, policy: p } = row;
    const rows = await tx`
      INSERT INTO agent_credentials (user_id, token_hash, created_from, predecessor_id, expires_at, renew_until, pending_expires_at, confirmed_at)
      VALUES (${userId}, ${tokenHash}, ${createdFrom}, NULL,
        now() + (${p.ttlSec}::int * interval '1 second'),
        now() + ((${p.ttlSec}::int + ${p.renewWindowSec}::int) * interval '1 second'),
        NULL, now())
      RETURNING id, expires_at, renew_until`;
    return {
      ok: true,
      credentialId: text(rows[0]?.id),
      userId,
      expiresAt: iso(rows[0]?.expires_at),
      renewUntil: iso(rows[0]?.renew_until),
    };
  };

  const store: CredentialStore = {
    async lookup(tokenHash): Promise<CredentialLookup | null> {
      const rows = await client`
        SELECT c.id, c.user_id, u.name, c.expires_at, c.renew_until, agent_credential_state(c) AS state
        FROM agent_credentials c JOIN users u ON u.id = c.user_id
        WHERE c.token_hash = ${tokenHash}
          AND NOT EXISTS (SELECT 1 FROM agent_stops s WHERE s.user_id = c.user_id AND s.lifted_at IS NULL)`;
      const row = rows[0];
      if (!row) return null;
      return {
        credentialId: text(row.id),
        userId: text(row.user_id),
        name: typeof row.name === "string" ? row.name : null,
        state: text(row.state) as CredentialState,
        expiresAt: iso(row.expires_at),
        renewUntil: iso(row.renew_until),
      };
    },

    async everConfirmed(userId) {
      // Any stop row (lifted or not) permanently supersedes legacy signed v1 keys so liftStop cannot revive them.
      const rows = await client`
        SELECT 1 AS ok FROM agent_credentials WHERE user_id = ${userId} AND confirmed_at IS NOT NULL
        UNION ALL
        SELECT 1 AS ok FROM agent_stops WHERE user_id = ${userId}
        LIMIT 1`;
      return rows.length > 0;
    },

    issueInitial: ({ userId, tokenHash, policy }) =>
      client.begin(async (tx): Promise<ActiveMintResult> => {
        await lockUser(tx, userId);
        const refusal = await checkExternalPrincipal(tx, userId);
        if (refusal) return { ok: false, reason: refusal };
        if (await hasActiveStop(tx, userId)) return { ok: false, reason: "principal_stopped" };
        return insertActive(tx, { userId, tokenHash, createdFrom: "register", policy });
      }),

    issueUpgrade: ({ userId, tokenHash, policy }) =>
      client.begin(async (tx): Promise<IssueResult> => {
        await lockUser(tx, userId);
        const refusal = await checkExternalPrincipal(tx, userId);
        if (refusal) return { ok: false, reason: refusal };
        if (await hasActiveStop(tx, userId)) return { ok: false, reason: "principal_stopped" };
        const live = await tx`
          SELECT 1 AS upgraded FROM agent_credentials c
          WHERE c.user_id = ${userId} AND agent_credential_state(c) IN ('active', 'renew_only') LIMIT 1`;
        if (live.length > 0) return { ok: false, reason: "already_upgraded" };
        await tx`
          UPDATE agent_credentials SET revoked_at = now(), revoked_reason = 'superseded'
          WHERE user_id = ${userId} AND created_from = 'key_upgrade' AND confirmed_at IS NULL AND revoked_at IS NULL`;
        return insertPending(tx, { userId, tokenHash, createdFrom: "key_upgrade", predecessorId: null, policy });
      }),

    issueSuccessor: ({ predecessorId, tokenHash, policy }) =>
      client.begin(async (tx): Promise<IssueResult> => {
        // Read immutable user_id first so every mutation acquires advisory(userId) -> agent_stops -> agent_credentials.
        const owner = await tx`SELECT user_id FROM agent_credentials WHERE id = ${predecessorId}`;
        const userId = text(owner[0]?.user_id);
        if (!userId) return { ok: false, reason: "not_rotatable" };
        await lockUser(tx, userId);
        if (await hasActiveStop(tx, userId)) return { ok: false, reason: "principal_stopped" };
        const pred = await tx`
          SELECT c.user_id, agent_credential_state(c) AS state FROM agent_credentials c WHERE c.id = ${predecessorId} FOR UPDATE`;
        const state = pred[0]?.state;
        if (state !== "active" && state !== "renew_only") return { ok: false, reason: "not_rotatable" };
        await tx`
          UPDATE agent_credentials SET revoked_at = now(), revoked_reason = 'superseded'
          WHERE predecessor_id = ${predecessorId} AND confirmed_at IS NULL AND revoked_at IS NULL`;
        return insertPending(tx, { userId, tokenHash, createdFrom: "rotation", predecessorId, policy });
      }),

    confirm: ({ credentialId, policy: p }) =>
      client.begin(async (tx): Promise<ConfirmResult> => {
        // Global lock order: read immutable owner/predecessor link, lock advisory(userId), check agent_stops, then predecessor -> successor.
        const link = await tx`SELECT predecessor_id, user_id FROM agent_credentials WHERE id = ${credentialId}`;
        const userId = text(link[0]?.user_id);
        if (!userId) return { ok: false, reason: "not_found" };
        const predecessorId = textOrNull(link[0]?.predecessor_id);
        await lockUser(tx, userId);
        if (await hasActiveStop(tx, userId)) return { ok: false, reason: "principal_stopped" };
        if (predecessorId) await tx`SELECT 1 FROM agent_credentials WHERE id = ${predecessorId} FOR UPDATE`;
        const rows = await tx`
          SELECT c.user_id, c.expires_at, c.renew_until, agent_credential_state(c) AS state
          FROM agent_credentials c WHERE c.id = ${credentialId} FOR UPDATE`;
        const row = rows[0];
        if (!row) return { ok: false, reason: "not_found" };
        const done = (status: "confirmed" | "already_active", r: Record<string, unknown>): ConfirmResult => ({
          ok: true,
          status,
          userId: text(row.user_id),
          expiresAt: iso(r.expires_at),
          renewUntil: iso(r.renew_until),
        });
        switch (row.state) {
          case "revoked":
            return { ok: false, reason: "revoked" };
          case "pending_expired":
          case "expired":
            return { ok: false, reason: "expired" };
          case "active":
          case "renew_only":
            return done("already_active", row);
          default: {
            if (predecessorId) {
              const pred = await tx`SELECT revoked_at FROM agent_credentials WHERE id = ${predecessorId}`;
              if (pred[0]?.revoked_at) return { ok: false, reason: "predecessor_revoked" };
            }
            const updated = await tx`
              UPDATE agent_credentials SET confirmed_at = now(),
                expires_at = now() + (${p.ttlSec}::int * interval '1 second'),
                renew_until = now() + ((${p.ttlSec}::int + ${p.renewWindowSec}::int) * interval '1 second')
              WHERE id = ${credentialId} RETURNING expires_at, renew_until`;
            if (predecessorId) {
              await tx`UPDATE agent_credentials SET revoked_at = now(), revoked_reason = 'rotated'
                WHERE id = ${predecessorId} AND revoked_at IS NULL`;
            }
            return done("confirmed", updated[0] ?? {});
          }
        }
      }),

    revoke: ({ credentialId, userId, reason, revokedBy }) =>
      client.begin(async (tx) => {
        await lockUser(tx, userId);
        const revoked = await tx`
          UPDATE agent_credentials SET revoked_at = now(), revoked_reason = ${reason}, revoked_by = ${revokedBy}
          WHERE id = ${credentialId} AND user_id = ${userId} AND revoked_at IS NULL RETURNING id`;
        if (revoked.length === 0) return false;
        // A pending successor must not outlive the key that would have been replaced.
        await tx`
          UPDATE agent_credentials SET revoked_at = now(), revoked_reason = 'predecessor_revoked', revoked_by = ${revokedBy}
          WHERE predecessor_id = ${credentialId} AND confirmed_at IS NULL AND revoked_at IS NULL`;
        return true;
      }),

    async listForUser(userId): Promise<CredentialListResult> {
      const [rows, stops] = await Promise.all([
        client`
          SELECT c.id, c.created_from, c.issued_at, c.expires_at, c.renew_until, c.confirmed_at, c.revoked_at, c.revoked_reason,
                 agent_credential_state(c) AS state
          FROM agent_credentials c
          WHERE c.user_id = ${userId}
          ORDER BY c.issued_at DESC, c.id DESC
          LIMIT ${LIST_LIMIT}`,
        client`SELECT 1 AS stopped FROM agent_stops WHERE user_id = ${userId} AND lifted_at IS NULL LIMIT 1`,
      ]);
      return {
        credentials: rows.map((row) => ({
          credentialId: text(row.id),
          state: text(row.state) as CredentialState,
          createdFrom: text(row.created_from) as CredentialCreatedFrom,
          issuedAt: iso(row.issued_at),
          expiresAt: iso(row.expires_at),
          renewUntil: iso(row.renew_until),
          confirmedAt: isoOrNull(row.confirmed_at),
          revokedAt: isoOrNull(row.revoked_at),
          revokedReason: textOrNull(row.revoked_reason),
        })),
        stopped: stops.length > 0,
      };
    },

    revokeAllForPrincipal: ({ userId, stoppedBy, reason }) => {
      const trimmed = typeof reason === "string" ? reason.trim() : "";
      if (trimmed.length === 0 || trimmed.length > MAX_STOP_REASON_CHARS) {
        return Promise.resolve({ ok: false, reason: "invalid_reason" } satisfies StopPrincipalResult);
      }
      return client.begin(async (tx): Promise<StopPrincipalResult> => {
        await lockUser(tx, userId);
        const refusal = await checkExternalPrincipal(tx, userId);
        if (refusal) return { ok: false, reason: refusal };
        const stopped = await tx`
          INSERT INTO agent_stops (user_id, stopped_at, stopped_by, reason, lifted_at, lifted_by)
          VALUES (${userId}, now(), ${stoppedBy}, ${trimmed}, NULL, NULL)
          ON CONFLICT (user_id) DO UPDATE
            SET stopped_at = now(), stopped_by = EXCLUDED.stopped_by, reason = EXCLUDED.reason, lifted_at = NULL, lifted_by = NULL
          RETURNING stopped_at`;
        await tx`SELECT id FROM agent_credentials WHERE user_id = ${userId} AND revoked_at IS NULL ORDER BY id FOR UPDATE`;
        const revoked = await tx`
          UPDATE agent_credentials SET revoked_at = now(), revoked_reason = 'admin_stop', revoked_by = ${stoppedBy}
          WHERE user_id = ${userId} AND revoked_at IS NULL
          RETURNING id`;
        return {
          ok: true,
          userId,
          revokedCount: revoked.length,
          stoppedAt: iso(stopped[0]?.stopped_at),
          reason: trimmed,
        };
      });
    },

    liftStop: ({ userId, liftedBy }) =>
      client.begin(async (tx): Promise<LiftStopResult> => {
        await lockUser(tx, userId);
        const refusal = await checkExternalPrincipal(tx, userId);
        if (refusal) return { ok: false, reason: refusal };
        const rows = await tx`
          UPDATE agent_stops SET lifted_at = now(), lifted_by = ${liftedBy}
          WHERE user_id = ${userId} AND lifted_at IS NULL
          RETURNING user_id`;
        return { ok: true, userId, lifted: rows.length > 0 };
      }),

    issueAdminReset: ({ userId, tokenHash, issuedBy, policy }) =>
      client.begin(async (tx): Promise<ActiveMintResult> => {
        await lockUser(tx, userId);
        const refusal = await checkExternalPrincipal(tx, userId);
        if (refusal) return { ok: false, reason: refusal };
        if (await hasActiveStop(tx, userId)) return { ok: false, reason: "principal_stopped" };
        await tx`SELECT id FROM agent_credentials WHERE user_id = ${userId} AND revoked_at IS NULL ORDER BY id FOR UPDATE`;
        await tx`
          UPDATE agent_credentials SET revoked_at = now(), revoked_reason = 'admin_reset', revoked_by = ${issuedBy}
          WHERE user_id = ${userId} AND revoked_at IS NULL`;
        return insertActive(tx, { userId, tokenHash, createdFrom: "recovery_grant", policy });
      }),
  };

  // Every call verifies the role first. A failure throws, so `verifyBearer` answers unavailable and the service functions throw
  // `CredentialStoreUnavailableError`: 503, never 401, never a silent pass.
  const guard =
    <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await assertBypassRls();
      return call(...args);
    };
  return {
    lookup: guard(store.lookup),
    issueInitial: guard(store.issueInitial),
    issueUpgrade: guard(store.issueUpgrade),
    issueSuccessor: guard(store.issueSuccessor),
    confirm: guard(store.confirm),
    everConfirmed: guard(store.everConfirmed),
    revoke: guard(store.revoke),
    listForUser: guard(store.listForUser),
    revokeAllForPrincipal: guard(store.revokeAllForPrincipal),
    liftStop: guard(store.liftStop),
    issueAdminReset: guard(store.issueAdminReset),
  };
}
