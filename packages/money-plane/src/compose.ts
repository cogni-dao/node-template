// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/money-plane/compose`
 * Purpose: The money-plane extension point. The package owns the baseline rows every node ships; a node adds its own
 *   planes and omits named baseline rows through one `MoneyPlaneExtension`, never by copying the composition.
 * Scope: Pure composition over injected services (`MoneyPlaneHost`). No env, no node import, no IO until a reader runs.
 * Invariants:
 *   - ONE_WALLET_ROW_PER_ADDRESS: two roles on one address are one balance; the first role's id names the row and labels join with " · ".
 *   - WALLETS_NOT_OMITTABLE: a node controls wallet rows only through its repo-spec addresses.
 *   - OMIT_ONLY_NAMED_BASELINE: `omit` accepts only `OMITTABLE_PLANE_IDS`; any other id throws.
 *   - NODE_ADDS_ONLY: an added plane id that equals a baseline id, or that two sources add, throws naming both sources.
 *   - ORDER_FREE: the composed rows do not depend on the order of the sources.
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
import { OPENROUTER_PLANE } from "./readers/openrouter";
import { unknownRow } from "./row";
import type {
  FetchLike,
  MoneyPlaneRow,
  PayAction,
  PlaneKind,
  PlaneReader,
  Rail,
  ReasonCode,
} from "./types";

/** The services the baseline readers and a node's added planes receive. Not the tool host. @beta */
export interface MoneyPlaneHost {
  readonly fetch: FetchLike;
  /** Base JSON-RPC endpoint for wallet reads. */
  readonly rpcUrl: string;
  /** USDC token on Base; defaults to `BASE_USDC_ADDRESS`. */
  readonly usdcAddress?: string;
  /** Repo-spec addresses; null or undefined when the node names none. */
  readonly wallets: {
    readonly daoTreasury?: string | null | undefined;
    readonly operator?: string | null | undefined;
    readonly steward?: string | null | undefined;
  };
  /** The credited-purchases income query, or null when no ledger is reachable. */
  readonly creditPurchases: ((since: Date, signal: AbortSignal) => Promise<CreditPurchaseTotals>) | null;
  /** Income window in days; default 30. */
  readonly incomeWindowDays?: number;
  /** One dialog line on the operator wallet row: how money moves. */
  readonly moneyChain?: string;
  readonly now?: () => Date;
}

/** Baseline rows a node may remove with `omit`. Wallet rows are not here: they follow repo-spec. @beta */
export const OMITTABLE_PLANE_IDS = [
  CREDIT_PURCHASE_INCOME_PLANE,
  "income:node-services",
  OPENROUTER_PLANE,
  "hosting:operator-covered",
  "ai:operator-covered",
] as const;
/** @beta */
export type OmittablePlaneId = (typeof OMITTABLE_PLANE_IDS)[number];

/** Wallet row ids, in role order. The first role on a shared address names the row. @beta */
export const WALLET_PLANE_IDS = ["base:dao-treasury", "base:operator-wallet", "base:steward-wallet"] as const;

/** What a node declares. @beta */
export interface MoneyPlaneExtension {
  /** Planes this node adds. New ids use the node prefix `<node>.<plane>`. */
  readonly add?: (host: MoneyPlaneHost) => readonly PlaneReader[];
  /** Baseline rows this node removes. */
  readonly omit?: readonly OmittablePlaneId[];
}

/** One named declaration; `source` appears in every construction error. @beta */
export interface MoneyPlaneSource {
  readonly source: string;
  readonly extension: MoneyPlaneExtension;
}

/** @beta */
export interface BaselinePlanes {
  readonly readers: readonly PlaneReader[];
  /** Plane id of the row that holds the DAO treasury address, or null. */
  readonly treasuryPlane: string | null;
  /** Explorer page of the steward wallet, or null. */
  readonly stewardWalletUrl: string | null;
}

const STEWARD_RAIL: Rail = { kind: "steward-manual", status: "supported" };
const NO_RAIL: Rail = { kind: "none", status: "unsupported" };
const OPERATOR_FUNDED: Rail = { kind: "none", status: "planned", guide: "Operator-funded" };
const DEFAULT_MONEY_CHAIN = "User payments → operator wallet → steward wallet → OpenRouter";
/** Human checkout for OpenRouter credit, paid from the steward wallet. */
export const OPENROUTER_CHECKOUT_URL = "https://openrouter.ai/settings/credits";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function staticReader(
  plane: string,
  label: string,
  kind: PlaneKind,
  reasonCode: ReasonCode,
  detail: string,
  extra: Partial<MoneyPlaneRow>,
  now: () => Date,
): PlaneReader {
  return {
    plane,
    label,
    kind,
    ...(extra.payAction ? { payAction: extra.payAction } : {}),
    ...(extra.rail ? { rail: extra.rail } : {}),
    async read(): Promise<MoneyPlaneRow> {
      return {
        ...unknownRow({ plane, label, kind, reasonCode, observedAt: now().toISOString(), detail }),
        ...extra,
      };
    },
  };
}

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
  address: string | null | undefined;
  payAction?: PayAction;
  rail: Rail;
  note?: string;
}

