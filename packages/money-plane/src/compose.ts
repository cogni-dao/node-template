// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/money-plane/compose`
 * Purpose: The money-plane extension point. The package owns the baseline rows every node ships; a node adds its own
 *   planes and declares the costs it cannot read through one `MoneyPlaneExtension`, never by copying the composition.
 * Scope: Pure composition over injected services (`MoneyPlaneHost`). No env, no node import, no IO until a reader runs.
 * Invariants:
 *   - ONE_WALLET_ROW_PER_ADDRESS: two roles on one address are one balance; the first role's id names the row and labels join with " · ".
 *   - NO_READER_NO_ROW: a reader is composed only when its inputs exist (a set wallet address, an injected query); a missing input is a gap, never a row.
 *   - ONE_FLOW_ONE_ROW: the vendor account that funds a cost is the row's `paidFrom` label, never its own row.
 *   - NODE_ADDS_ONLY: an added plane id that equals a baseline id, or that two sources add, throws naming both sources.
 *   - ORDER_FREE: the composed rows do not depend on the order of the sources.
 *   - GAP_IS_A_ROW: a declared gap renders as its own cost row, burn not measured; the summary cards never list gaps.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/money-plane-extension-point, https://node-template.cognidao.org/knowledge/node-plugin-architecture
 * @beta
 */

import { BASE_USDC_ADDRESS, baseWalletReader } from "./readers/base-wallet";
import {
  CREDIT_PURCHASE_INCOME_PLANE,
  type CreditPurchaseTotals,
  creditPurchaseIncomeReader,
} from "./readers/credit-purchase-income";
import { unknownRow } from "./row";
import type {
  FetchLike,
  MoneyPlaneRow,
  PayAction,
  PlaneReader,
  Rail,
} from "./types";

/** A cost the node knows it has but cannot read. It renders as a cost row with burn not measured, and Runway is unknown. @beta */
export interface MoneyPlaneGap {
  readonly id: string;
  readonly label: string;
  /** Work item that closes the gap, e.g. "task.5361". */
  readonly workItem: string;
}

/** Aggregated in the database: priced AI spend and the number of receipts with no cost. */
export interface AiSpendTotals {
  /** Σ response_cost_usd of receipts that carry a cost; a real $0 counts here. */
  pricedUsd: number;
  /** Receipts whose cost is null. Unpriced, never $0. */
  unpricedCount: number;
}

/** The services the baseline readers and a node's added planes receive. Not the tool host. @beta */
export interface MoneyPlaneHost {
  readonly fetch: FetchLike;
  /** Base JSON-RPC endpoint for wallet reads. */
  readonly rpcUrl: string;
  /** USDC token on Base; defaults to `BASE_USDC_ADDRESS`. */
  readonly usdcAddress?: string;
  /** Repo-spec addresses; null or undefined when the node names none (no address, no row). */
  readonly wallets: {
    readonly daoTreasury?: string | null | undefined;
    readonly operator?: string | null | undefined;
    readonly steward?: string | null | undefined;
  };
  /** The credited-purchases income query, or null when no ledger is reachable (gap `income-ledger`). */
  readonly creditPurchases: ((since: Date, signal: AbortSignal) => Promise<CreditPurchaseTotals>) | null;
  /** Income window in days; default 30. */
  readonly incomeWindowDays?: number;
  /** This node's LiteLLM AI receipts since `since`, or null when no receipt ledger is reachable (gap `ai`). */
  readonly aiSpend: ((since: Date, signal: AbortSignal) => Promise<AiSpendTotals>) | null;
  /** AI window in days; default 7. */
  readonly aiWindowDays?: number;
  /** Who funds the AI row. Default "Operator". */
  readonly ai?: { readonly paidFrom?: { readonly label: string } };
  /**
   * The Hosting row. Default: paid by the operator at $0/day on its free tier. `null`: the node reads hosting itself
   * and adds its own row.
   */
  readonly hosting?: {
    readonly paidFrom?: { readonly label: string };
    readonly usdPerDay?: number;
    /** One Notes cell entry, e.g. "Free tier". */
    readonly note?: string;
  } | null;
  /** One dialog line on the operator wallet row: how money moves. */
  readonly moneyChain?: string;
  readonly now?: () => Date;
}

/** Row ids the baseline owns. A node can add none of them, whether or not the row exists this time. @beta */
export const CREDIT_PURCHASES_PLANE = CREDIT_PURCHASE_INCOME_PLANE;
export const AI_COST_PLANE = "cost:ai";
export const HOSTING_COST_PLANE = "cost:hosting";
/** Wallet row ids, in role order. The first role on a shared address names the row. @beta */
export const WALLET_PLANE_IDS = ["base:dao-treasury", "base:operator-wallet", "base:steward-wallet"] as const;

