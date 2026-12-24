// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/money-plane/tests/compose`
 * Purpose: Prove the money-plane extension point: baseline rows exist only when their inputs do (else a gap), Hosting is a $0 free-tier row by default, a node adds rows and declares gaps only as the contract allows, each gap is a cost row, null is unpriced and 0 is $0, cash and runway follow, and conformance catches bad readers.
 * Scope: Composition over a fake host; no network.
 * Invariants: ONE_WALLET_ROW_PER_ADDRESS, NO_READER_NO_ROW, NODE_ADDS_ONLY, ORDER_FREE, ONE_FLOW_ONE_ROW, GAP_IS_A_ROW
 * Side-effects: none
 * Links: src/compose.ts
 * @internal
 */

import { describe, expect, it } from "vitest";

import {
  type AiSpendTotals,
  assertMoneyPlaneConformance,
  baselinePlanes,
  composeMoneyPlanes,
  type FetchLike,
  type MoneyPlaneExtension,
  type MoneyPlaneGap,
  type MoneyPlaneHost,
  type MoneyPlaneSource,
  type PlaneReader,
  summarize,
  toUsd,
  unknownRow,
} from "../src/index";

const NOW = new Date("2026-10-24T00:00:00.000Z");
const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";
const USDC_7 = "0x" + (7_070_000).toString(16).padStart(64, "0");

/** A fetch whose eth_call answers `balance` USDC (6 decimals) for every wallet. */
const rpc =
  (hex: string): FetchLike =>
  async () => ({
    ok: true,
    status: 200,
    json: async () => ({ jsonrpc: "2.0", id: 1, result: hex }),
    text: async () => "",
  });
const offline: FetchLike = async () => {
  throw new Error("offline");
};

function host(over: Partial<MoneyPlaneHost> = {}): MoneyPlaneHost {
  return {
    fetch: offline,
    rpcUrl: "https://rpc.example",
    wallets: { daoTreasury: A, operator: B, steward: C },
    creditPurchases: async () => ({ totalUsdCents: 0, count: 0 }),
    aiSpend: async () => ({ pricedUsd: 0.7, unpricedCount: 0 }),
    now: () => NOW,
    ...over,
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
        unknownRow({ plane, label: plane, kind: "usage", reasonCode: "unreadable", observedAt: NOW.toISOString() })),
  };
}

const ids = (readers: readonly PlaneReader[]) => readers.map((r) => r.plane);
const gapIds = (gaps: readonly MoneyPlaneGap[]) => gaps.map((g) => g.id);
const adding = (source: string, ...planes: string[]): MoneyPlaneSource => ({
  source,
  extension: { add: () => planes.map((p) => reader(p)) },
});
const gap = (id: string): MoneyPlaneGap => ({ id, label: `Gap ${id}`, workItem: "task.1" });
const read = (r: PlaneReader | undefined) => r?.read(new AbortController().signal);

