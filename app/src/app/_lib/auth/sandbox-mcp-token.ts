// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_lib/auth/sandbox-mcp-token`
 * Purpose: Short-lived, run-scoped, route-pinned HMAC bearer token for sandbox CLI agents
 *   calling back to this node's `POST /api/v1/mcp` endpoint.
 * Scope: Issue/verify `cogni_sb_mcp_v1_<payloadB64>.<sig>` and hold the request-local
 *   AsyncLocalStorage session inside `POST /api/v1/mcp` so in-process `READ_ROUTE_HANDLERS`
 *   see the pinned caller without widening `resolveRequestIdentity()` on any other route.
 * Invariants:
 *   - ROUTE_PINNED_SANDBOX_MCP: `resolveRequestIdentity()` rejects `cogni_sb_mcp_v1_` outside
 *     `sandboxMcpSessionStore`. Only `POST /api/v1/mcp` verifies and binds it.
 *   - BOUNDED_LIFETIME: TTL clamped to 60..900s (matches run timeout + grace <= 15m).
 *   - DOMAIN_SEPARATED_HMAC: signs `"sandbox-mcp:v1\0" + payloadB64` with `AUTH_SECRET`.
 * Side-effects: none (crypto + ALS only)
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @public
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { SessionUser } from "@cogni/node-shared";
import type { WriteRunKind } from "@cogni/work-items";
import { serverEnv } from "@/shared/env/server";

export const SANDBOX_MCP_TOKEN_PREFIX = "cogni_sb_mcp_v1_";
const DOMAIN_PREFIX = "sandbox-mcp:v1\0";
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 900;
const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GRAPH_ID_RE = /^[a-z0-9-]+:[a-z0-9-]+$/;
const PRINCIPAL_SLUG_RE = /^[a-z0-9-]+$/;
const ALLOWED_RUN_KINDS = new Set<WriteRunKind>([
	"user_immediate",
	"system_scheduled",
	"system_webhook",
]);

export interface SandboxMcpTokenPayload {
	readonly sub: string;
	readonly graphId: string;
	readonly principalSlug?: string;
	readonly runId: string;
	readonly runKind?: WriteRunKind;
	readonly aud: "mcp";
	readonly iat: number;
	readonly exp: number;
}

export interface SandboxMcpSession {
	readonly user: SessionUser;
	readonly graphId: string;
	readonly principalSlug?: string;
	readonly runId: string;
	readonly runKind?: WriteRunKind;
	readonly principalClass: string;
	readonly actingPrincipalId: string | null;
}

export const sandboxMcpSessionStore =
	new AsyncLocalStorage<SandboxMcpSession>();

function sign(payloadB64: string): string {
	return createHmac("sha256", serverEnv().AUTH_SECRET)
		.update(DOMAIN_PREFIX, "utf8")
		.update(payloadB64, "utf8")
		.digest("base64url");
}

function safeCompare(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

export function isSandboxMcpToken(token: string): boolean {
	return token.startsWith(SANDBOX_MCP_TOKEN_PREFIX);
}

export function issueSandboxMcpToken(input: {
	readonly userId: string;
	readonly graphId: string;
	readonly principalSlug?: string;
	readonly runId: string;
	readonly runKind?: WriteRunKind;
	readonly ttlSeconds: number;
}): string {
	if (!GRAPH_ID_RE.test(input.graphId)) {
		throw new Error(`Unsupported sandbox MCP graphId: ${input.graphId}`);
	}
	if (
		input.principalSlug !== undefined &&
		!PRINCIPAL_SLUG_RE.test(input.principalSlug)
	) {
		throw new Error(
			`Unsupported sandbox MCP principalSlug: ${input.principalSlug}`,
		);
	}
	if (!UUID_RE.test(input.runId)) {
		throw new Error("Sandbox MCP runId must be a UUID");
	}
	if (!input.userId) {
		throw new Error("Sandbox MCP userId is required");
	}
	if (!Number.isFinite(input.ttlSeconds)) {
		throw new Error("Sandbox MCP ttlSeconds must be finite");
	}
	const now = Math.floor(Date.now() / 1000);
	const clampedTtl = Math.min(
		MAX_TTL_SECONDS,
		Math.max(MIN_TTL_SECONDS, Math.floor(input.ttlSeconds)),
	);
	const payload: SandboxMcpTokenPayload = {
		sub: input.userId,
		graphId: input.graphId,
		...(input.principalSlug ? { principalSlug: input.principalSlug } : {}),
		runId: input.runId,
		...(input.runKind && ALLOWED_RUN_KINDS.has(input.runKind)
			? { runKind: input.runKind }
			: {}),
		aud: "mcp",
		iat: now,
		exp: now + clampedTtl,
	};
	const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
		"base64url",
	);
	return `${SANDBOX_MCP_TOKEN_PREFIX}${payloadB64}.${sign(payloadB64)}`;
}

export function verifySandboxMcpToken(
	token: string,
): SandboxMcpTokenPayload | null {
	if (!isSandboxMcpToken(token)) return null;
	const encoded = token.slice(SANDBOX_MCP_TOKEN_PREFIX.length);
	const dotIdx = encoded.indexOf(".");
	if (dotIdx <= 0) return null;
	const payloadB64 = encoded.slice(0, dotIdx);
	const signature = encoded.slice(dotIdx + 1);
	if (!payloadB64 || !signature || signature.includes(".")) return null;
	if (!safeCompare(signature, sign(payloadB64))) return null;

	try {
		const parsed = JSON.parse(
			Buffer.from(payloadB64, "base64url").toString("utf8"),
		) as Partial<SandboxMcpTokenPayload>;
		const now = Math.floor(Date.now() / 1000);
		if (
			parsed.aud !== "mcp" ||
			typeof parsed.sub !== "string" ||
			parsed.sub.length === 0 ||
			typeof parsed.graphId !== "string" ||
			!GRAPH_ID_RE.test(parsed.graphId) ||
			(parsed.principalSlug !== undefined &&
				(typeof parsed.principalSlug !== "string" ||
					!PRINCIPAL_SLUG_RE.test(parsed.principalSlug))) ||
			typeof parsed.runId !== "string" ||
			!UUID_RE.test(parsed.runId) ||
			typeof parsed.iat !== "number" ||
			typeof parsed.exp !== "number" ||
			!Number.isFinite(parsed.iat) ||
			!Number.isFinite(parsed.exp) ||
			parsed.exp <= parsed.iat ||
			parsed.iat > now + 60 ||
			parsed.exp <= now ||
			parsed.exp - parsed.iat > MAX_TTL_SECONDS
		) {
			return null;
		}
		if (
			parsed.runKind !== undefined &&
			!ALLOWED_RUN_KINDS.has(parsed.runKind)
		) {
			return null;
		}
		return parsed as SandboxMcpTokenPayload;
	} catch {
		return null;
	}
}
