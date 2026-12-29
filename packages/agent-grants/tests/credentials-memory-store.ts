// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
  ActiveMintResult,
  ConfirmResult,
  CredentialCreatedFrom,
  CredentialListResult,
  CredentialLookup,
  CredentialPolicy,
  CredentialState,
  CredentialStore,
  IssueResult,
  LiftStopResult,
  PrincipalCheckRefusal,
  StopPrincipalResult,
} from "../src/credentials";

interface Row {
  id: string;
  userId: string;
  tokenHash: string;
  createdFrom: CredentialCreatedFrom;
  predecessorId: string | null;
  issuedAt: number;
  expiresAt: number;
  renewUntil: number;
  pendingExpiresAt: number | null;
  confirmedAt: number | null;
  revokedAt: number | null;
  revokedReason: string | null;
}

interface StopRow {
  stoppedAt: number;
  stoppedBy: string;
  reason: string;
  liftedAt: number | null;
  liftedBy: string | null;
}

export interface MemoryUser {
  /** No principal row: a person. Every other user is an outside agent. */
  human?: boolean;
  wallet?: boolean;
  internal?: boolean;
  roles?: boolean;
  github?: boolean;
}

/**
 * In-memory store with the same semantics as the Postgres adapter's SQL: state derived from timestamps against ONE clock (the "database"
 * clock, `clock.now`), one pending successor per predecessor, confirm retires the predecessor, and `agent_stops` permanently supersedes
 * legacy v1 keys while active stops block every v2 lookup and mutation.
 */