describe("baselinePlanes", () => {
  it("ships credit purchases, AI, one row per set wallet and a Hosting row; no baseline gap", () => {
    const b = baselinePlanes(host());
    expect(ids(b.readers)).toEqual([
      "income:credit-purchases",
      "cost:ai",
      "base:dao-treasury",
      "base:operator-wallet",
      "base:steward-wallet",
      "cost:hosting",
    ]);
    expect(b.gaps).toEqual([]);
  });

  it("Hosting defaults to the operator's free tier: $0/day, paid by Operator, note Free tier", async () => {
    const row = await read(baselinePlanes(host()).readers.find((r) => r.plane === "cost:hosting"));
    expect(row).toMatchObject({ label: "Hosting", burnPerDay: 0, currency: "USD", grade: "INFO", payer: "Operator", notes: ["Free tier"] });
    const paid = await read(
      baselinePlanes(host({ hosting: { paidFrom: { label: "This node" }, usdPerDay: 1.5 } })).readers.find((r) => r.plane === "cost:hosting"),
    );
    expect(paid).toMatchObject({ burnPerDay: 1.5, payer: "This node" });
    expect(paid?.notes).toBeUndefined();
  });

  it("removed rows are gone: no node-services, openrouter, operator-covered", () => {
    const planes = ids(baselinePlanes(host()).readers);
    for (const gone of ["income:node-services", "openrouter:account", "hosting:operator-covered", "ai:operator-covered"])
      expect(planes).not.toContain(gone);
  });

  it("no reader, no row: null queries and unset wallets make gaps and no rows", () => {
    const b = baselinePlanes(host({ creditPurchases: null, aiSpend: null, wallets: {}, hosting: null }));
    expect(b.readers).toEqual([]);
    expect(gapIds(b.gaps)).toEqual(["income-ledger", "ai"]);
    expect(b.treasuryPlane).toBeNull();
  });

  it("hosting null removes the Hosting row so the node can add its own", () => {
    expect(ids(baselinePlanes(host({ hosting: null })).readers)).not.toContain("cost:hosting");
  });

  it("an invalid address is not a wallet: no row", () => {
    expect(ids(baselinePlanes(host({ wallets: { daoTreasury: "nope", steward: C } })).readers).filter((i) => i.startsWith("base:"))).toEqual([
      "base:steward-wallet",
    ]);
  });

  it("one address for treasury and operator is one row, base:dao-treasury, labels joined", () => {
    const b = baselinePlanes(host({ wallets: { daoTreasury: A, operator: A, steward: C } }));
    expect(ids(b.readers).filter((id) => id.startsWith("base:"))).toEqual(["base:dao-treasury", "base:steward-wallet"]);
    expect(b.readers.find((r) => r.plane === "base:dao-treasury")?.label).toBe("DAO treasury · Operator wallet");
    expect(b.treasuryPlane).toBe("base:dao-treasury");
    expect(b.stewardWalletUrl).toBe(`https://basescan.org/address/${C}`);
  });

  it("names the treasury row when it is its own address", () => {
    expect(baselinePlanes(host()).treasuryPlane).toBe("base:dao-treasury");
  });
});

describe("AI row: null is unpriced, 0 is $0", () => {
  const aiRow = (totals: AiSpendTotals) => read(baselinePlanes(host({ aiSpend: async () => totals, ai: { paidFrom: { label: "OpenRouter" } } })).readers.find((r) => r.plane === "cost:ai"));

  it("priced spend is $/day over the 7d window and names the window and payer", async () => {
    const row = await aiRow({ pricedUsd: 7, unpricedCount: 0 });
    expect(row).toMatchObject({ kind: "usage", currency: "USD", burnPerDay: 1, grade: "INFO", payer: "OpenRouter" });
    expect(row?.notes).toEqual(["7d"]);
  });

  it("a free-model $0 receipt is a measured $0/day", async () => {
    expect(await aiRow({ pricedUsd: 0, unpricedCount: 0 })).toMatchObject({ burnPerDay: 0, grade: "INFO" });
  });

  it("an unpriced receipt is burn_unmeasured, not $0", async () => {
    const row = await aiRow({ pricedUsd: 7, unpricedCount: 3 });
    expect(row).toMatchObject({ reasonCode: "burn_unmeasured", burnPerDay: null, grade: "UNKNOWN" });
    expect(row?.notes).toEqual(["3 calls unpriced", "7d"]);
  });

  it("a failing query is unreadable, never a throw", async () => {
    const bad = baselinePlanes(host({ aiSpend: async () => { throw new Error("db down"); } })).readers.find((r) => r.plane === "cost:ai");
    expect(await read(bad)).toMatchObject({ reasonCode: "unreadable", burnPerDay: null });
  });
});

