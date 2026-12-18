// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Purpose-separated service authentication for release qualification; never resolves a human session.
 * No companions: this node declares none, so any companion in the challenge is refused.
 *
 * CD9 YELLOW (task.0278): hand copy of the Poly verifier, trimmed. Owner flock-leader, expiry 2027-02-28T00:00:00Z,
 * exit is the shared package (follow-up item). Operator wire (the only source of truth):
 * cogni-dao/cogni nodes/operator/app/src/features/node-deploy/qualification.ts, qualificationChallenge().
 * Constants below (HKDF purpose string, iss, aud, 60 s lifetime) are pinned by tests/unit/deploy/qualification-contract.test.ts.
 */
import { hkdfSync } from "node:crypto";
import { jwtVerify } from "jose";
import {
  type QualificationChallenge,
  qualificationChallenge,
} from "@/contracts/deploy.qualification.v1.contract";

export class QualificationError extends Error {
  constructor(
    readonly code: string,
    readonly status = 503,
  ) {
    super(code);
  }
}

/** This node declares no companions: readiness map empty, no helper, and boot ids null (qualify) or empty (readback). */
export function assertNoQualificationCompanions(c: QualificationChallenge) {
  const empty = (map: Record<string, unknown>) => Object.keys(map).length === 0;
  const bootIdsOk =
    c.mode === "qualify"
      ? c.companionBootIds === null
      : c.companionBootIds !== null && empty(c.companionBootIds);
  if (!empty(c.companionReadiness) || c.helperBootId !== null || !bootIdsOk)
    throw new QualificationError("qualification_companions_invalid", 401);
}

export async function verifyQualificationChallenge(input: {
  authorization: string | null;
  mode?: "qualify" | "readback";
  authSecret: string;
  nodeId: string;
  env: string | undefined;
  sourceSha: string | undefined;
  now?: Date;
}): Promise<QualificationChallenge> {
  try {
    if (
      !input.authorization?.startsWith("Bearer ") ||
      input.authorization.length > 16000
    )
      throw new Error();
    const now = input.now ?? new Date();
    const purpose = "cogni-release-qualification-v1";
    const key = new Uint8Array(
      hkdfSync("sha256", input.authSecret, purpose, purpose, 32),
    );
    const { payload, protectedHeader } = await jwtVerify(
      input.authorization.slice(7),
      key,
      {
        algorithms: ["HS256"],
        typ: "JWT",
        issuer: "cogni-operator",
        audience: "cogni-release-qualification",
        requiredClaims: ["iat", "exp", "jti"],
        currentDate: now,
      },
    );
    const c = qualificationChallenge.parse(payload);
    const seconds = Math.floor(now.getTime() / 1000);
    if (
      protectedHeader.alg !== "HS256" ||
      protectedHeader.typ !== "JWT" ||
      c.iat > seconds ||
      c.exp <= c.iat ||
      c.exp - c.iat > 60 ||
      seconds - c.iat > 60 ||
      c.nodeId !== input.nodeId ||
      c.env !== input.env ||
      c.sourceSha !== input.sourceSha ||
      (input.mode !== undefined && c.mode !== input.mode)
    )
      throw new Error();
    assertNoQualificationCompanions(c);
    return c;
  } catch {
    throw new QualificationError("qualification_auth_invalid", 401);
  }
}

/** The no-companion evidence: the challenge subject, not_declared, no helper, no evidenceId. */
export function notDeclaredEvidence(c: QualificationChallenge, now: Date = new Date()) {
  return {
    nodeId: c.nodeId,
    env: c.env,
    releaseId: c.releaseId,
    sourceSha: c.sourceSha,
    bundleDigest: c.bundleDigest,
    services: c.services,
    attemptId: c.attemptId,
    allocation: c.allocation,
    status: "not_declared" as const,
    companions: {},
    observedAt: now.toISOString(),
    nonce: c.jti,
  };
}
