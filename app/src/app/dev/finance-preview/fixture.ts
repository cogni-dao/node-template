// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Module: `app/dev/finance-preview/fixture`
 * Purpose: Explicitly synthetic Financials preview scenarios shaped like this node's real composition.
 * Scope: Static data only; no config, secrets, adapters or provider reads. Rows are projected to USD and summarized
 *   through the same package functions the server helper uses.
 * Invariants: Rows carry the same planes, labels, rails and reason codes the server composition produces.
 * Side-effects: none
 * Links: admin/payments/money-plane.server.ts, @cogni/money-plane/react
 * @internal
 */
import {
	type MoneyPlaneRow,
	type PayAction,
	type Rail,
	summarize,
	toUsd,
} from "@cogni/money-plane";

import type { NodeFinanceSnapshot } from "@/app/(admin)/admin/payments/money-plane.server";

export const PREVIEW_SCENARIOS = ["live-shaped", "sparse"] as const;
export type PreviewScenario = (typeof PREVIEW_SCENARIOS)[number];

const takenAt = "2026-10-26T19:42:00.000Z";
const observedAt = "2026-10-26T19:41:58.000Z";
/** The same actions and rails the server composition attaches (ONE_ROW_MODEL). */
const FUND_STEWARD: PayAction = { kind: "fund-steward" };
const STEWARD_RAIL: Rail = { kind: "steward-manual", status: "supported" };
const NO_RAIL: Rail = { kind: "none", status: "unsupported" };
const DAO_VOTE: Rail = { kind: "dao-vote", status: "planned", guide: "governance" };
const SPLIT: Rail = { kind: "split-inflow", status: "supported" };
const MONEY_CHAIN = "User payments → operator wallet → steward wallet → OpenRouter";

const PREVIEW_WALLETS: Record<string, string> = {
	"base:dao-treasury": `0x${"1".repeat(40)}`,
	"base:operator-wallet": `0x${"2".repeat(40)}`,
	"base:steward-wallet": `0x${"3".repeat(40)}`,
};
function walletIdentity(plane: string) {
	const address = PREVIEW_WALLETS[plane];
	return address ? { wallet: { address, network: "Base", explorerUrl: `https://basescan.org/address/${address}` } } : {};
}

function wallet(
	plane: string,
	label: string,
	balance: number,
	eth: string,
	rail: Rail,
	extra: Partial<MoneyPlaneRow> = {},
): MoneyPlaneRow {
	return {
		plane,
		label,
		kind: "wallet",
		...walletIdentity(plane),
		balance,
		currency: "USDC",
		burnPerDay: null,
		runwayDays: null,
		grade: "INFO",
		observedAt,
		source: "Base JSON-RPC",
		sourceObservedAt: observedAt,
		freshness: "current",
		detail: eth,
		notes: ["USDC on Base"],
		rail,
		...extra,
	};
}
function unreadableWallet(
	plane: string,
	label: string,
	rail: Rail,
	extra: Partial<MoneyPlaneRow> = {},
): MoneyPlaneRow {
	return {
		plane,
		label,
		kind: "wallet",
		...walletIdentity(plane),
		balance: null,
		currency: null,
		burnPerDay: null,
		runwayDays: null,
		grade: "UNKNOWN",
		observedAt,
		freshness: "unknown",
		sourceObservedAt: null,
		reasonCode: "unreadable",
		detail: "eth_call HTTP 503",
		notes: ["USDC on Base"],
		rail,
		...extra,
	};
}
function income(perDay: number, purchases: number, totalUsd: number): MoneyPlaneRow {
	return {
		plane: "income:credit-purchases",
		label: "Credit purchases",
		kind: "income",
		balance: null,
		currency: "USD",
		burnPerDay: perDay,
		runwayDays: null,
		grade: "INFO",
		observedAt,
		source: "payment_events · CREDITED · trailing 30 days",
		sourceObservedAt: observedAt,
		freshness: "current",
		detail: `${purchases} purchases · ${totalUsd.toFixed(2)} USD in 30d`,
		notes: ["30d"],
		rail: SPLIT,
	};
}
/** This node's own LiteLLM use, operator-paid: a measured $/day from receipts (7d). */
function aiCost(perDay: number): MoneyPlaneRow {
	return {
		plane: "cost:ai",
		label: "AI",
		kind: "usage",
		balance: null,
		currency: "USD",
		burnPerDay: perDay,
		runwayDays: null,
		grade: "INFO",
		observedAt,
		source: "charge_receipts · litellm llm_usage · trailing 7 days",
		sourceObservedAt: observedAt,
		freshness: "current",
		payer: "Operator",
		beneficiary: "This node",
		coverage: "direct",
		notes: ["7d"],
	};
}
/** The baseline Hosting row: the operator hosts this node on its free tier, $0/day. */
const hosting: MoneyPlaneRow = {
	plane: "cost:hosting",
	label: "Hosting",
	kind: "usage",
	balance: null,
	currency: "USD",
	burnPerDay: 0,
	runwayDays: null,
	grade: "INFO",
	observedAt,
	source: "declared by the node configuration",
	sourceObservedAt: observedAt,
	freshness: "current",
	payer: "Operator",
	beneficiary: "This node",
	coverage: "direct",
	notes: ["Free tier"],
};