/** What a node declares. @beta */
export interface MoneyPlaneExtension {
  /** Planes this node adds. New ids use the node prefix `<node>.<flow>`. A factory whose credential is missing returns none and declares a gap. */
  readonly add?: (host: MoneyPlaneHost) => readonly PlaneReader[];
  /** Costs this node has but cannot read. */
  readonly gaps?: readonly MoneyPlaneGap[];
}

/** One named declaration; `source` appears in every construction error. @beta */
export interface MoneyPlaneSource {
  readonly source: string;
  readonly extension: MoneyPlaneExtension;
}

/** @beta */
export interface BaselinePlanes {
  readonly readers: readonly PlaneReader[];
  /** Baseline gaps, from host configuration before any read. */
  readonly gaps: readonly MoneyPlaneGap[];
  /** Plane id of the row that holds the DAO treasury address, or null. */
  readonly treasuryPlane: string | null;
  /** Explorer page of the steward wallet, or null. */
  readonly stewardWalletUrl: string | null;
}

const STEWARD_RAIL: Rail = { kind: "steward-manual", status: "supported" };
const NO_RAIL: Rail = { kind: "none", status: "unsupported" };
const DEFAULT_MONEY_CHAIN = "User payments → operator wallet → steward wallet → OpenRouter";
/** Human checkout for OpenRouter credit, paid from the steward wallet. */
export const OPENROUTER_CHECKOUT_URL = "https://openrouter.ai/settings/credits";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const GAP_WORK_ITEM = "task.0282";

function withRow(reader: PlaneReader, extra: Partial<MoneyPlaneRow>): PlaneReader {
  return {
    ...reader,
    ...(extra.rail === undefined ? {} : { rail: extra.rail }),
    read: async (signal) => ({ ...(await reader.read(signal)), ...extra }),
  };
}

interface WalletRole {
  name: string;
  label: string;
  address: string;
  payAction?: PayAction;
  rail: Rail;
  note?: string;
}

/**
 * This node's own AI use: LiteLLM `llm_usage` receipts in the window ÷ window days → USD per day. A receipt with a null
 * cost is unpriced, never $0: any such receipt makes the row `burn_unmeasured`. A real $0 (a free model) is priced.
 */
function aiCostReader(
  query: (since: Date, signal: AbortSignal) => Promise<AiSpendTotals>,
  windowDays: number,
  paidFrom: string,
  now: () => Date,
): PlaneReader {
  const plane = AI_COST_PLANE;
  const label = "AI";
  return {
    plane,
    label,
    kind: "usage",
    async read(signal): Promise<MoneyPlaneRow> {
      const at = now();
      const observedAt = at.toISOString();
      const since = new Date(at.getTime() - windowDays * 86_400_000);
      try {
        if (signal.aborted) throw new Error("aborted");
        const totals = await query(since, signal);
        const pricedUsd = Number(totals?.pricedUsd);
        const unpricedCount = Number(totals?.unpricedCount);
        if (
          !Number.isFinite(pricedUsd) ||
          pricedUsd < 0 ||
          !Number.isInteger(unpricedCount) ||
          unpricedCount < 0
        )
          throw new Error("totals invalid");
        if (unpricedCount > 0)
          return {
            ...unknownRow({
              plane,
              label,
              kind: "usage",
              reasonCode: "burn_unmeasured",
              observedAt,
            }),
            notes: [`${unpricedCount} calls unpriced`, `${windowDays}d`],
            payer: paidFrom,
            beneficiary: "This node",
          };
        return {
          plane,
          label,
          kind: "usage",
          balance: null,
          currency: "USD",
          burnPerDay: pricedUsd / windowDays,
          runwayDays: null,
          grade: "INFO",
          observedAt,
          source: `charge_receipts · litellm llm_usage · trailing ${windowDays} days`,
          sourceObservedAt: observedAt,
          freshness: "current",
          payer: paidFrom,
          beneficiary: "This node",
          coverage: "direct",
          notes: [`${windowDays}d`],
        };
      } catch {
        return {
          ...unknownRow({ plane, label, kind: "usage", reasonCode: "unreadable", observedAt, detail: "AI receipts read failed" }),
          payer: paidFrom,
          beneficiary: "This node",
        };
      }
    },
  };
}

