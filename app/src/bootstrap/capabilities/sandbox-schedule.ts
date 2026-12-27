// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/sandbox-schedule`
 * Purpose: Shared validation and connection resolution for scheduling `antigravity:agent`
 *   and `codex:agent` via both `POST /api/v1/schedules` and `core__schedule_manage`.
 * Scope: Checks sandbox/broker availability, cohort authorization, explicit `connectionId`
 *   ownership/provider/unrevoked status, and auto-resolves the user's active connection
 *   when `core__schedule_manage` omits a matching sandbox `modelRef`.
 * Invariants:
 *   - ONE_SCHEDULE_GATE: HTTP route and AI tool enforce identical rules.
 *   - NO_PLATFORM_FALLBACK: never lets `core__schedule_manage` fall back to `getExecutionScope().modelRef`
 *     when targeting `antigravity:agent` or `codex:agent`.
 *   - TENANT_SCOPED_CONNECTION: reads `connections` strictly within `userActor(userId)` + `billingAccountId`.
 * Side-effects: IO (DB read, cohort authorizer check)
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @public
 */

import type { ModelRef } from "@cogni/ai-core";
import { withTenantScope } from "@cogni/db-client";
import { connections } from "@cogni/db-schema";
import { toUserId, userActor } from "@cogni/ids";
import { and, eq, isNull } from "drizzle-orm";
import type { SandboxActorAuthorizer } from "@/bootstrap/node-admin-gate";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SandboxScheduleError extends Error {
	constructor(
		readonly status: 400 | 403 | 503,
		message: string,
	) {
		super(message);
		this.name = "SandboxScheduleError";
	}
}

export function isSandboxAgentGraphId(graphId: string): boolean {
	return graphId === "antigravity:agent" || graphId === "codex:agent";
}

function expectedProvidersForGraph(graphId: string): {
	readonly providerKey: "antigravity" | "codex";
	readonly dbProvider: "google-antigravity" | "openai-chatgpt";
	readonly defaultModelId: string;
} {
	if (graphId.startsWith("antigravity:")) {
		return {
			providerKey: "antigravity",
			dbProvider: "google-antigravity",
			defaultModelId: "default",
		};
	}
	return {
		providerKey: "codex",
		dbProvider: "openai-chatgpt",
		defaultModelId: "gpt-5.3-codex",
	};
}

export interface ValidateSandboxScheduleDeps {
	readonly sandboxConfigured: boolean;
	readonly authorizer: Pick<SandboxActorAuthorizer, "authorize">;
	readonly db: unknown;
}

export async function validateAndResolveSandboxScheduleModelRef(
	params: {
		readonly userId: string;
		readonly getBillingAccountId: () => Promise<string>;
		readonly graphId: string;
		readonly requestedModelRef?: unknown;
		/** When true, omit/mismatched requestedModelRef is auto-resolved from the user's active connection. */
		readonly allowAutoResolve?: boolean;
	},
	deps: ValidateSandboxScheduleDeps,
): Promise<ModelRef> {
	if (!deps.sandboxConfigured) {
		throw new SandboxScheduleError(
			503,
			"Sandbox CLI agents are not configured on this node",
		);
	}
	const authz = await deps.authorizer.authorize(params.userId);
	if (!authz.ok) {
		throw new SandboxScheduleError(403, "Sandbox CLI access denied");
	}

	const expected = expectedProvidersForGraph(params.graphId);
	let rawRef:
		| {
				providerKey?: unknown;
				modelId?: unknown;
				connectionId?: unknown;
		  }
		| undefined;

	if (params.requestedModelRef !== undefined) {
		if (
			params.requestedModelRef === null ||
			typeof params.requestedModelRef !== "object" ||
			Array.isArray(params.requestedModelRef)
		) {
			throw new SandboxScheduleError(400, "modelRef must be an object");
		}
		rawRef = params.requestedModelRef as {
			providerKey?: unknown;
			modelId?: unknown;
			connectionId?: unknown;
		};
		if (
			rawRef.providerKey !== undefined &&
			rawRef.providerKey !== expected.providerKey
		) {
			throw new SandboxScheduleError(
				400,
				`Agent "${params.graphId}" requires providerKey "${expected.providerKey}", got "${String(rawRef.providerKey)}".`,
			);
		}
		if (
			rawRef.connectionId !== undefined &&
			(typeof rawRef.connectionId !== "string" ||
				!UUID_RE.test(rawRef.connectionId))
		) {
			throw new SandboxScheduleError(400, "Invalid connectionId format");
		}
	}

	const hasExplicitConnectionId = typeof rawRef?.connectionId === "string";
	if (
		!params.allowAutoResolve &&
		(!rawRef ||
			rawRef.providerKey !== expected.providerKey ||
			!hasExplicitConnectionId)
	) {
		throw new SandboxScheduleError(
			400,
			`Agent "${params.graphId}" requires a connected "${expected.providerKey}" model and connectionId.`,
		);
	}

	const billingAccountId = await params.getBillingAccountId();
	const db = deps.db as Parameters<typeof withTenantScope>[0];

	if (hasExplicitConnectionId) {
		const connectionId = rawRef?.connectionId as string;
		const rows = await withTenantScope(
			db,
			userActor(toUserId(params.userId)),
			(tx) =>
				tx
					.select({ provider: connections.provider })
					.from(connections)
					.where(
						and(
							eq(connections.id, connectionId),
							eq(connections.billingAccountId, billingAccountId),
							isNull(connections.revokedAt),
						),
					)
					.limit(1),
		);
		if (rows[0]?.provider !== expected.dbProvider) {
			throw new SandboxScheduleError(
				400,
				`Connection is missing, revoked, or does not match "${expected.providerKey}".`,
			);
		}
		const modelId =
			typeof rawRef?.modelId === "string" && rawRef.modelId.trim().length > 0
				? rawRef.modelId.trim()
				: expected.defaultModelId;
		return {
			providerKey: expected.providerKey,
			modelId,
			connectionId,
		};
	}

	// Auto-resolve caller's active unrevoked connection (never fall back to platform modelRef).
	const activeRows = await withTenantScope(
		db,
		userActor(toUserId(params.userId)),
		(tx) =>
			tx
				.select({ id: connections.id })
				.from(connections)
				.where(
					and(
						eq(connections.billingAccountId, billingAccountId),
						eq(connections.provider, expected.dbProvider),
						isNull(connections.revokedAt),
					),
				)
				.limit(1),
	);
	const connectionId = activeRows[0]?.id;
	if (!connectionId) {
		throw new SandboxScheduleError(
			400,
			`No active "${expected.providerKey}" connection found. Connect it in /profile before scheduling "${params.graphId}".`,
		);
	}
	const modelId =
		typeof rawRef?.modelId === "string" && rawRef.modelId.trim().length > 0
			? rawRef.modelId.trim()
			: expected.defaultModelId;
	return {
		providerKey: expected.providerKey,
		modelId,
		connectionId,
	};
}
