// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(admin)/admin/payments/money-plane.server`
 * Purpose: This node's money-plane composition — the package baseline (credited purchases, this node's AI use from LiteLLM receipts,
 *   the repo-spec wallets that are set) plus whatever the node declares, with the costs it cannot read named as gaps — as one snapshot projected
 *   to USD (ECB rate, fetched only when a non-dollar row exists) with the one summary the package UI renders.
 * Scope: Server-only. Reads repo-spec + server env and hands them to the package readers. Does not move funds,
 *   decide alerts, or render.
 * Invariants: Repo-spec approver authorization precedes credentials and provider reads. READERS_NEVER_THROW.
 *   Unreadable is UNKNOWN, never GREEN. Treasury is identified only from configuration. Every row carries its rail.
 * Side-effects: IO (Base JSON-RPC, ledger read, at most one FX read), one terminal MONEY_PLANE_SNAPSHOT log event.
 * Links: packages/money-plane, https://cognidao.org/knowledge/finances-expert
 * @public
 */

import "server-only";

import {
	BASE_PUBLIC_RPC_URL,
	baselinePlanes,
	composeMoneyPlanes,
	fetchEcbRate,
	type FetchLike,
	type MoneyPlaneGap,
	type MoneyPlaneHost,
	type MoneyPlaneSnapshot,
	OPENROUTER_CHECKOUT_URL as PACKAGE_OPENROUTER_CHECKOUT_URL,
	type PlaneReader,
	type ReportSummary,
	summarize,
	takeSnapshot,
	toUsd,
	type UsdRate,
} from "@cogni/money-plane";
import { redirect } from "next/navigation";

import { aiSpendQuery, creditPurchasesQuery } from "@/bootstrap/capabilities/finance";
import { getContainer } from "@/bootstrap/container";
import { getServerSessionUser } from "@/lib/auth/server";
import { nodeExtensions } from "@/node-extensions";
import {
	getDaoTreasuryAddress,
	getOperatorWalletConfig,
	getStewardWalletConfig,
} from "@/shared/config";
import { serverEnv } from "@/shared/env";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";
import { USDC_TOKEN_ADDRESS } from "@/shared/web3";

const log = makeLogger({ route: "admin.payments" });

const SNAPSHOT_TIMEOUT_MS = 8_000;
/** The human checkout the steward wallet pays into; the row's Action opens it. */
export const OPENROUTER_CHECKOUT_URL = PACKAGE_OPENROUTER_CHECKOUT_URL;
const DOLLAR = new Set(["USD", "USDC"]);
/** Trailing window for credited purchases; the Cash received card names it. */
const INCOME_WINDOW_DAYS = 30;
const MONEY_CHAIN = "User payments → operator wallet → steward wallet → OpenRouter";

const noStoreFetch: FetchLike = (url, init) => fetch(url, { ...init, cache: "no-store" });

export interface NodeFinanceSnapshot extends MoneyPlaneSnapshot {
	/** Plane id of the configured DAO treasury row, or null when repo-spec names none. */
	treasuryPlane: string | null;
	summary: ReportSummary;
	/** Explorer page of the steward wallet, for the "result unknown" check after a withdrawal. */
	stewardWalletUrl: string | null;
}