function model(rows: MoneyPlaneRow[], worst: MoneyPlaneRow["grade"]): NodeFinanceSnapshot {
	const projected = rows.map((row) => toUsd(row, []));
	return {
		takenAt,
		worst,
		treasuryPlane: "base:dao-treasury",
		rows: projected,
		summary: summarize({ rows: projected }, { treasuryPlane: "base:dao-treasury", windowDays: 30 }),
		stewardWalletUrl: "https://basescan.org/address/0x3333333333333333333333333333333333333333",
	};
}

/** Every reader answered: no purchases yet, this node's AI use, three wallets, free-tier Hosting. */
export const liveShapedPreview: NodeFinanceSnapshot = model(
	[
		income(0, 0, 0),
		aiCost(0.42),
		hosting,
		wallet("base:dao-treasury", "DAO treasury", 74.52, "0.0021 ETH", DAO_VOTE),
		wallet("base:operator-wallet", "Operator wallet", 10.77, "0.0008 ETH", STEWARD_RAIL, {
			payAction: FUND_STEWARD,
			note: MONEY_CHAIN,
		}),
		wallet("base:steward-wallet", "Steward wallet", 7.07, "0.0003 ETH", NO_RAIL, {
			note: "Human-custodied; pays OpenRouter in USDC",
		}),
	],
	"UNKNOWN",
);

/** Wallets configured but the RPC is down, the AI receipts unreadable, and no ledger in this environment. */
export const sparsePreview: NodeFinanceSnapshot = model(
	[
		{
			...income(0, 0, 0),
			balance: null,
			currency: null,
			burnPerDay: null,
			grade: "UNKNOWN",
			reasonCode: "unreadable",
			detail: "ledger unavailable",
			sourceObservedAt: null,
			freshness: "unknown",
		},
		{
			...aiCost(0),
			balance: null,
			currency: null,
			burnPerDay: null,
			grade: "UNKNOWN",
			reasonCode: "unreadable",
			detail: "AI receipts read failed",
			sourceObservedAt: null,
			freshness: "unknown",
		},
		hosting,
		unreadableWallet("base:dao-treasury", "DAO treasury", DAO_VOTE),
		unreadableWallet("base:operator-wallet", "Operator wallet", STEWARD_RAIL, {
			payAction: FUND_STEWARD,
			note: MONEY_CHAIN,
		}),
		unreadableWallet("base:steward-wallet", "Steward wallet", NO_RAIL),
	],
	"UNKNOWN",
);

export function previewFor(scenario: string | undefined): {
	scenario: PreviewScenario;
	report: NodeFinanceSnapshot;
} {
	return scenario === "sparse"
		? { scenario: "sparse", report: sparsePreview }
		: { scenario: "live-shaped", report: liveShapedPreview };
}
