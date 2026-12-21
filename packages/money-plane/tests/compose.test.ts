// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/money-plane/tests/compose`
 * Purpose: Prove the money-plane extension point: baseline rows are stable, a node adds and omits only what the contract allows, and conformance catches bad readers.
 * Scope: Composition over a fake host; no network.
 * Invariants: ONE_WALLET_ROW_PER_ADDRESS, WALLETS_NOT_OMITTABLE, OMIT_ONLY_NAMED_BASELINE, NODE_ADDS_ONLY, ORDER_FREE
 * Side-effects: none
 * Links: src/compose.ts
 * @internal
 */

import { describe, expect, it } from "vitest";

import {
  assertMoneyPlaneConformance,
  baselinePlanes,
  composeMoneyPlanes,
  type FetchLike,
  type MoneyPlaneExtension,
  type MoneyPlaneHost,
  type MoneyPlaneSource,
  OMITTABLE_PLANE_IDS,
  type PlaneReader,
  unknownRow,
} from "../src/index";

const NOW = new Date("2026-10-24T00:00:00.000Z");
const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";
const fetch: FetchLike = async () => {
  throw new Error("offline");
};

function host(wallets: MoneyPlaneHost["wallets"] = { daoTreasury: A, operator: B, steward: C }): MoneyPlaneHost {
  return {
    fetch,
    rpcUrl: "https://rpc.example",
    wallets,
    creditPurchases: async () => ({ totalUsdCents: 0, count: 0 }),
    now: () => NOW,
  };
}

function reader(plane: string, read?: PlaneReader["read"]): PlaneReader {
  return {
    plane,
    label: plane,
    kind: "usage",
    read:
      read ??
      (async () =>
        unknownRow({ plane, label: plane, kind: "usage", reasonCode: "unconfigured", observedAt: NOW.toISOString() })),
  };
}

const ids = (readers: readonly PlaneReader[]) => readers.map((r) => r.plane);
const adding = (source: string, ...planes: string[]): MoneyPlaneSource => ({
  source,
  extension: { add: () => planes.map((p) => reader(p)) },
});

describe("composeMoneyPlanes", () => {
  const h = host();
  const baseline = baselinePlanes(h);

  it("an empty extension leaves the baseline rows unchanged, ids and order", () => {
    expect(ids(composeMoneyPlanes(baseline.readers, [{ source: "n", extension: {} }], h))).toEqual(ids(baseline.readers));
    expect(ids(composeMoneyPlanes(baseline.readers, [], h))).toEqual([
      "income:credit-purchases",
      "income:node-services",
      "base:dao-treasury",
      "base:operator-wallet",
      "base:steward-wallet",
      "openrouter:account",
      "hosting:operator-covered",
      "ai:operator-covered",
    ]);
  });

  it("appends an added plane and removes an omitted baseline plane", () => {
    const out = composeMoneyPlanes(
      baseline.readers,
      [{ source: "n", extension: { add: () => [reader("acme.fees")], omit: ["hosting:operator-covered"] } }],
      h,
    );
    expect(ids(out)).toContain("acme.fees");
    expect(ids(out)).not.toContain("hosting:operator-covered");
    expect(out).toHaveLength(baseline.readers.length);
  });

  it("hands the host to add", () => {
    let seen: MoneyPlaneHost | undefined;
    composeMoneyPlanes(baseline.readers, [{ source: "n", extension: { add: (x) => ((seen = x), []) } }], h);
    expect(seen).toBe(h);
  });

  it("throws naming both sources when two add one plane id", () => {
    expect(() => composeMoneyPlanes(baseline.readers, [adding("node-a", "x.y"), adding("node-b", "x.y")], h)).toThrow(
      /"x\.y" is added by both node-a and node-b/,
    );
  });

  it.each([
    "income:credit-purchases",
    "base:dao-treasury",
    "base:operator-wallet",
    "base:steward-wallet",
    "openrouter:account",
  ])("throws when a node adds the baseline or wallet id %s", (id) => {
    expect(() => composeMoneyPlanes(baseline.readers, [adding("node-a", id)], h)).toThrow(/node-a adds .* baseline plane/);
  });

  it.each(["base:dao-treasury", "base:steward-wallet", "nope:unknown"])("throws when a node omits %s", (id) => {
    const extension = { omit: [id] } as unknown as MoneyPlaneExtension;
    expect(() => composeMoneyPlanes(baseline.readers, [{ source: "node-a", extension }], h)).toThrow(
      /node-a omits ".*not an omittable/,
    );
  });

  it("accepts every omittable id", () => {
    const out = composeMoneyPlanes(baseline.readers, [{ source: "n", extension: { omit: [...OMITTABLE_PLANE_IDS] } }], h);
    expect(ids(out)).toEqual(["base:dao-treasury", "base:operator-wallet", "base:steward-wallet"]);
  });

  it("does not depend on source order", () => {
    const a = adding("a", "p.one");
    const b = adding("b", "p.two");
    expect(ids(composeMoneyPlanes(baseline.readers, [a, b], h))).toEqual(ids(composeMoneyPlanes(baseline.readers, [b, a], h)));
  });
});

describe("baselinePlanes wallets", () => {
  it("one address for treasury and operator is one row, base:dao-treasury, labels joined", () => {
    const h = host({ daoTreasury: A, operator: A, steward: C });
    const b = baselinePlanes(h);
    const wallets = ids(b.readers).filter((id) => id.startsWith("base:"));
    expect(wallets).toEqual(["base:dao-treasury", "base:steward-wallet"]);
    expect(b.readers.find((r) => r.plane === "base:dao-treasury")?.label).toBe("DAO treasury · Operator wallet");
    expect(b.treasuryPlane).toBe("base:dao-treasury");
    expect(b.stewardWalletUrl).toBe(`https://basescan.org/address/${C}`);
  });

  it("names the treasury row when it is its own address, and null when no treasury is configured", () => {
    expect(baselinePlanes(host()).treasuryPlane).toBe("base:dao-treasury");
    expect(baselinePlanes(host({})).treasuryPlane).toBeNull();
  });
});

describe("assertMoneyPlaneConformance", () => {
  it("passes on the baseline", async () => {
    await expect(assertMoneyPlaneConformance(baselinePlanes(host()).readers)).resolves.toBeUndefined();
  });

  it("fails on a duplicate plane id", async () => {
    await expect(assertMoneyPlaneConformance([reader("a.b"), reader("a.b")])).rejects.toThrow(/"a\.b" appears twice/);
  });

  it("fails on a reader that throws", async () => {
    const bad = reader("a.bad", async () => {
      throw new Error("boom");
    });
    await expect(assertMoneyPlaneConformance([bad])).rejects.toThrow(/"a\.bad" threw/);
  });

  it("fails on a reader that returns another plane's row", async () => {
    const lying = reader("a.one", async () =>
      unknownRow({ plane: "a.two", label: "x", kind: "usage", reasonCode: "unconfigured", observedAt: NOW.toISOString() }),
    );
    await expect(assertMoneyPlaneConformance([lying])).rejects.toThrow(/returned a row for "a\.two"/);
  });
});
