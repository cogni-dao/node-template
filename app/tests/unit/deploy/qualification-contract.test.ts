// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/deploy/qualification-contract`
 * Purpose: Drift test (task.0278, CD9 YELLOW interim guard): pin this node's verifier to the operator's literal qualification wire.
 * Scope: Mints tokens inside the test with the operator's constants (qualification.ts qualificationChallenge()), calls the route,
 *   and checks the answer against a copy of the operator's strict evidence schema (qualification.ts evidenceSchema + checkQualification).
 * Invariants: Each single wire change (HKDF string, iss, aud, exp - iat = 61, alg none, typ) is refused.
 * Notes: LIMIT: this test cannot see an operator edit. It keeps the node side honest; the live detector is every canary release
 *   (a failed qualify is loud) and the operator-side golden vector once the shared package exists (extraction item).
 *   The literals live once here (and in the minting helper) and once in the verifier.
 * Side-effects: none
 * @public
 */

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AUTH_SECRET,
  DIGEST,
  mint,
  NODE_ID,
  SOURCE_SHA,
  subject,
} from "./qualification-token";

vi.mock("@/shared/env", () => ({
  serverEnv: () => ({
    AUTH_SECRET,
    DEPLOY_ENVIRONMENT: "candidate-a",
    APP_BUILD_SHA: SOURCE_SHA,
  }),
}));
vi.mock("@/shared/config/repoSpec.server", () => ({ getNodeId: () => NODE_ID }));

import { POST } from "@/app/api/v1/deploy/qualification/route";

// Copy of the operator's strict evidence schema for a release with no companions.
const operatorEvidenceSchema = z
  .object({
    status: z.enum(["qualified", "not_declared"]),
    nodeId: z.string().uuid(),
    env: z.string(),
    releaseId: z.string(),
    sourceSha: z.string().regex(/^[0-9a-f]{40}$/),
    bundleDigest: z.string().max(512),
    services: z.record(z.string(), z.string().max(512)),
    attemptId: z.string(),
    allocation: z.string(),
    helper: z.object({}).strict().nullish(),
    companions: z.record(z.string().min(1).max(63), z.never()),
    evidenceId: z.string().min(1).max(512).optional(),
    observedAt: z.string().datetime(),
    nonce: z.string().min(1).max(128),
  })
  .strict();

const call = (token: string | null, mode: "qualify" | "readback") =>
  POST(
    new NextRequest("http://localhost/api/v1/deploy/qualification", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ mode }),
    }),
  );

beforeEach(() => vi.clearAllMocks());

describe("operator wire (literals)", () => {
  it.each(["qualify", "readback"] as const)("accepts the operator's %s token and returns evidence the operator accepts", async (mode) => {
    const { token, jti } = await mint({ mode });
    const res = await call(token, mode);
    expect(res.status).toBe(200);
    const evidence = operatorEvidenceSchema.parse(await res.json());
    expect(evidence).toMatchObject({ ...subject(), status: "not_declared", companions: {}, nonce: jti });
    expect(evidence.helper).toBeUndefined();
    expect(evidence.evidenceId).toBeUndefined();
    expect(Math.abs(Date.parse(evidence.observedAt) - Date.now())).toBeLessThan(2000);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("the evidence services map equals the subject services", async () => {
    const { token } = await mint();
    const body = (await (await call(token, "qualify")).json()) as { services: Record<string, string> };
    expect(body.services).toEqual({ app: DIGEST });
  });
});

describe("each single wire change is refused", () => {
  const cases: Array<[string, () => Promise<{ token: string }>]> = [
    ["other HKDF purpose string", () => mint({ purpose: "cogni-release-qualification-v2" })],
    ["other secret", () => mint({ secret: "some-other-secret-0123456789abcdef-0123456789" })],
    ["other iss", () => mint({ iss: "someone-else" })],
    ["other aud", () => mint({ aud: "cogni-something-else" })],
    ["exp - iat = 61", () => mint({ expOffset: 61 })],
    ["typ other than JWT", () => mint({ typ: "at+jwt" })],
    ["HS384", () => mint({ alg: "HS384" })],
    [
      "alg none",
      async () => {
        const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
        const now = Math.floor(Date.now() / 1000);
        return {
          token: `${b64({ alg: "none", typ: "JWT" })}.${b64({ ...subject(), iss: "cogni-operator", aud: "cogni-release-qualification", iat: now, exp: now + 60, jti: "x", mode: "qualify", helperBootId: null, companionReadiness: {}, companionBootIds: null })}.`,
        };
      },
    ],
  ];
  it.each(cases)("%s", async (_name, make) => {
    const { token } = await make();
    const res = await call(token, "qualify");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "qualification_auth_invalid" });
  });
});
