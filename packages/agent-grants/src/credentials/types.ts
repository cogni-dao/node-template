// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants/credentials` types
 * Purpose: Boundary types and the store port for revocable, hashed agent credentials (revocable keys).
 * Scope: Types only. The store sees the sha256 of a key, never the key (TOKEN_HASH_ONLY).
 * Invariants:
 *   - STATE_IS_DERIVED: a credential's state comes from its timestamps, read against the DATABASE clock. It is never stored.
 *   - Identities cross the boundary as plain strings (`users.id`, `agent_credentials.id`).
 * Side-effects: none
 * Links: https://cognidao.org/knowledge/node-capability-grants-standard, https://cognidao.org/work/items/task.5474
 * @public
 */

/**
 * pending: issued, not yet confirmed, inside its window. pending_expired: never confirmed in time.
 * active: confirmed and unexpired. renew_only: expired, inside the renew window (it may only rotate, revoke, confirm).
 * expired: past the renew window. revoked: ended by `revoked_at`.
 */
export type CredentialState = "pending" | "pending_expired" | "active" | "renew_only" | "expired" | "revoked";

export type CredentialCreatedFrom =
  | "register"
  | "spawn_grant"
  | "rotation"
  | "key_upgrade"
  | "binding_recovery"
  | "recovery_grant";

/** Lifetimes in seconds. Passed to the store so the database clock does the arithmetic. */
export interface CredentialPolicy {
  /** Life of a confirmed key before it needs a rotation. */
  readonly ttlSec: number;
  /** Extra life after expiry during which the key may still rotate. */
  readonly renewWindowSec: number;
  /** How long an unconfirmed successor stays usable for `confirm`. */
  readonly pendingSec: number;
}

export const DEFAULT_CREDENTIAL_POLICY: CredentialPolicy = {
  ttlSec: 30 * 24 * 3600,
  renewWindowSec: 14 * 24 * 3600,
  pendingSec: 15 * 60,
};

export interface CredentialLookup {
  readonly credentialId: string;
  readonly userId: string;
  /** The registered name (`users.name`), for the resolved identity. */
  readonly name: string | null;
  readonly state: CredentialState;
  readonly expiresAt: string;
  readonly renewUntil: string;
}

export interface CredentialSummary {
  readonly credentialId: string;
  readonly state: CredentialState;
  readonly createdFrom: CredentialCreatedFrom;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly renewUntil: string;
  readonly confirmedAt: string | null;
  readonly revokedAt: string | null;
  readonly revokedReason: string | null;
}

export interface CredentialListResult {
  readonly credentials: readonly CredentialSummary[];
  readonly stopped: boolean;
}

export type PrincipalCheckRefusal = "unknown_user" | "wallet_user" | "internal_principal";

export type IssueRefusal = PrincipalCheckRefusal | "already_upgraded" | "binding_required" | "not_rotatable" | "principal_stopped";

export type IssueResult =
  | { readonly ok: true; readonly credentialId: string; readonly userId: string; readonly pendingExpiresAt: string }
  | { readonly ok: false; readonly reason: IssueRefusal };

export type ActiveMintRefusal = PrincipalCheckRefusal | "principal_stopped";

export type ActiveMintResult =
  | { readonly ok: true; readonly credentialId: string; readonly userId: string; readonly expiresAt: string; readonly renewUntil: string }
  | { readonly ok: false; readonly reason: ActiveMintRefusal };

export type StopPrincipalResult =
  | { readonly ok: true; readonly userId: string; readonly revokedCount: number; readonly stoppedAt: string; readonly reason: string }
  | { readonly ok: false; readonly reason: PrincipalCheckRefusal | "invalid_reason" };

export type LiftStopResult =
  | { readonly ok: true; readonly userId: string; readonly lifted: boolean }
  | { readonly ok: false; readonly reason: PrincipalCheckRefusal };

