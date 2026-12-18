// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/deploy-qualification.route`
 * Purpose: POST /api/v1/deploy/qualification refuses everything but the operator's fresh, exact, companion-free challenge (task.0278).
 * Scope: Route handler with a mocked env and node id. No network, no database.
 * Invariants: AUTH_BEFORE_BODY, BOUNDED_ERROR_CODE (snake_case, at most 64 chars), NO_COMPANIONS.
 * Side-effects: none
 * @internal
 */

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_SECRET, mint, NODE_ID, SOURCE_SHA } from "../../deploy/qualification-token";

const env = vi.hoisted(() => ({ value: {} as Record<string, string | undefined> }));
vi.mock("@/shared/env", () => ({ serverEnv: () => env.value }));
vi.mock("@/shared/config/repoSpec.server", () => ({ getNodeId: () => "b927a9dd-6132-4fc9-a51e-e3cee2568e3c" }));

import { POST } from "@/app/api/v1/deploy/qualification/route";

const URL_ = "http://localhost/api/v1/deploy/qualification";
const req = (token: string | null, body: BodyInit | null, contentType: string | null = "application/json") =>
  POST(
    new NextRequest(URL_, {
      method: "POST",
      headers: {
        ...(contentType ? { "content-type": contentType } : {}),
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body,
    }),
  );
const json = (mode: string) => JSON.stringify({ mode });

async function expectCode(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  const body = (await res.json()) as { error: string };
  expect(body).toEqual({ error: code });
  expect(body.error).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
}

beforeEach(() => {
  env.value = { AUTH_SECRET, DEPLOY_ENVIRONMENT: "candidate-a", APP_BUILD_SHA: SOURCE_SHA };
});

describe("accepts", () => {
  it("answers qualify and readback with not_declared evidence", async () => {
    for (const mode of ["qualify", "readback"] as const) {
      const { token, jti } = await mint({ mode });
      const res = await req(token, json(mode));
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ status: "not_declared", companions: {}, nonce: jti, nodeId: NODE_ID });
      expect(Object.keys(body).sort()).toEqual(
        ["allocation", "attemptId", "bundleDigest", "companions", "env", "nodeId", "nonce", "observedAt", "releaseId", "services", "sourceSha", "status"],
      );
    }
  });
});

describe("digest shape follows the operator", () => {
  it("accepts an uppercase tag before @sha256", async () => {
    const digest = `ghcr.io/cogni-dao/node-template:Sha-ABC_1.2@sha256:${"b".repeat(64)}`;
    const { token } = await mint({ claims: { bundleDigest: digest, services: { app: digest } } });
    const res = await req(token, json("qualify"));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { services: Record<string, string> }).services.app).toBe(digest);
  });
  it("refuses a digest over 512 characters", async () => {
    const digest = `ghcr.io/${"a".repeat(500)}@sha256:${"b".repeat(64)}`;
    const { token } = await mint({ claims: { bundleDigest: digest, services: { app: digest } } });
    await expectCode(await req(token, json("qualify")), 401, "qualification_auth_invalid");
  });
});

describe("refuses with a bounded snake_case code", () => {
  it("no authorization header", async () => {
    await expectCode(await req(null, json("qualify")), 401, "qualification_auth_invalid");
  });
  it("wrong secret", async () => {
    const { token } = await mint({ secret: "x".repeat(40) });
    await expectCode(await req(token, json("qualify")), 401, "qualification_auth_invalid");
  });
  it("an empty AUTH_SECRET never yields 200", async () => {
    env.value = { ...env.value, AUTH_SECRET: "" };
    const { token } = await mint();
    const res = await req(token, json("qualify"));
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
  it("wrong iss and aud", async () => {
    await expectCode(await req((await mint({ iss: "x" })).token, json("qualify")), 401, "qualification_auth_invalid");
    await expectCode(await req((await mint({ aud: "x" })).token, json("qualify")), 401, "qualification_auth_invalid");
  });
  it("expired", async () => {
    const { token } = await mint({ iat: Math.floor(Date.now() / 1000) - 120 });
    await expectCode(await req(token, json("qualify")), 401, "qualification_auth_invalid");
  });
  it("issued in the future", async () => {
    const { token } = await mint({ iat: Math.floor(Date.now() / 1000) + 30 });
    await expectCode(await req(token, json("qualify")), 401, "qualification_auth_invalid");
  });
  it("exp - iat > 60", async () => {
    const { token } = await mint({ expOffset: 61 });
    await expectCode(await req(token, json("qualify")), 401, "qualification_auth_invalid");
  });
  it("wrong nodeId, env and sourceSha", async () => {
    for (const claims of [
      { nodeId: "00000000-0000-4000-8000-000000000000" },
      { env: "preview" },
      { sourceSha: "f".repeat(40) },
    ]) {
      const { token } = await mint({ claims });
      await expectCode(await req(token, json("qualify")), 401, "qualification_auth_invalid");
    }
  });
  it("body mode differs from the claim", async () => {
    const { token } = await mint({ mode: "qualify" });
    await expectCode(await req(token, json("readback")), 401, "qualification_auth_invalid");
  });
  it("companions present in the challenge", async () => {
    const { token } = await mint({
      claims: { companionReadiness: { "paper-trader": { port: 9100, path: "/ready" } } },
    });
    await expectCode(await req(token, json("qualify")), 401, "qualification_auth_invalid");
  });
  it("a helper boot id, and the wrong companionBootIds for each mode", async () => {
    for (const [mode, claims] of [
      ["qualify", { helperBootId: "boot-1" }],
      ["qualify", { companionBootIds: {} }],
      ["readback", { companionBootIds: null }],
      ["readback", { companionBootIds: { x: "b" } }],
    ] as const) {
      const { token } = await mint({ mode, claims });
      await expectCode(await req(token, json(mode)), 401, "qualification_auth_invalid");
    }
  });
  it("an oversize body (413) and a wrong content type (400)", async () => {
    const { token } = await mint();
    await expectCode(await req(token, JSON.stringify({ mode: "qualify", pad: "x".repeat(400) })), 413, "qualification_body_too_large");
    await expectCode(await req(token, json("qualify"), "text/plain"), 400, "invalid_request");
  });
  it("an unknown mode or extra key in the body (400)", async () => {
    const { token } = await mint();
    await expectCode(await req(token, json("other")), 400, "invalid_request");
    await expectCode(await req(token, JSON.stringify({ mode: "qualify", extra: 1 })), 400, "invalid_request");
  });
});
