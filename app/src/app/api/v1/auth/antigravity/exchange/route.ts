// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/auth/antigravity/exchange`
 * Purpose: Submit Google authorization code (or plan index) to the detached `agy login` session,
 *   encrypt the resulting `agy-home-v1` bundle, and store it as a `google-antigravity` connection.
 * Scope: POST endpoint (cookie session or bearer key, same check). Serializes concurrent submissions
 *   via Redis CAS lock, validates ownership, revokes prior active row + inserts new row in one RLS tx.
 * Invariants:
 *   - ENCRYPTED_AT_REST: AEAD encrypt with AAD `{ billing_account_id, connection_id, provider }`.
 *   - TOKENS_NEVER_LOGGED: never logs input code, bundle, or Drizzle query params.
 *   - TENANT_SCOPED: bound to authenticated user's billing account and Redis pending userId.
 * Side-effects: IO (Redis lock/state, execd exchange, DB transaction)
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @public
 */

import { randomUUID } from "node:crypto";
import { withTenantScope } from "@cogni/db-client";
import { connections } from "@cogni/db-schema";
import { type UserId, userActor } from "@cogni/ids";
import { aeadEncrypt, EVENT_NAMES } from "@cogni/node-shared";
import {
	AGY_MAX_INPUT_BYTES,
	completeAntigravityLogin,
	scrubSecrets,
} from "@cogni/sandbox";
import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer, resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { getOrCreateBillingAccountForUser } from "@/lib/auth/mapping";
import { decodeConnectionsEncryptionKey } from "@/shared/crypto/connections-encryption-key";
import { serverEnv } from "@/shared/env";
import { checkSameOrigin } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "auth.antigravity.exchange",
		bearerWrite:
			"stores caller's own encrypted Antigravity connection; cohort-gated via sandboxActorAuthorizer",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) => {
		const originErr = checkSameOrigin(request);
		if (originErr) return originErr;

		const container = getContainer();
		const encKey = decodeConnectionsEncryptionKey(
			serverEnv().CONNECTIONS_ENCRYPTION_KEY,
		);
		if (
			!container.sandboxExecdClient ||
			!container.connectionBroker ||
			!encKey
		) {
			return NextResponse.json(
				{ error: "Antigravity sign-in is not configured on this node" },
				{ status: 503 },
			);
		}

		const authz = await container.sandboxActorAuthorizer.authorize(
			sessionUser.id,
		);
		if (!authz.ok) {
			return NextResponse.json(
				{ error: "Sandbox access is required to connect Antigravity" },
				{ status: 403 },
			);
		}

		let loginId: string;
		let input: string;
		try {
			const body = (await request.json()) as {
				loginId?: unknown;
				input?: unknown;
			};
			loginId = typeof body.loginId === "string" ? body.loginId.trim() : "";
			input = typeof body.input === "string" ? body.input : "";
		} catch {
			return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
		}

		if (
			!UUID_RE.test(loginId) ||
			input.trim().length === 0 ||
			Buffer.byteLength(input, "utf8") > AGY_MAX_INPUT_BYTES
		) {
			return NextResponse.json(
				{ error: "Invalid loginId or authorization input" },
				{ status: 400 },
			);
		}

		const lockToken =
			await container.antigravityLoginStore.acquireExchangeLock(loginId);
		if (!lockToken) {
			return NextResponse.json(
				{ error: "Another sign-in step is already in progress" },
				{ status: 409 },
			);
		}

		const startedAt = performance.now();
		try {
			const pending = await container.antigravityLoginStore.getPending(loginId);
			if (!pending || pending.userId !== sessionUser.id) {
				return NextResponse.json(
					{ error: "Sign-in session expired or not found" },
					{ status: 404 },
				);
			}

			const result = await completeAntigravityLogin(
				container.sandboxExecdClient,
				{ loginId, input },
			);

			if (result.status === "select_plan") {
				ctx.log.info(
					{
						event: EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_EXCHANGE,
						outcome: "select_plan",
						planCount: result.plans.length,
						durationMs: performance.now() - startedAt,
					},
					EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_EXCHANGE,
				);
				return NextResponse.json({
					status: "select_plan",
					plans: result.plans,
				});
			}

			await container.antigravityLoginStore.deletePending(loginId);

			if (result.status === "error") {
				ctx.log.warn(
					{
						event: EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_EXCHANGE,
						outcome: "error",
						durationMs: performance.now() - startedAt,
					},
					EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_EXCHANGE,
				);
				return NextResponse.json({ error: result.message }, { status: 400 });
			}

			const accountService = container.accountsForUser(
				sessionUser.id as UserId,
			);
			const billingAccount = await getOrCreateBillingAccountForUser(
				accountService,
				{ userId: sessionUser.id },
			);

			const connectionId = randomUUID();
			const credBlob = JSON.stringify({
				agy_home_bundle: result.bundle,
			});
			const encrypted = aeadEncrypt(
				credBlob,
				{
					billing_account_id: billingAccount.id,
					connection_id: connectionId,
					provider: "google-antigravity" as const,
				},
				encKey,
			);

			const db = resolveAppDb();
			await withTenantScope(
				db,
				userActor(sessionUser.id as UserId),
				async (tx) => {
					await tx
						.update(connections)
						.set({ revokedAt: new Date(), revokedByUserId: sessionUser.id })
						.where(
							and(
								eq(connections.billingAccountId, billingAccount.id),
								eq(connections.provider, "google-antigravity"),
								isNull(connections.revokedAt),
							),
						);
					await tx.insert(connections).values({
						id: connectionId,
						billingAccountId: billingAccount.id,
						provider: "google-antigravity",
						credentialType: "oauth2",
						encryptedCredentials: encrypted,
						encryptionKeyId: "v1",
						scopes: ["flexible-api"],
						createdByUserId: sessionUser.id,
					});
				},
			);

			ctx.log.info(
				{
					event: EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_EXCHANGE,
					connectionId,
					provider: "google-antigravity",
					outcome: "success",
					fileCount: Object.keys(result.bundle.files).length,
					durationMs: performance.now() - startedAt,
				},
				EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_EXCHANGE,
			);
			return NextResponse.json({ status: "connected", connectionId });
		} catch (err) {
			const cause =
				err instanceof Error && err.cause instanceof Error
					? err.cause.message
					: err instanceof Error
						? err.message.split("\n")[0]
						: "unknown";
			ctx.log.error(
				{
					event: EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_EXCHANGE,
					outcome: "error",
					error: scrubSecrets(cause ?? "unknown").slice(0, 240),
				},
				EVENT_NAMES.BYO_AUTH_ANTIGRAVITY_EXCHANGE,
			);
			return NextResponse.json(
				{ error: "Failed to store Antigravity connection" },
				{ status: 500 },
			);
		} finally {
			await container.antigravityLoginStore
				.releaseExchangeLock(loginId, lockToken)
				.catch(() => {});
		}
	},
);