/**
 * The rows every node ships: credit-purchase and node-services income, one row per distinct wallet address, the
 * OpenRouter row, and the operator-covered hosting and AI rows. Never throws; an unreadable source is an UNKNOWN row.
 * @beta
 */
export function baselinePlanes(host: MoneyPlaneHost): BaselinePlanes {
  const now = host.now ?? (() => new Date());
  const usdcAddress = host.usdcAddress ?? BASE_USDC_ADDRESS;
  const steward = host.wallets.steward ?? null;
  const roles: WalletRole[] = [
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
    const key = role.address && ADDRESS.test(role.address) ? role.address.toLowerCase() : role.name;
    const prior = accounts.get(key);
    if (role.name === "dao-treasury" && role.address) treasuryPlane = `base:${prior?.name ?? role.name}`;
    if (prior) {
      prior.label = `${prior.label} · ${role.label}`;
      if (prior.payAction === undefined && role.payAction !== undefined) {
        prior.payAction = role.payAction;
        prior.rail = role.rail;
      }
      if (prior.note === undefined && role.note !== undefined) prior.note = role.note;
    } else accounts.set(key, { ...role });
  }

  const windowDays = host.incomeWindowDays ?? 30;
  const income = host.creditPurchases
    ? creditPurchaseIncomeReader({ query: host.creditPurchases, windowDays, now })
    : staticReader(
        CREDIT_PURCHASE_INCOME_PLANE,
        "Credit purchases",
        "income",
        "unreadable",
        "ledger unavailable",
        { rail: { kind: "split-inflow", status: "supported" } },
        now,
      );
  const openRouterPay: PayAction = {
    kind: "steward-checkout",
    vendor: "openrouter",
    checkoutUrl: OPENROUTER_CHECKOUT_URL,
  };
  const operatorCovered = (plane: OmittablePlaneId, label: string, detail: string) =>
    staticReader(
      plane,
      label,
      "usage",
      "unconfigured",
      detail,
      {
        source: "Operator sponsorship",
        payer: "Operator",
        beneficiary: "This node",
        coverage: "operator-covered",
        rail: OPERATOR_FUNDED,
      },
      now,
    );

  return {
    treasuryPlane,
    stewardWalletUrl: steward ? `https://basescan.org/address/${steward}` : null,
    readers: [
      income,
      staticReader(
        "income:node-services",
        "Node services",
        "income",
        "unconfigured",
        "no USDC service income yet",
        { rail: { kind: "x402-auto", status: "planned", guide: "node-service-usdc-northstar" } },
        now,
      ),
      ...[...accounts.values()].map(({ rail, note, ...account }) =>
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
      ),
      staticReader(
        OPENROUTER_PLANE,
        "OpenRouter credit",
        "prepaid",
        "unconfigured",
        "needs a management key · task.5361",
        { rail: STEWARD_RAIL, payAction: openRouterPay },
        now,
      ),
      operatorCovered("hosting:operator-covered", "Hosting", "Funded by operator · cost not yet shared"),
      operatorCovered("ai:operator-covered", "AI", "Funded by operator · usage not yet shared"),
    ],
  };
}

const RESERVED = new Set<string>([...OMITTABLE_PLANE_IDS, ...WALLET_PLANE_IDS]);

/**
 * The one composition path: baseline rows minus each source's `omit`, plus each source's `add`.
 * Throws on an unknown omit, an added id that is reserved, or an id two sources add; every error names the sources.
 * @beta
 */
export function composeMoneyPlanes(
  baseline: readonly PlaneReader[],
  sources: readonly MoneyPlaneSource[],
  host: MoneyPlaneHost,
): PlaneReader[] {
  const omitted = new Set<string>();
  for (const { source, extension } of sources) {
    for (const id of extension.omit ?? []) {
      if (!(OMITTABLE_PLANE_IDS as readonly string[]).includes(id))
        throw new Error(`MONEY_PLANE_OMIT_UNKNOWN: ${source} omits "${id}", which is not an omittable baseline plane`);
      omitted.add(id);
    }
  }
  const added = new Map<string, string>();
  const extra: PlaneReader[] = [];
  for (const { source, extension } of [...sources].sort((a, b) => a.source.localeCompare(b.source))) {
    for (const reader of extension.add?.(host) ?? []) {
      if (RESERVED.has(reader.plane) || baseline.some((b) => b.plane === reader.plane))
        throw new Error(`MONEY_PLANE_RESERVED: ${source} adds "${reader.plane}", which is a baseline plane`);
      const prior = added.get(reader.plane);
      if (prior !== undefined)
        throw new Error(`MONEY_PLANE_DUPLICATE: "${reader.plane}" is added by both ${prior} and ${source}`);
      added.set(reader.plane, source);
      extra.push(reader);
    }
  }
  return [...baseline.filter((reader) => !omitted.has(reader.plane)), ...extra];
}

/**
 * Package conformance (plugin rule 6): unique ids, and every reader answers an already-aborted signal with a row
 * for its own plane instead of throwing. Run it over the composed list in a node test.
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
}