export type ConfirmResult =
  | { readonly ok: true; readonly status: "confirmed" | "already_active"; readonly userId: string; readonly expiresAt: string; readonly renewUntil: string }
  | { readonly ok: false; readonly reason: "revoked" | "expired" | "predecessor_revoked" | "not_found" | "binding_required" | "principal_stopped" };

/**
 * Does this principal hold deploy or node roles? A node supplies the read: node-template reads `agent_roles` (`agentRolesHasRoles`); the operator
 * supplies its OpenFGA read. A throw is an outage (503), never "no roles". BINDING_BEFORE_UPGRADE uses it at upgrade AND at confirm.
 */
export type HasRoles = (userId: string) => Promise<boolean>;

/**
 * Persistence port. Every method is one atomic unit; the Postgres adapter runs each in one transaction.
 * Expiry and ordering use the database clock, never the app's.
 */
export interface CredentialStore {
  /** The credential whose key hashes to `tokenHash`, with its derived state, else null. Never cached. */
  lookup(tokenHash: string): Promise<CredentialLookup | null>;
  /**
   * Initial registration: mints an immediately active v2 credential (`created_from = 'register'`, `confirmed_at = now()`) for an external agent principal.
   * Refuses non-external principals and stopped principals.
   */
  issueInitial(input: { userId: string; tokenHash: string; policy: CredentialPolicy }): Promise<ActiveMintResult>;
  /**
   * signed key -> pending revocable key for the SAME `users.id`. Refuses a user with no `agent_principals` row (a human, reason `wallet_user`; an agent may hold a bound wallet),
   * an internal principal, a stopped principal (`principal_stopped`), and a user that already holds a live revocable key. A pending upgrade key from an earlier call is superseded.
   */
  issueUpgrade(input: { userId: string; tokenHash: string; policy: CredentialPolicy }): Promise<IssueResult>;
  /**
   * Locks advisory(userId) -> stops -> predecessor (`active` or `renew_only` only), revokes any unconfirmed successor (`superseded`), inserts a fresh
   * pending successor. Calls serialize cleanly; the last wins.
   */
  issueSuccessor(input: { predecessorId: string; tokenHash: string; policy: CredentialPolicy }): Promise<IssueResult>;
  /**
   * Activates a pending credential and revokes its predecessor (`rotated`) in one transaction. Idempotent for an active credential.
   * Refuses when the principal holds an active stop (`principal_stopped`).
   */
  confirm(input: { credentialId: string; policy: CredentialPolicy }): Promise<ConfirmResult>;
  /**
   * True when the user holds, or ever held, a CONFIRMED revocable credential (revoked or not), OR has any `agent_stops` row (lifted or not).
   * After an upgrade or admin stop, legacy signed v1 keys never revive.
   */
  everConfirmed(userId: string): Promise<boolean>;
  /** Revokes the credential (owned by `userId`) and any pending successor. False when none is live. */
  revoke(input: { credentialId: string; userId: string; reason: string; revokedBy: string }): Promise<boolean>;
  /** Returns up to 50 most recent credentials (metadata only, never token hashes) plus whether the principal currently holds an active stop. */
  listForUser(userId: string): Promise<CredentialListResult>;
  /** Records an unlifted stop in `agent_stops` and revokes every unrevoked credential for an external principal. */
  revokeAllForPrincipal(input: { userId: string; stoppedBy: string; reason: string }): Promise<StopPrincipalResult>;
  /** Lifts an active stop on an external principal (`lifted_at = now(), lifted_by = liftedBy`). Does NOT revive legacy v1 keys (`everConfirmed` stays true). */
  liftStop(input: { userId: string; liftedBy: string }): Promise<LiftStopResult>;
  /**
   * Admin one-time recovery handoff on the SAME `users.id`: requires no active stop (`liftStop` first), revokes any remaining unrevoked credentials
   * (`admin_reset`), and inserts an immediately active v2 credential (`created_from = 'recovery_grant'`).
   */
  issueAdminReset(input: { userId: string; tokenHash: string; issuedBy: string; policy: CredentialPolicy }): Promise<ActiveMintResult>;
}