/** A declared cost: one row, no IO. Default: the operator pays $0/day on its free tier. */
function hostingReader(
  hosting: NonNullable<MoneyPlaneHost["hosting"]>,
  now: () => Date,
): PlaneReader {
  const plane = HOSTING_COST_PLANE;
  const label = "Hosting";
  const usdPerDay = hosting.usdPerDay ?? 0;
  const note = hosting.note ?? (usdPerDay === 0 ? "Free tier" : undefined);
  return {
    plane,
    label,
    kind: "usage",
    async read(): Promise<MoneyPlaneRow> {
      const observedAt = now().toISOString();
      return {
        plane,
        label,
        kind: "usage",
        balance: null,
        currency: "USD",
        burnPerDay: usdPerDay,
        runwayDays: null,
        grade: "INFO",
        observedAt,
        source: "declared by the node configuration",
        sourceObservedAt: observedAt,
        freshness: "current",
        payer: hosting.paidFrom?.label ?? "Operator",
        beneficiary: "This node",
        coverage: "direct",
        ...(note ? { notes: [note] } : {}),
      };
    },
  };
}

/** A gap is a cost row too: burn not measured, the closing work item in Notes. */
function gapReader(gap: MoneyPlaneGap, now: () => Date): PlaneReader {
  const plane = `gap:${gap.id}`;
  return {
    plane,
    label: gap.label,
    kind: "usage",
    async read(): Promise<MoneyPlaneRow> {
      return {
        ...unknownRow({ plane, label: gap.label, kind: "usage", reasonCode: "burn_unmeasured", observedAt: now().toISOString() }),
        notes: [gap.workItem],
      };
    },
  };
}

/**
 * The rows every node ships: credit-purchase income, this node's AI and hosting costs, and one row per set wallet
 * address. A reader exists only when its inputs do; a missing ledger or AI receipts query is a baseline gap.
 * Never throws; an unreadable source is an UNKNOWN row.
 * @beta
 */
export function baselinePlanes(host: MoneyPlaneHost): BaselinePlanes {
  const now = host.now ?? (() => new Date());
  const usdcAddress = host.usdcAddress ?? BASE_USDC_ADDRESS;
  const steward = host.wallets.steward ?? null;
  const roles: (Omit<WalletRole, "address"> & { address: string | null | undefined })[] = [
    {
      name: "dao-treasury",
      label: "DAO treasury",
      address: host.wallets.daoTreasury,
      rail: { kind: "dao-vote", status: "planned", guide: "governance" },
    },
    {
      name: "operator-wallet",
      label: "Operator wallet",
      address: host.wallets.operator,
      // Fund-steward moves operator USDC to the steward; without a steward there is nowhere to send it.
      ...(steward
        ? { payAction: { kind: "fund-steward" as const }, rail: STEWARD_RAIL }
        : { rail: { kind: "steward-manual" as const, status: "unsupported" as const } }),
      note: host.moneyChain ?? DEFAULT_MONEY_CHAIN,
    },
    {
      name: "steward-wallet",
      label: "Steward wallet",
      address: steward,
      rail: NO_RAIL,
      note: "Human-custodied; pays OpenRouter in USDC",
    },
  ];
  let treasuryPlane: string | null = null;
  const accounts = new Map<string, WalletRole>();
  for (const role of roles) {
    // No address, no row: a wallet the node does not name is not a read that failed.
    if (!role.address || !ADDRESS.test(role.address)) continue;
    const key = role.address.toLowerCase();
    const prior = accounts.get(key);
    if (role.name === "dao-treasury") treasuryPlane = `base:${prior?.name ?? role.name}`;
    if (prior) {
      prior.label = `${prior.label} · ${role.label}`;
      if (prior.payAction === undefined && role.payAction !== undefined) {
        prior.payAction = role.payAction;
        prior.rail = role.rail;
      }
      if (prior.note === undefined && role.note !== undefined) prior.note = role.note;
    } else accounts.set(key, { ...role, address: role.address });
  }

  const gaps: MoneyPlaneGap[] = [];
  const readers: PlaneReader[] = [];
  const windowDays = host.incomeWindowDays ?? 30;
  if (host.creditPurchases) readers.push(creditPurchaseIncomeReader({ query: host.creditPurchases, windowDays, now }));
  else gaps.push({ id: "income-ledger", label: "Credit purchases ledger", workItem: GAP_WORK_ITEM });
  if (host.aiSpend)
    readers.push(aiCostReader(host.aiSpend, host.aiWindowDays ?? 7, host.ai?.paidFrom?.label ?? "Operator", now));
  else gaps.push({ id: "ai", label: "AI spend", workItem: GAP_WORK_ITEM });
  for (const { rail, note, ...account } of accounts.values())
    readers.push(
      withRow(
        baseWalletReader({
          name: account.name,
          label: account.label,
          address: account.address,
          rpcUrl: host.rpcUrl,
          fetch: host.fetch,
          usdcAddress,
          now,
          ...(account.payAction ? { payAction: account.payAction } : {}),
        }),
        { rail, ...(note ? { note } : {}) },
      ),
    );
  if (host.hosting !== null) readers.push(hostingReader(host.hosting ?? {}, now));

  return {
    readers,
    gaps,
    treasuryPlane,
    stewardWalletUrl: steward ? `https://basescan.org/address/${steward}` : null,
  };
}

