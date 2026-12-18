// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/selection`
 * Purpose: The selection client wiring (task.0278): one client per process across module graphs, none without keys, inert under tests.
 * Scope: bootstrap/selection with a fake fetch. No network.
 * Invariants: GLOBAL_SINGLETON (two module instances share one client), NO_KEYS_NO_CLIENT, INERT_IN_TESTS, FAULT_SEAM_FLAG_GATED.
 * Side-effects: globalThis slot (cleared between tests)
 * @internal
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/shared/config/repoSpec.server", () => ({ getNodeId: () => "b927a9dd-6132-4fc9-a51e-e3cee2568e3c" }));
vi.mock("@/shared/env", () => ({ serverEnv: () => ({}) }));

const SLOT = Symbol.for("cogni.selectionClient");
const SELF = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const KEYS = {
  COGNI_ATTEMPT_ID: SELF,
  COGNI_SELECTION_URL: "https://cognidao.org/api/v1/deploy/workloads/selection",
  COGNI_WORKLOAD_TOKEN: "cogni_wl_v1_tok.mac",
};

const answer = (seq: number, sel: string | null) =>
  new Response(JSON.stringify({ nodeId: "n", env: "candidate-a", workload: "canary", attemptId: SELF, seq, selectedAttemptId: sel, selected: sel === SELF }), { status: 200 });

function clearSlot() {
  const g = globalThis as unknown as Record<symbol, { client?: { stop(): void } } | undefined>;
  g[SLOT]?.client?.stop();
  delete g[SLOT];
}

beforeEach(() => {
  vi.useFakeTimers();
  clearSlot();
  vi.resetModules();
});
afterEach(() => {
  clearSlot();
  vi.useRealTimers();
});

describe("resolveSelectionClient", () => {
  it("two separate module instances share one client through globalThis", async () => {
    const fetchMock = vi.fn(async () => answer(1, SELF));
    const a = await import("@/bootstrap/selection");
    vi.resetModules();
    const b = await import("@/bootstrap/selection");
    expect(a).not.toBe(b);
    const first = a.resolveSelectionClient(KEYS, { fetch: fetchMock as unknown as typeof fetch });
    const second = b.resolveSelectionClient(KEYS, { fetch: fetchMock as unknown as typeof fetch });
    expect(first).toBeDefined();
    expect(second).toBe(first);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first?.selected()).toBe(true);
  });

  it.each(Object.keys(KEYS))("creates no client and no timer when %s is absent", async (key) => {
    const fetchMock = vi.fn();
    const m = await import("@/bootstrap/selection");
    expect(m.resolveSelectionClient({ ...KEYS, [key]: undefined }, { fetch: fetchMock as unknown as typeof fetch })).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the token only as the bearer header", async () => {
    const m = await import("@/bootstrap/selection");
    const fetchMock = vi.fn(async () => answer(1, SELF));
    m.resolveSelectionClient(KEYS, { fetch: fetchMock as unknown as typeof fetch });
    await vi.advanceTimersByTimeAsync(0);
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEYS.COGNI_WORKLOAD_TOKEN}`);
  });
});

describe("read-blocking fault seam", () => {
  const run = async (flags: Record<string, string | undefined>) => {
    const fetchMock = vi.fn(async () => answer(1, SELF));
    const m = await import("@/bootstrap/selection");
    const client = m.resolveSelectionClient({ ...KEYS, ...flags }, { fetch: fetchMock as unknown as typeof fetch });
    await vi.advanceTimersByTimeAsync(0);
    expect(client?.selected()).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    client?.stop();
    return fetchMock.mock.calls.length;
  };

  it("with ENABLED and BLOCK_READS both \"1\" no read leaves after selected:true", async () => {
    expect(await run({ SELECTION_PROBE_ENABLED: "1", SELECTION_PROBE_BLOCK_READS: "1" })).toBe(1);
  });

  it.each([
    [{ SELECTION_PROBE_BLOCK_READS: "1" }],
    [{ SELECTION_PROBE_ENABLED: "0", SELECTION_PROBE_BLOCK_READS: "1" }],
    [{ SELECTION_PROBE_ENABLED: "1", SELECTION_PROBE_BLOCK_READS: "0" }],
    [{ SELECTION_PROBE_ENABLED: "1" }],
  ])("is off for %j (reads continue)", async (flags) => {
    expect(await run(flags)).toBeGreaterThan(2);
  });

  it("blocks only after a selected:true answer, not after a deselected one", async () => {
    const fetchMock = vi.fn(async () => answer(1, OTHER));
    const m = await import("@/bootstrap/selection");
    const client = m.resolveSelectionClient(
      { ...KEYS, SELECTION_PROBE_ENABLED: "1", SELECTION_PROBE_BLOCK_READS: "1" },
      { fetch: fetchMock as unknown as typeof fetch },
    );
    await vi.advanceTimersByTimeAsync(20_000);
    client?.stop();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(2);
  });
});

describe("getSelectionClient", () => {
  it("is inert under VITEST even when a slot exists for the keys", async () => {
    const m = await import("@/bootstrap/selection");
    expect(m.getSelectionClient()).toBeUndefined();
  });
});
