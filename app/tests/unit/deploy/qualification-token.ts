// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/deploy/qualification-token`
 * Purpose: Mint a qualification challenge the way the operator does, with every wire constant overridable for refusal tests.
 * Scope: Test helper. The defaults are the operator's literals from cogni-dao/cogni
 *   nodes/operator/app/src/features/node-deploy/qualification.ts, qualificationChallenge() (HKDF purpose string, iss, aud, HS256, typ JWT, exp = iat + 60).
 * Side-effects: none
 * @internal
 */

import { hkdfSync } from "node:crypto";
import { SignJWT } from "jose";

export const NODE_ID = "b927a9dd-6132-4fc9-a51e-e3cee2568e3c";
export const SOURCE_SHA = "0123456789abcdef0123456789abcdef01234567";
export const AUTH_SECRET = "test-auth-secret-0123456789abcdef-0123456789";
export const DIGEST = `ghcr.io/cogni-dao/node-template@sha256:${"a".repeat(64)}`;
export const OPERATOR_PURPOSE = "cogni-release-qualification-v1";

export interface MintOptions {
  readonly secret?: string;
  readonly purpose?: string;
  readonly iss?: string;
  readonly aud?: string;
  readonly alg?: string;
  readonly typ?: string;
  readonly iat?: number;
  readonly expOffset?: number;
  readonly jti?: string;
  readonly mode?: "qualify" | "readback";
  readonly claims?: Record<string, unknown>;
}

export function subject(over: Record<string, unknown> = {}) {
  return {
    nodeId: NODE_ID,
    env: "candidate-a",
    releaseId: "rel-1",
    sourceSha: SOURCE_SHA,
    bundleDigest: DIGEST,
    services: { app: DIGEST },
    attemptId: "attempt-1",
    allocation: "alloc-1",
    ...over,
  };
}

export async function mint(opts: MintOptions = {}): Promise<{ token: string; jti: string }> {
  const mode = opts.mode ?? "qualify";
  const purpose = opts.purpose ?? OPERATOR_PURPOSE;
  const key = new Uint8Array(hkdfSync("sha256", opts.secret ?? AUTH_SECRET, purpose, purpose, 32));
  const iat = opts.iat ?? Math.floor(Date.now() / 1000);
  const jti = opts.jti ?? "11111111-1111-4111-8111-111111111111";
  const token = await new SignJWT({
    ...subject(),
    mode,
    helperBootId: null,
    companionReadiness: {},
    companionBootIds: mode === "qualify" ? null : {},
    ...opts.claims,
  })
    .setProtectedHeader({ alg: opts.alg ?? "HS256", typ: opts.typ ?? "JWT" })
    .setIssuer(opts.iss ?? "cogni-operator")
    .setAudience(opts.aud ?? "cogni-release-qualification")
    .setIssuedAt(iat)
    .setExpirationTime(iat + (opts.expOffset ?? 60))
    .setJti(jti)
    .sign(key);
  return { token, jti };
}
