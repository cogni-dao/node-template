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

/** Parse comma-separated actor UUIDs from `COGNI_CODING_ACTOR_IDS`. */
export function parseCodingActorIds(
	raw: string | undefined,
): ReadonlySet<string> {
	if (!raw) return new Set();
	return new Set(
		raw
			.split(",")
			.map((id) => id.trim())
			.filter((id) => id.length > 0),
	);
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
 * Fails closed unless actor is: (1) in `COGNI_CODING_ACTOR_IDS`, (2) a DAO-approved node admin, or
 * (3) a registered external agent principal holding a live `sandbox:exec` node grant.
 */
export function createSandboxActorAuthorizer(deps: {
	readonly nodeAdmin: NodeAdminAuthority;
	readonly agentAuthority: Pick<
		AgentToolAuthority,
		"principalClass" | "authorizeRoute"
	>;
	readonly allowlistedActorIds: ReadonlySet<string>;
}): SandboxActorAuthorizer {
	return {
		async authorize(actorUserId) {
			if (!actorUserId) {
				return { ok: false, reason: "missing_actor" };
			}
			if (deps.allowlistedActorIds.has(actorUserId)) {
				return { ok: true };
			}
			const adminDecision = await deps.nodeAdmin.check({ userId: actorUserId });
			if (adminDecision.ok) {
				return { ok: true };
			}
			try {
				const kind = await deps.agentAuthority.principalClass(actorUserId);
				if (kind === "external") {
					const decision = await deps.agentAuthority.authorizeRoute({
						toolId: "core__sandbox_shell",
						routeId: "sandbox.agent.exec",
						userId: actorUserId,
						via: "bearer",
					});
					if (decision.decision === "allow") {
						return { ok: true };
					}
				}
			} catch {
				return { ok: false, reason: "grant_check_unavailable" };
			}
			return { ok: false, reason: "sandbox_actor_not_authorized" };
		},
	};
}