/** The composed rows: the package baseline, then this node's declared planes (none in node-template). */
function composition(): {
	readers: PlaneReader[];
	gaps: MoneyPlaneGap[];
	treasuryPlane: string | null;
	stewardWalletUrl: string | null;
} {
	const env = serverEnv();
	const host: MoneyPlaneHost = {
		fetch: noStoreFetch,
		rpcUrl: env.EVM_RPC_URL ?? BASE_PUBLIC_RPC_URL,
		usdcAddress: USDC_TOKEN_ADDRESS,
		wallets: {
			daoTreasury: getDaoTreasuryAddress(),
			operator: getOperatorWalletConfig()?.address,
			steward: getStewardWalletConfig()?.address,
		},
		creditPurchases: creditPurchasesQuery(),
		aiSpend: aiSpendQuery(),
		ai: { paidFrom: { label: "Operator" } },
		incomeWindowDays: INCOME_WINDOW_DAYS,
		moneyChain: MONEY_CHAIN,
	};
	const baseline = baselinePlanes(host);
	const composed = composeMoneyPlanes(
		baseline,
		nodeExtensions.moneyPlanes
			? [{ source: "node-extensions", extension: nodeExtensions.moneyPlanes }]
			: [],
		host,
	);
	return {
		readers: composed.readers,
		gaps: composed.gaps,
		treasuryPlane: baseline.treasuryPlane,
		stewardWalletUrl: baseline.stewardWalletUrl,
	};
}

/** Authorize at the data boundary, then emit one terminal event per admitted report read. */
export async function getMoneyPlaneSnapshot(): Promise<NodeFinanceSnapshot> {
	// Layouts may render concurrently with their children; gate before credentials or IO.
	const user = await getServerSessionUser();
	// ONE_ADMIN_CHECK: the caller's bound wallets against repo-spec approvers; the session's login wallet never decides. An unavailable check refuses too.
	const allowed = user
		? await getContainer().agentAuthority.adminCheck(user.id).catch(() => "unavailable" as const)
		: "denied";
	if (allowed !== "allow") redirect("/dashboard");

	const started = Date.now();
	try {
		const composed = composition();
		const snapshot = await takeSnapshot(composed.readers, {
			timeoutMs: SNAPSHOT_TIMEOUT_MS,
		});
		const foreign = new Set(
			snapshot.rows
				.flatMap((row) => [row, ...(row.children ?? [])])
				.map((row) => row.currency)
				.filter((c): c is string => Boolean(c) && !DOLLAR.has(c as string)),
		);
		// The FX read shares the page budget: whatever the snapshot left, never a second full budget.
		const fxSignal = AbortSignal.timeout(Math.max(SNAPSHOT_TIMEOUT_MS - (Date.now() - started), 1_000));
		const rates = (
			await Promise.all(
				[...foreign].map((currency) => fetchEcbRate(noStoreFetch, `${currency}USD`, fxSignal)),
			)
		).filter((rate): rate is UsdRate => rate !== null);
		const rows = snapshot.rows.map((row) => toUsd(row, rates));
		const summary = summarize(
			{ rows },
			{ treasuryPlane: composed.treasuryPlane, windowDays: INCOME_WINDOW_DAYS, gaps: composed.gaps },
		);
		log.info(
			{
				event: EVENT_NAMES.MONEY_PLANE_SNAPSHOT,
				outcome: "success",
				durationMs: Date.now() - started,
				worst: snapshot.worst,
				planes: rows.map((r) => ({
					plane: r.plane,
					grade: r.grade,
					reasonCode: r.reasonCode ?? null,
					hasBurn: r.burnPerDay !== null,
					hasBalance: r.balance !== null,
				})),
				gaps: composed.gaps.map((g) => g.id),
			},
			EVENT_NAMES.MONEY_PLANE_SNAPSHOT,
		);
		return {
			...snapshot,
			rows,
			treasuryPlane: composed.treasuryPlane,
			summary,
			stewardWalletUrl: composed.stewardWalletUrl,
		};
	} catch (error) {
		// takeSnapshot never rejects; this is the composition failing (env or
		// repo-spec unreadable). Log the enum, never the raw message.
		log.error(
			{
				event: EVENT_NAMES.MONEY_PLANE_SNAPSHOT,
				outcome: "error",
				errorCode: "composition_failed",
				durationMs: Date.now() - started,
				worst: "UNKNOWN",
				planes: [],
				gaps: [],
			},
			EVENT_NAMES.MONEY_PLANE_SNAPSHOT,
		);
		throw error;
	}
}
