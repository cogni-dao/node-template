// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/sandbox/tests/push-token`
 * Purpose: Guards the defects of the sandbox push-token provider: an operator outage that adds the mint timeout to
 *   every call or drops a still-valid token, and a token re-minted on every call.
 * Scope: Fake fetch and clock; no network.
 * Side-effects: none
 * Links: src/push-token.ts, https://node-template.cognidao.org/knowledge/node-ai-push-token
 */

import { describe, expect, it, vi } from "vitest";

import { createSandboxPushTokenEnv, SANDBOX_PUSH_TOKEN_EVENT } from "../src/index";

const T0 = Date.parse("2026-01-01T00:00:00Z");
const onWarn = vi.fn();
const fleet = { operatorKey: "op-key", operatorUrl: "https://operator.test", nodeSlug: "node-x", onWarn };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe("createSandboxPushTokenEnv", () => {
  it("reuses one fleet token until 20 minutes before expiry, then mints again", async () => {
    let now = T0;
    const fetchImpl = vi.fn(async () => json(200, { token: "ghs_fleet", expiresAt: "2026-01-01T01:00:00Z" }));
    const provider = createSandboxPushTokenEnv({ ...fleet, fetch: fetchImpl as typeof fetch, now: () => now });

    await provider();
    now = T0 + 39 * 60_000;
    await provider();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now = T0 + 41 * 60_000;
    await provider();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("after a failed mint, calls run with no token and skip the operator for 60 seconds", async () => {
    let now = T0;
    const fetchImpl = vi.fn(async () => json(503, { errorCode: "authz_unavailable" }));
    const provider = createSandboxPushTokenEnv({ ...fleet, fetch: fetchImpl as typeof fetch, now: () => now });

    expect(await provider()).toEqual({});
    now = T0 + 30_000;
    expect(await provider()).toEqual({});
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now = T0 + 61_000;
    await provider();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps handing out the cached token while it is unexpired when a refresh fails", async () => {
    let now = T0;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json(200, { token: "ghs_fleet", expiresAt: "2026-01-01T01:00:00Z" }))
      .mockResolvedValue(json(503, { errorCode: "authz_unavailable" }));
    const provider = createSandboxPushTokenEnv({ ...fleet, fetch: fetchImpl as typeof fetch, now: () => now });

    await provider();
    now = T0 + 45 * 60_000;
    expect(await provider()).toEqual({ GH_TOKEN: "ghs_fleet" });
    now = T0 + 61 * 60_000;
    expect(await provider()).toEqual({});
  });

  it("adds GH_REPO from the operator's owner and repo, cached with the token", async () => {
    const fetchImpl = vi.fn(async () =>
      json(200, { token: "ghs_fleet", expiresAt: "2026-01-01T01:00:00Z", owner: "cogni-dao", repo: "poly" })
    );
    const provider = createSandboxPushTokenEnv({ ...fleet, fetch: fetchImpl as typeof fetch, now: () => T0 });
    expect(await provider()).toEqual({ GH_TOKEN: "ghs_fleet", GH_REPO: "cogni-dao/poly" });
    expect(await provider()).toEqual({ GH_TOKEN: "ghs_fleet", GH_REPO: "cogni-dao/poly" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("drops a malformed owner or repo instead of passing it to the shell", async () => {
    const fetchImpl = vi.fn(async () =>
      json(200, { token: "ghs_fleet", expiresAt: "2026-01-01T01:00:00Z", owner: "x; rm -rf /", repo: "poly" })
    );
    const provider = createSandboxPushTokenEnv({ ...fleet, fetch: fetchImpl as typeof fetch, now: () => T0 });
    expect(await provider()).toEqual({ GH_TOKEN: "ghs_fleet" });
  });

  it("reports a missing key once by error code, with no token, and runs the call without one", async () => {
    onWarn.mockClear();
    const provider = createSandboxPushTokenEnv({ ...fleet, operatorKey: undefined });
    expect(await provider()).toEqual({});
    expect(await provider()).toEqual({});
    expect(onWarn).toHaveBeenCalledOnce();
    expect(onWarn).toHaveBeenCalledWith({ adapter: "none", errorCode: "no_push_credential" });
    expect(SANDBOX_PUSH_TOKEN_EVENT).toBe("adapter.sandbox.push_token");
  });

  it("preserves validated non-secret GH_REPO (without GH_TOKEN) on 401, 503, backoff, and unset key", async () => {
    let now = T0;
    onWarn.mockClear();
    const fetch401 = vi.fn(async () => json(401, {}));
    const provider401 = createSandboxPushTokenEnv({
      ...fleet,
      fallbackRepo: "cogni-dao/node-template",
      fetch: fetch401 as typeof fetch,
      now: () => now,
    });
    expect(await provider401()).toEqual({ GH_REPO: "cogni-dao/node-template" });
    expect(onWarn).toHaveBeenCalledWith({ adapter: "operator", errorCode: "operator_401" });
    now = T0 + 30_000;
    expect(await provider401()).toEqual({ GH_REPO: "cogni-dao/node-template" });
    expect(fetch401).toHaveBeenCalledOnce();

    const fetch503 = vi.fn(async () => json(503, { errorCode: "authz_unavailable" }));
    const provider503 = createSandboxPushTokenEnv({
      ...fleet,
      fallbackRepo: "cogni-dao/node-template",
      fetch: fetch503 as typeof fetch,
      now: () => now,
    });
    expect(await provider503()).toEqual({ GH_REPO: "cogni-dao/node-template" });

    onWarn.mockClear();
    const providerUnset = createSandboxPushTokenEnv({
      ...fleet,
      operatorKey: undefined,
      fallbackRepo: "cogni-dao/node-template",
    });
    expect(await providerUnset()).toEqual({ GH_REPO: "cogni-dao/node-template" });
    expect(await providerUnset()).toEqual({ GH_REPO: "cogni-dao/node-template" });
    expect(onWarn).toHaveBeenCalledOnce();
  });

  it("prefers operator owner/repo on 200 and fills fallbackRepo when 200 omits owner/repo", async () => {
    const fetchWithRepo = vi.fn(async () =>
      json(200, { token: "ghs_op", expiresAt: "2026-01-01T01:00:00Z", owner: "cogni-dao", repo: "poly" })
    );
    const providerOverride = createSandboxPushTokenEnv({
      ...fleet,
      fallbackRepo: "cogni-dao/fallback",
      fetch: fetchWithRepo as typeof fetch,
      now: () => T0,
    });
    expect(await providerOverride()).toEqual({ GH_TOKEN: "ghs_op", GH_REPO: "cogni-dao/poly" });

    const fetchNoRepo = vi.fn(async () => json(200, { token: "ghs_op", expiresAt: "2026-01-01T01:00:00Z" }));
    const providerFill = createSandboxPushTokenEnv({
      ...fleet,
      fallbackRepo: "cogni-dao/fallback",
      fetch: fetchNoRepo as typeof fetch,
      now: () => T0,
    });
    expect(await providerFill()).toEqual({ GH_TOKEN: "ghs_op", GH_REPO: "cogni-dao/fallback" });

    const providerNoFallback = createSandboxPushTokenEnv({
      ...fleet,
      fetch: fetchNoRepo as typeof fetch,
      now: () => T0,
    });
    expect(await providerNoFallback()).toEqual({ GH_TOKEN: "ghs_op" });
  });

  it("drops malformed and dot-traversal fallbackRepo and operator repo values", async () => {
    for (const bad of ["cogni-dao/..", "cogni-dao/.", "cogni-dao/a..b", "../poly", "x; rm -rf /"]) {
      const fetch401 = vi.fn(async () => json(401, {}));
      const provider = createSandboxPushTokenEnv({
        ...fleet,
        fallbackRepo: bad,
        fetch: fetch401 as typeof fetch,
        now: () => T0,
      });
      expect(await provider()).toEqual({});
    }
    const fetchDot = vi.fn(async () =>
      json(200, { token: "ghs_op", expiresAt: "2026-01-01T01:00:00Z", owner: "cogni-dao", repo: ".." })
    );
    const providerDot = createSandboxPushTokenEnv({
      ...fleet,
      fetch: fetchDot as typeof fetch,
      now: () => T0,
    });
    expect(await providerDot()).toEqual({ GH_TOKEN: "ghs_op" });
  });
});