describe("composeMoneyPlanes", () => {
  const h = host();
  const baseline = baselinePlanes(h);

  it("an empty extension leaves the baseline rows and gaps unchanged", () => {
    const out = composeMoneyPlanes(baseline, [{ source: "n", extension: {} }], h);
    expect(ids(out.readers)).toEqual(ids(baseline.readers));
    expect(gapIds(out.gaps)).toEqual(gapIds(baseline.gaps));
    expect(composeMoneyPlanes(baseline, [], h)).toEqual({ readers: baseline.readers, gaps: baseline.gaps });
  });

  it("appends added planes and declared gaps; each gap is also a cost row, burn not measured", async () => {
    const out = composeMoneyPlanes(
      baseline,
      [{ source: "n", extension: { add: () => [reader("acme.fees")], gaps: [gap("acme-saas")] } }],
      h,
    );
    expect(ids(out.readers)).toEqual([...ids(baseline.readers), "acme.fees", "gap:acme-saas"]);
    expect(gapIds(out.gaps)).toEqual(["acme-saas"]);
    expect(await read(out.readers.at(-1))).toMatchObject({
      label: "Gap acme-saas",
      kind: "usage",
      burnPerDay: null,
      grade: "UNKNOWN",
      reasonCode: "burn_unmeasured",
      notes: ["task.1"],
    });
  });

  it("a node cannot add a gap: row id", () => {
    expect(() => composeMoneyPlanes(baseline, [adding("node-a", "gap:x")], h)).toThrow(/node-a adds "gap:x"/);
  });

  it("hands the host to add", () => {
    let seen: MoneyPlaneHost | undefined;
    composeMoneyPlanes(baseline, [{ source: "n", extension: { add: (x) => ((seen = x), []) } }], h);
    expect(seen).toBe(h);
  });

  it("throws naming both sources when two add one plane id", () => {
    expect(() => composeMoneyPlanes(baseline, [adding("node-a", "x.y"), adding("node-b", "x.y")], h)).toThrow(
      /"x\.y" is added by both node-a and node-b/,
    );
  });

  it.each([
    "income:credit-purchases",
    "cost:ai",
    "cost:hosting",
    "base:dao-treasury",
    "base:operator-wallet",
    "base:steward-wallet",
  ])("throws when a node adds the baseline or wallet id %s", (id) => {
    expect(() => composeMoneyPlanes(baseline, [adding("node-a", id)], h)).toThrow(/node-a adds .* baseline plane/);
  });

  it("a baseline id stays reserved even when its row is absent (no wallet address)", () => {
    const empty = host({ wallets: {} });
    expect(() => composeMoneyPlanes(baselinePlanes(empty), [adding("node-a", "base:steward-wallet")], empty)).toThrow(
      /node-a adds "base:steward-wallet"/,
    );
  });

  it("throws naming both sources when a gap id is declared twice, including against the baseline", () => {
    const withGap = (source: string, id: string): MoneyPlaneSource => ({ source, extension: { gaps: [gap(id)] } });
    expect(() => composeMoneyPlanes(baseline, [withGap("node-a", "z"), withGap("node-b", "z")], h)).toThrow(
      /gap "z" is declared by both node-a and node-b/,
    );
    const noAi = host({ aiSpend: null });
    expect(() => composeMoneyPlanes(baselinePlanes(noAi), [withGap("node-a", "ai")], noAi)).toThrow(
      /gap "ai" is declared by both baseline and node-a/,
    );
  });

  it("has no omit: an extension cannot remove a baseline row", () => {
    const extension = { omit: ["cost:ai"] } as unknown as MoneyPlaneExtension;
    expect(ids(composeMoneyPlanes(baseline, [{ source: "n", extension }], h).readers)).toContain("cost:ai");
  });

  it("does not depend on source order", () => {
    const a = adding("a", "p.one");
    const b = adding("b", "p.two");
    expect(ids(composeMoneyPlanes(baseline, [a, b], h).readers)).toEqual(ids(composeMoneyPlanes(baseline, [b, a], h).readers));
  });
});