const RESERVED = new Set<string>([CREDIT_PURCHASES_PLANE, AI_COST_PLANE, HOSTING_COST_PLANE, ...WALLET_PLANE_IDS]);

/**
 * The one composition path: baseline rows plus each source's `add`, baseline gaps plus each source's `gaps`; each gap
 * also becomes a cost row (`gap:<id>`), so the table shows it and the summary cards stay plain totals.
 * Throws on an added id that is reserved or that two sources add, and on a gap id declared twice; every error names the sources.
 * @beta
 */
export function composeMoneyPlanes(
  baseline: Pick<BaselinePlanes, "readers" | "gaps">,
  sources: readonly MoneyPlaneSource[],
  host: MoneyPlaneHost,
): { readers: PlaneReader[]; gaps: MoneyPlaneGap[] } {
  const added = new Map<string, string>();
  const extra: PlaneReader[] = [];
  const gapSource = new Map<string, string>();
  const gaps: MoneyPlaneGap[] = [];
  const addGap = (gap: MoneyPlaneGap, source: string) => {
    const prior = gapSource.get(gap.id);
    if (prior !== undefined)
      throw new Error(`MONEY_PLANE_DUPLICATE_GAP: gap "${gap.id}" is declared by both ${prior} and ${source}`);
    gapSource.set(gap.id, source);
    gaps.push(gap);
  };
  for (const gap of baseline.gaps) addGap(gap, "baseline");
  for (const { source, extension } of [...sources].sort((a, b) => a.source.localeCompare(b.source))) {
    for (const reader of extension.add?.(host) ?? []) {
      if (RESERVED.has(reader.plane) || reader.plane.startsWith("gap:") || baseline.readers.some((b) => b.plane === reader.plane))
        throw new Error(`MONEY_PLANE_RESERVED: ${source} adds "${reader.plane}", which is a baseline plane`);
      const prior = added.get(reader.plane);
      if (prior !== undefined)
        throw new Error(`MONEY_PLANE_DUPLICATE: "${reader.plane}" is added by both ${prior} and ${source}`);
      added.set(reader.plane, source);
      extra.push(reader);
    }
    for (const gap of extension.gaps ?? []) addGap(gap, source);
  }
  const now = host.now ?? (() => new Date());
  return { readers: [...baseline.readers, ...extra, ...gaps.map((gap) => gapReader(gap, now))], gaps };
}

/**
 * Package conformance (plugin rule 6): unique ids; a read with an aborted signal returns a row for its own plane
 * without throwing; a read with a live signal never returns `unconfigured`. Run it in a node test over the composed
 * readers with stub credentials, `fetch` and queries, so a real reader never fails it for a missing key. In
 * production a missing credential is a gap, so `unconfigured` cannot reach the page.
 * @beta
 */
export async function assertMoneyPlaneConformance(readers: readonly PlaneReader[]): Promise<void> {
  const seen = new Set<string>();
  for (const reader of readers) {
    if (seen.has(reader.plane)) throw new Error(`MONEY_PLANE_CONFORMANCE: plane "${reader.plane}" appears twice`);
    seen.add(reader.plane);
  }
  const aborted = AbortSignal.abort();
  for (const reader of readers) {
    let row: MoneyPlaneRow;
    try {
      row = await reader.read(aborted);
    } catch (error) {
      throw new Error(`MONEY_PLANE_CONFORMANCE: plane "${reader.plane}" threw on an aborted read: ${String(error)}`);
    }
    if (row.plane !== reader.plane)
      throw new Error(`MONEY_PLANE_CONFORMANCE: reader "${reader.plane}" returned a row for "${row.plane}"`);
  }
  const live = new AbortController().signal;
  for (const reader of readers) {
    let row: MoneyPlaneRow;
    try {
      row = await reader.read(live);
    } catch (error) {
      throw new Error(`MONEY_PLANE_CONFORMANCE: plane "${reader.plane}" threw on a live read: ${String(error)}`);
    }
    if (row.reasonCode === "unconfigured")
      throw new Error(
        `MONEY_PLANE_CONFORMANCE: plane "${reader.plane}" returned unconfigured on a live read; a missing input is a gap, not a row`,
      );
  }
}
