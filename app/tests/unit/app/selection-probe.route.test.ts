// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/selection-probe.route`
 * Purpose: GET /selection-probe does nothing unless SELECTION_PROBE_ENABLED is exactly "1", and breaks only a selected allocation (task.0278).
 * Scope: Route handler with a mocked env and a fake selection client. /version is checked under every flag combination.
 * Invariants: DISABLED_BY_DEFAULT, BREAK_NEEDS_FRESH_READ (refreshNow before the verdict), NO_SECRETS in the body.
 * Side-effects: none
 * @internal
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  env: {} as Record<string, string | undefined>,
  client: undefined as undefined | Record<string, unknown>,
  getSelectionClient: vi.fn(),
}));
vi.mock("@/shared/env", () => ({ serverEnv: () => h.env }));
vi.mock("@/bootstrap/selection", () => ({ getSelectionClient: h.getSelectionClient }));

import { GET as probe } from "@/app/(infra)/selection-probe/route";
import { GET as version } from "@/app/(infra)/version/route";

const SELF = "11111111-1111-4111-8111-111111111111";
const TOKEN = "cogni_wl_v1_super-secret-token.mac";
const URL_ = "https://cognidao.org/api/v1/deploy/workloads/selection";

function fakeClient(opts: { selectedBefore: boolean; selectedAfterRefresh: boolean }) {
  let selected = opts.selectedBefore;
  const refreshNow = vi.fn(async () => {
    selected = opts.selectedAfterRefresh;
  });
  return {
    refreshNow,
    selected: () => selected,
    state: () => ({ seq: 1_800_000_000_001, selectedAttemptId: selected ? SELF : null, known: true }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.env = {
    APP_BUILD_SHA: "0123456789abcdef0123456789abcdef01234567",
    COGNI_ATTEMPT_ID: SELF,
    COGNI_WORKLOAD_TOKEN: TOKEN,
    COGNI_SELECTION_URL: URL_,
  };
  h.getSelectionClient.mockImplementation(() => h.client);
  h.client = fakeClient({ selectedBefore: false, selectedAfterRefresh: true });
});

describe("disabled", () => {
  it.each([undefined, "0", "", "true", "yes"])("answers 404 when SELECTION_PROBE_ENABLED is %j, even with a client and break on", async (flag) => {
    h.env = { ...h.env, SELECTION_PROBE_ENABLED: flag, SELECTION_PROBE_BREAK_PUBLIC: "1" };
    const res = await probe();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "selection_disabled" });
    // The enable flag is checked before any client is created for the route.
    expect(h.getSelectionClient).not.toHaveBeenCalled();
    expect((h.client as ReturnType<typeof fakeClient>).refreshNow).not.toHaveBeenCalled();
  });

  it("answers 404 when enabled but this workload has no client", async () => {
    h.env = { ...h.env, SELECTION_PROBE_ENABLED: "1" };
    h.client = undefined;
    const res = await probe();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "selection_disabled" });
  });
});

describe("enabled", () => {
  it("answers 200 in the /version shape plus the selection state", async () => {
    h.env = { ...h.env, SELECTION_PROBE_ENABLED: "1" };
    h.client = fakeClient({ selectedBefore: true, selectedAfterRefresh: true });
    const res = await probe();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.buildSha).toBe(h.env.APP_BUILD_SHA);
    expect(typeof body.version).toBe("string");
    expect(body.attemptId).toBe(SELF);
    expect(body.selection).toEqual({ seq: 1_800_000_000_001, selectedAttemptId: SELF, selected: true, known: true });
    // Without the break flag the handler never forces a read.
    expect((h.client as ReturnType<typeof fakeClient>).refreshNow).not.toHaveBeenCalled();
  });

  it("never returns the token or the selection url", async () => {
    h.env = { ...h.env, SELECTION_PROBE_ENABLED: "1", SELECTION_PROBE_BREAK_PUBLIC: "1" };
    for (const res of [await probe(), await probe()]) {
      const text = await res.text();
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain("super-secret");
      expect(text).not.toContain(URL_);
    }
  });

  it("break on and selected after a fresh read answers 503", async () => {
    h.env = { ...h.env, SELECTION_PROBE_ENABLED: "1", SELECTION_PROBE_BREAK_PUBLIC: "1" };
    const client = fakeClient({ selectedBefore: false, selectedAfterRefresh: true });
    h.client = client;
    const res = await probe();
    expect(client.refreshNow).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "selection_probe_break" });
  });

  it("break on but not selected answers 200", async () => {
    h.env = { ...h.env, SELECTION_PROBE_ENABLED: "1", SELECTION_PROBE_BREAK_PUBLIC: "1" };
    const client = fakeClient({ selectedBefore: true, selectedAfterRefresh: false });
    h.client = client;
    const res = await probe();
    expect(client.refreshNow).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
  });

  it("break off (\"0\" or unset) answers 200 for a selected allocation", async () => {
    for (const flag of ["0", undefined]) {
      h.env = { ...h.env, SELECTION_PROBE_ENABLED: "1", SELECTION_PROBE_BREAK_PUBLIC: flag };
      h.client = fakeClient({ selectedBefore: true, selectedAfterRefresh: true });
      expect((await probe()).status).toBe(200);
    }
  });
});

describe("/version is untouched by every flag combination", () => {
  it.each([
    [undefined, undefined],
    ["1", undefined],
    ["1", "1"],
    ["0", "1"],
  ])("enabled=%j break=%j", async (enabled, brk) => {
    h.env = { ...h.env, SELECTION_PROBE_ENABLED: enabled, SELECTION_PROBE_BREAK_PUBLIC: brk };
    h.client = fakeClient({ selectedBefore: true, selectedAfterRefresh: true });
    const res = await version();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(expect.arrayContaining(["buildSha", "version"]));
    expect(body.selection).toBeUndefined();
    expect(body.attemptId).toBeUndefined();
    expect(h.getSelectionClient).not.toHaveBeenCalled();
    expect((h.client as ReturnType<typeof fakeClient>).refreshNow).not.toHaveBeenCalled();
  });
});