describe("cash and runway over the composed rows", () => {
  async function summaryOf(over: Partial<MoneyPlaneHost>, sources: MoneyPlaneSource[] = []) {
    const h = host({ fetch: rpc(USDC_7), ...over });
    const composed = composeMoneyPlanes(baselinePlanes(h), sources, h);
    const rows = (await Promise.all(composed.readers.map((r) => r.read(new AbortController().signal)))).map((r) => toUsd(r, []));
    return { rows, summary: summarize({ rows }, { gaps: composed.gaps, windowDays: 30 }) };
  }

  it("cashUsd is the sum of the wallet rows by plane id, one per address", async () => {
    const { summary } = await summaryOf({});
    expect(summary.cashUsd).toBeCloseTo(3 * 7.07, 6);
    const aliased = await summaryOf({ wallets: { daoTreasury: A, operator: A, steward: C } });
    expect(aliased.summary.cashUsd).toBeCloseTo(2 * 7.07, 6);
  });

  it("cashUsd is null with no wallet row, and null when one wallet row is unreadable", async () => {
    expect((await summaryOf({ wallets: {} })).summary.cashUsd).toBeNull();
    const h = host({ fetch: rpc(USDC_7) });
    const readers = baselinePlanes(h).readers;
    const rows = (await Promise.all(readers.map((r) => r.read(new AbortController().signal)))).map((r) => toUsd(r, []));
    const broken = rows.map((r) => (r.plane === "base:operator-wallet" ? unknownRow({ plane: r.plane, label: r.label, kind: "wallet", reasonCode: "unreadable", observedAt: NOW.toISOString() }) : r));
    expect(summarize({ rows: broken }).cashUsd).toBeNull();
  });

  it("the free-tier Hosting row adds $0: Burn is AI alone and Runway is computed", async () => {
    const { summary } = await summaryOf({});
    expect(summary.burnPerDay).toBeCloseTo(0.1, 9);
    expect(summary.costCoverageGaps).toEqual([]);
    expect(summary.runwayDays).toBeCloseTo((3 * 7.07) / 0.1, 4);
  });

  it("every cost measured at $0/day: Runway reason no_burn, never costs_incomplete", async () => {
    const { summary } = await summaryOf({ aiSpend: async () => ({ pricedUsd: 0, unpricedCount: 0 }) });
    expect(summary.burnPerDay).toBe(0);
    expect(summary.runwayDays).toBeNull();
    expect(summary.runwayReason).toBe("no_burn");
  });

  it("with no gap, Runway = cashUsd ÷ burnPerDay; receipts never offset costs", async () => {
    const { summary } = await summaryOf({ hosting: null });
    expect(summary.incomePerDay).toBe(0);
    expect(summary.runwayReason).toBeNull();
    expect(summary.runwayDays).toBeCloseTo((3 * 7.07) / 0.1, 4);
    const rich = await summaryOf({ hosting: null, creditPurchases: async () => ({ totalUsdCents: 300_000, count: 9 }) });
    expect(rich.summary.runwayDays).toBeCloseTo((3 * 7.07) / 0.1, 4);
  });

  it("a declared extension gap forces Runway null even with every row read", async () => {
    const { rows, summary } = await summaryOf({ hosting: null }, [{ source: "n", extension: { gaps: [gap("saas")] } }]);
    expect(summary.runwayDays).toBeNull();
    expect(summary.runwayReason).toBe("costs_incomplete");
    expect(summary.costCoverageGaps).toEqual(["Gap saas"]);
    expect(rows.find((r) => r.plane === "gap:saas")?.grade).toBe("UNKNOWN");
    expect(summary.burnPerDay).toBeCloseTo(0.1, 9);
  });

  it("one unpriced AI receipt makes Runway null", async () => {
    const { summary } = await summaryOf({ hosting: null, aiSpend: async () => ({ pricedUsd: 7, unpricedCount: 1 }) });
    expect(summary.runwayDays).toBeNull();
    expect(summary.runwayReason).toBe("costs_incomplete");
    expect(summary.costCoverageGaps).toEqual(["AI"]);
  });
});

describe("assertMoneyPlaneConformance", () => {
  it("passes on the baseline with stub inputs", async () => {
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
      unknownRow({ plane: "a.two", label: "x", kind: "usage", reasonCode: "unreadable", observedAt: NOW.toISOString() }),
    );
    await expect(assertMoneyPlaneConformance([lying])).rejects.toThrow(/returned a row for "a\.two"/);
  });

  it("fails a live read that returns unconfigured", async () => {
    const unconfigured = reader("a.key", async () =>
      unknownRow({ plane: "a.key", label: "x", kind: "usage", reasonCode: "unconfigured", observedAt: NOW.toISOString() }),
    );
    await expect(assertMoneyPlaneConformance([unconfigured])).rejects.toThrow(/"a\.key" returned unconfigured on a live read/);
  });
});
