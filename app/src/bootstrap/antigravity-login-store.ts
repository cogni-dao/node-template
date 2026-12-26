// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/antigravity-login-store`
 * Purpose: Narrow ephemeral Redis KV store for pending headless Antigravity OAuth sessions and locks.
 * Scope: Exposes only login-session operations (`setPending`, `getPending`, `deletePending`,
 *   `acquireExchangeLock`, `releaseExchangeLock`) so raw `redisClient` stays private to container.ts.
 * Invariants:
 *   - EPHEMERAL_TTL: pending login records expire after 600s; exchange locks expire after 45s.
 *   - CAS_LOCK_RELEASE: release uses a random token + Lua compare-and-delete.
 * Side-effects: IO (Redis GET/SET/DEL/EVAL)
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @internal
 */

import { randomBytes } from "node:crypto";
import type Redis from "ioredis";

export interface PendingAntigravityLogin {
	readonly userId: string;
	readonly createdAt: string;
}

export interface AntigravityLoginStore {
	setPending(loginId: string, pending: PendingAntigravityLogin): Promise<void>;
	getPending(loginId: string): Promise<PendingAntigravityLogin | null>;
	deletePending(loginId: string): Promise<void>;
	acquireExchangeLock(loginId: string): Promise<string | null>;
	releaseExchangeLock(loginId: string, token: string): Promise<void>;
}

const PENDING_PREFIX = "agy:login:";
const LOCK_PREFIX = "agy:login-lock:";
const PENDING_TTL_SECONDS = 600;
const LOCK_TTL_SECONDS = 45;

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export function createAntigravityLoginStore(
	redis: Pick<Redis, "get" | "set" | "del" | "eval">,
): AntigravityLoginStore {
	return {
		async setPending(loginId, pending) {
			await redis.set(
				`${PENDING_PREFIX}${loginId}`,
				JSON.stringify(pending),
				"EX",
				PENDING_TTL_SECONDS,
			);
		},
		async getPending(loginId) {
			const raw = await redis.get(`${PENDING_PREFIX}${loginId}`);
			if (!raw) return null;
			try {
				const parsed = JSON.parse(raw) as Partial<PendingAntigravityLogin>;
				if (
					typeof parsed.userId === "string" &&
					typeof parsed.createdAt === "string"
				) {
					return { userId: parsed.userId, createdAt: parsed.createdAt };
				}
				return null;
			} catch {
				return null;
			}
		},
		async deletePending(loginId) {
			await redis.del(`${PENDING_PREFIX}${loginId}`);
		},
		async acquireExchangeLock(loginId) {
			const token = randomBytes(16).toString("hex");
			const result = await redis.set(
				`${LOCK_PREFIX}${loginId}`,
				token,
				"EX",
				LOCK_TTL_SECONDS,
				"NX",
			);
			return result === "OK" ? token : null;
		},
		async releaseExchangeLock(loginId, token) {
			await redis.eval(RELEASE_LOCK_LUA, 1, `${LOCK_PREFIX}${loginId}`, token);
		},
	};
}
