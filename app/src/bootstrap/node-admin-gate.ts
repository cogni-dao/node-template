// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/node-admin-gate`
 * Purpose: This node's implementation of the shared `NodeAdminAuthority` seam
 *   (`@cogni/knowledge-store`) in two forms: the repo-spec roster (`createApproversNodeAdminAuthority`,
 *   `isDaoAdmin` over `activity_ledger.approvers` + steward wallet), and the one admin check as that seam
 *   (`createAdminCheckNodeAdminAuthority`) behind the goal-layer privileges: merging a goal-layer change and
 *   setting priority <= 1.
 * Scope: Composition only. The roster is built once and handed only to `createAgentToolAuthority`, which asks it
 *   per BOUND wallet inside `adminCheck`; every caller (admin pages, attribution and payment routes, work items,
 *   knowledge merge) asks `agentAuthority.adminCheck(userId)`, never the roster and never the session's login
 *   wallet. When this node adopts OpenFGA, swap the roster for a `node.administer` authority; no caller changes.
 * Invariants:
 *   - ONE_ADMIN_CHECK: the roster is reachable only through `adminCheck` (import-lock test).
 *   - GOAL_CHANGE_IS_NODE_ADMIN / P0P1_IS_NODE_ADMIN (enforced by callers via the seam).
 *   - FAIL_CLOSED_WITH_DISTINCTION: no wallet / non-admin → `authz_denied`;
 *     no configured admin wallets → `authz_unavailable`.
 * Side-effects: none (reads cached repo-spec config)
 * Links: https://cognidao.org/work/items/story.5101, src/shared/config/repoSpec.server.ts
 * @public
 */

import type { AdminCheck } from "@cogni/agent-grants";
import type { NodeAdminAuthority } from "@cogni/knowledge-store";
import { getLedgerApprovers, isDaoAdmin } from "@/shared/config";
import type { AgentToolAuthority } from "./agent-authority";

/** Repo-spec admin wallets as this node's `NodeAdminAuthority`. */
export function createApproversNodeAdminAuthority(): NodeAdminAuthority {
	return {
		async check(actor) {
			if (getLedgerApprovers().length === 0) {
				return {
					ok: false,
					errorCode: "authz_unavailable",
					reason: "no_node_admins_configured",
				};
			}
			return isDaoAdmin(actor.walletAddress)
				? { ok: true }
				: { ok: false, errorCode: "authz_denied" };
		},
	};
}

/**
 * The knowledge merge and close gate as the one admin check (ONE_ADMIN_CHECK): a user passes when `adminCheck` allows its user id, which
 * reads the wallets bound to that user, so a session and a bearer holding the same listed wallet get the same answer. `adminCheck` is a
 * thunk because the agent authority is built after the knowledge service.
 */
export function createAdminCheckNodeAdminAuthority(
	adminCheck: () => AdminCheck,
): NodeAdminAuthority {
	return {
		async check(actor) {
			const decision = await adminCheck()(actor.userId);
			if (decision === "allow") return { ok: true };
			if (decision === "unavailable") {
				return {
					ok: false,
					errorCode: "authz_unavailable",
					reason: "admin_check_unavailable",
				};
			}
			return { ok: false, errorCode: "authz_denied" };
		},
	};
}

export interface SandboxActorAuthorizer {
	authorize(
		actorUserId: string,
	): Promise<
		{ readonly ok: true } | { readonly ok: false; readonly reason: string }
	>;
}

/**
 * v0 shared-sandbox cohort gate (hub `node-sandbox-threat-model`, `sandbox-cli-agent-sessions`).
 * Lives here so `nodeAdmin.check` stays inside the allowlisted admin-gate module (`ADMIN_ACTS_IN_ADMIN`).
 * Enforces `AUTHORITY_IS_NOT_KIND`: checks `principalClass` first so `system`, `internal`, and unclassified
 * callers fail closed even if a wallet is bound; allows `human` and `external` principals who are either
 * DAO-approved node admins or hold a live `sandbox:exec` node grant. Maps `authz_unavailable` and thrown
 * errors to `grant_check_unavailable`.
 */
export function createSandboxActorAuthorizer(deps: {
	readonly nodeAdmin: NodeAdminAuthority;
	readonly agentAuthority: Pick<
		AgentToolAuthority,
		"principalClass" | "authorizeRoute"
	>;
}): SandboxActorAuthorizer {
	return {
		async authorize(actorUserId) {
			if (!actorUserId) {
				return { ok: false, reason: "missing_actor" };
			}
			let kind: string;
			try {
				kind = await deps.agentAuthority.principalClass(actorUserId);
			} catch {
				return { ok: false, reason: "grant_check_unavailable" };
			}
			if (kind !== "human" && kind !== "external") {
				return { ok: false, reason: "sandbox_actor_not_authorized" };
			}
			try {
				const adminDecision = await deps.nodeAdmin.check({
					userId: actorUserId,
				});
				if (adminDecision.ok) {
					return { ok: true };
				}
				if (adminDecision.errorCode === "authz_unavailable") {
					return { ok: false, reason: "grant_check_unavailable" };
				}
			} catch {
				return { ok: false, reason: "grant_check_unavailable" };
			}
			try {
				const decision = await deps.agentAuthority.authorizeRoute({
					toolId: "core__sandbox_shell",
					routeId: "sandbox.agent.exec",
					userId: actorUserId,
					via: "bearer",
				});
				if (decision.decision === "allow") {
					return { ok: true };
				}
				if (decision.code === "authz_unavailable") {
					return { ok: false, reason: "grant_check_unavailable" };
				}
			} catch {
				return { ok: false, reason: "grant_check_unavailable" };
			}
			return { ok: false, reason: "sandbox_actor_not_authorized" };
		},
	};
}