export function memoryCredentialStore(init: { users: Record<string, MemoryUser>; failing?: boolean }) {
  const clock = { now: Date.parse("2026-11-10T12:00:00Z") };
  const rows: Row[] = [];
  const stops = new Map<string, StopRow>();
  const outage = { failing: init.failing ?? false, /** Fail only this store method (an outage AFTER a successful verify). */ failOn: null as string | null };
  let seq = 0;
  const guard = (method: string) => {
    if (outage.failing || outage.failOn === method) throw new Error("db down");
  };
  const checkPrincipal = (userId: string): PrincipalCheckRefusal | null => {
    const u = init.users[userId];
    if (!u) return "unknown_user";
    if (u.human) return "wallet_user";
    if (u.internal) return "internal_principal";
    return null;
  };
  const isStopped = (userId: string): boolean => {
    const s = stops.get(userId);
    return s !== undefined && s.liftedAt === null;
  };
  const state = (r: Row): CredentialState =>
    r.revokedAt !== null
      ? "revoked"
      : r.confirmedAt === null
        ? (r.pendingExpiresAt ?? 0) > clock.now
          ? "pending"
          : "pending_expired"
        : r.expiresAt > clock.now
          ? "active"
          : r.renewUntil > clock.now
            ? "renew_only"
            : "expired";
  const plus = (sec: number) => clock.now + sec * 1000;
  const pending = (userId: string, tokenHash: string, createdFrom: CredentialCreatedFrom, predecessorId: string | null, p: CredentialPolicy): Row => {
    const row: Row = {
      id: `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`,
      userId,
      tokenHash,
      createdFrom,
      predecessorId,
      issuedAt: clock.now,
      expiresAt: plus(p.ttlSec),
      renewUntil: plus(p.ttlSec + p.renewWindowSec),
      pendingExpiresAt: plus(p.pendingSec),
      confirmedAt: null,
      revokedAt: null,
      revokedReason: null,
    };
    rows.push(row);
    return row;
  };
  const active = (userId: string, tokenHash: string, createdFrom: "register" | "recovery_grant", p: CredentialPolicy): Row => {
    const row: Row = {
      id: `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`,
      userId,
      tokenHash,
      createdFrom,
      predecessorId: null,
      issuedAt: clock.now,
      expiresAt: plus(p.ttlSec),
      renewUntil: plus(p.ttlSec + p.renewWindowSec),
      pendingExpiresAt: null,
      confirmedAt: clock.now,
      revokedAt: null,
      revokedReason: null,
    };
    rows.push(row);
    return row;
  };
  const revokeRow = (r: Row, reason: string) => {
    r.revokedAt = clock.now;
    r.revokedReason = reason;
  };
  const iso = (ms: number) => new Date(ms).toISOString();

  const store: CredentialStore = {
    async lookup(tokenHash): Promise<CredentialLookup | null> {
      guard("lookup");
      const r = rows.find((x) => x.tokenHash === tokenHash);
      if (!r || isStopped(r.userId)) return null;
      return { credentialId: r.id, userId: r.userId, name: `name-${r.userId}`, state: state(r), expiresAt: iso(r.expiresAt), renewUntil: iso(r.renewUntil) };
    },
    async issueInitial({ userId, tokenHash, policy }): Promise<ActiveMintResult> {
      guard("issueInitial");
      const refusal = checkPrincipal(userId);
      if (refusal) return { ok: false, reason: refusal };
      if (isStopped(userId)) return { ok: false, reason: "principal_stopped" };
      const row = active(userId, tokenHash, "register", policy);
      return { ok: true, credentialId: row.id, userId, expiresAt: iso(row.expiresAt), renewUntil: iso(row.renewUntil) };
    },
    async issueUpgrade({ userId, tokenHash, policy }): Promise<IssueResult> {
      guard("issueUpgrade");
      const refusal = checkPrincipal(userId);
      if (refusal) return { ok: false, reason: refusal };
      if (isStopped(userId)) return { ok: false, reason: "principal_stopped" };
      if (rows.some((r) => r.userId === userId && ["active", "renew_only"].includes(state(r)))) return { ok: false, reason: "already_upgraded" };
      for (const r of rows)
        if (r.userId === userId && r.createdFrom === "key_upgrade" && r.confirmedAt === null && r.revokedAt === null) revokeRow(r, "superseded");
      const row = pending(userId, tokenHash, "key_upgrade", null, policy);
      return { ok: true, credentialId: row.id, userId, pendingExpiresAt: iso(row.pendingExpiresAt ?? clock.now) };
    },
    async issueSuccessor({ predecessorId, tokenHash, policy }): Promise<IssueResult> {
      guard("issueSuccessor");
      const pred = rows.find((r) => r.id === predecessorId);
      if (!pred) return { ok: false, reason: "not_rotatable" };
      if (isStopped(pred.userId)) return { ok: false, reason: "principal_stopped" };
      if (!["active", "renew_only"].includes(state(pred))) return { ok: false, reason: "not_rotatable" };
      for (const r of rows) if (r.predecessorId === predecessorId && r.confirmedAt === null && r.revokedAt === null) revokeRow(r, "superseded");
      const row = pending(pred.userId, tokenHash, "rotation", predecessorId, policy);
      return { ok: true, credentialId: row.id, userId: pred.userId, pendingExpiresAt: iso(row.pendingExpiresAt ?? clock.now) };
    },
    async confirm({ credentialId, policy }): Promise<ConfirmResult> {
      guard("confirm");
      const r = rows.find((x) => x.id === credentialId);
      if (!r) return { ok: false, reason: "not_found" };
      if (isStopped(r.userId)) return { ok: false, reason: "principal_stopped" };
      const s = state(r);
      const done = (status: "confirmed" | "already_active") => ({
        ok: true as const,
        status,
        userId: r.userId,
        expiresAt: iso(r.expiresAt),
        renewUntil: iso(r.renewUntil),
      });
      if (s === "revoked") return { ok: false, reason: "revoked" };
      if (s === "pending_expired" || s === "expired") return { ok: false, reason: "expired" };
      if (s === "active" || s === "renew_only") return done("already_active");
      const pred = r.predecessorId ? rows.find((x) => x.id === r.predecessorId) : undefined;
      if (pred?.revokedAt !== null && pred) return { ok: false, reason: "predecessor_revoked" };
      r.confirmedAt = clock.now;
      r.expiresAt = plus(policy.ttlSec);
      r.renewUntil = plus(policy.ttlSec + policy.renewWindowSec);
      if (pred) revokeRow(pred, "rotated");
      return done("confirmed");
    },
    async everConfirmed(userId) {
      guard("everConfirmed");
      return rows.some((r) => r.userId === userId && r.confirmedAt !== null) || stops.has(userId);
    },
    async revoke({ credentialId, userId, reason }) {
      guard("revoke");
      const r = rows.find((x) => x.id === credentialId && x.userId === userId && x.revokedAt === null);
      if (!r) return false;
      revokeRow(r, reason);
      for (const s of rows) if (s.predecessorId === credentialId && s.confirmedAt === null && s.revokedAt === null) revokeRow(s, "predecessor_revoked");
      return true;
    },
    async listForUser(userId): Promise<CredentialListResult> {
      guard("listForUser");
      const own = rows
        .filter((r) => r.userId === userId)
        .sort((a, b) => (b.issuedAt !== a.issuedAt ? b.issuedAt - a.issuedAt : b.id.localeCompare(a.id)))
        .slice(0, 50);
      return {
        credentials: own.map((r) => ({
          credentialId: r.id,
          state: state(r),
          createdFrom: r.createdFrom,
          issuedAt: iso(r.issuedAt),
          expiresAt: iso(r.expiresAt),
          renewUntil: iso(r.renewUntil),
          confirmedAt: r.confirmedAt === null ? null : iso(r.confirmedAt),
          revokedAt: r.revokedAt === null ? null : iso(r.revokedAt),
          revokedReason: r.revokedReason,
        })),
        stopped: isStopped(userId),
      };
    },
    async revokeAllForPrincipal({ userId, stoppedBy, reason }): Promise<StopPrincipalResult> {
      guard("revokeAllForPrincipal");
      const trimmed = typeof reason === "string" ? reason.trim() : "";
      if (trimmed.length === 0 || trimmed.length > 500) return { ok: false, reason: "invalid_reason" };
      const refusal = checkPrincipal(userId);
      if (refusal) return { ok: false, reason: refusal };
      stops.set(userId, { stoppedAt: clock.now, stoppedBy, reason: trimmed, liftedAt: null, liftedBy: null });
      let revokedCount = 0;
      for (const r of rows) {
        if (r.userId === userId && r.revokedAt === null) {
          revokeRow(r, "admin_stop");
          revokedCount += 1;
        }
      }
      return { ok: true, userId, revokedCount, stoppedAt: iso(clock.now), reason: trimmed };
    },
    async liftStop({ userId, liftedBy }): Promise<LiftStopResult> {
      guard("liftStop");
      const refusal = checkPrincipal(userId);
      if (refusal) return { ok: false, reason: refusal };
      const existing = stops.get(userId);
      if (!existing || existing.liftedAt !== null) return { ok: true, userId, lifted: false };
      existing.liftedAt = clock.now;
      existing.liftedBy = liftedBy;
      return { ok: true, userId, lifted: true };
    },
    async issueAdminReset({ userId, tokenHash, policy }): Promise<ActiveMintResult> {
      guard("issueAdminReset");
      const refusal = checkPrincipal(userId);
      if (refusal) return { ok: false, reason: refusal };
      if (isStopped(userId)) return { ok: false, reason: "principal_stopped" };
      for (const r of rows) {
        if (r.userId === userId && r.revokedAt === null) revokeRow(r, "admin_reset");
      }
      const row = active(userId, tokenHash, "recovery_grant", policy);
      return { ok: true, credentialId: row.id, userId, expiresAt: iso(row.expiresAt), renewUntil: iso(row.renewUntil) };
    },
  };
  return {
    store,
    rows,
    stops,
    clock,
    outage,
    users: init.users,
    advance: (sec: number) => {
      clock.now += sec * 1000;
    },
  };
}
