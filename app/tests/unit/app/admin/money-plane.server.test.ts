// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO
// @vitest-environment jsdom

/**
 * Module: `@tests/unit/app/admin/money-plane.server`
 * Purpose: Prove finance authorization runs before credentials or reader construction, the node composition
 *   (income → AI → set wallets, each with its rail and payAction; costs it cannot read are gaps), the USD projection and
 *   summary, and that the page binds the package FinanceReport (ONE_UI) with this node's kit and the fund-steward POST.
 * Scope: Real report helper, real package summary/projection, mocked session/config/provider/ledger seams; no network or database.
 * Invariants: Non-approvers never reach financial data, independently of layout rendering.
 * Side-effects: none
 * Links: src/app/(admin)/admin/payments/{money-plane.server,FinanceReportClient.client,page}.tsx
 * @internal
 */

import type { MoneyPlaneRow, PlaneReader } from "@cogni/money-plane";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	session: vi.fn(),
	approver: vi.fn(),
	env: vi.fn(),
	treasury: vi.fn(),
	operator: vi.fn(),
	steward: vi.fn(),
	snapshot: vi.fn(),
	fx: vi.fn(),
	query: vi.fn(),
	ai: vi.fn(),
	redirect: vi.fn(),
	refresh: vi.fn(),
	info: vi.fn(),
	error: vi.fn(),
}));

vi.mock("next/navigation", () => ({
	redirect: mocks.redirect,
	useRouter: () => ({ refresh: mocks.refresh }),
}));
vi.mock("@/components", async () => {
	const dialog = await import("@cogni/node-ui-kit/shadcn/dialog");
	const tooltip = await import("@cogni/node-ui-kit/shadcn/tooltip");
	const { createElement } = await import("react");
	type Props = { children?: ReactNode; asChild?: boolean } & Record<string, unknown>;
	return {
		...dialog,
		Tooltip: tooltip.Tooltip,
		TooltipTrigger: tooltip.TooltipTrigger,
		TooltipContent: tooltip.TooltipContent,
		Button: ({ children, asChild, variant: _v, size: _s, ...props }: Props) =>
			asChild ? children : createElement("button", { type: "button", ...props }, children),
		Input: (props: Record<string, unknown>) => createElement("input", props),
		Card: ({ children, className }: Props) => createElement("div", { className }, children),
		CardContent: ({ children, className }: Props) => createElement("div", { className }, children),
		PageContainer: ({ children }: Props) => createElement("div", null, children),
	};
});
vi.mock("@/lib/auth/server", () => ({ getServerSessionUser: mocks.session }));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({ agentAuthority: { adminCheck: mocks.approver } }),
}));
vi.mock("@/shared/config", () => ({
	getDaoTreasuryAddress: mocks.treasury,
	getOperatorWalletConfig: mocks.operator,
	getStewardWalletConfig: mocks.steward,
}));
vi.mock("@/shared/env", () => ({ serverEnv: mocks.env }));
vi.mock("@/shared/observability", () => ({
	EVENT_NAMES: { MONEY_PLANE_SNAPSHOT: "money_plane.snapshot" },
	makeLogger: () => ({ info: mocks.info, error: mocks.error }),
}));
vi.mock("@/shared/web3", () => ({ USDC_TOKEN_ADDRESS: "test-usdc" }));
vi.mock("@/bootstrap/capabilities/finance", () => ({ creditPurchasesQuery: mocks.query, aiSpendQuery: mocks.ai }));
vi.mock("@cogni/money-plane", async (importOriginal) => ({
	...(await importOriginal<typeof import("@cogni/money-plane")>()),
	BASE_PUBLIC_RPC_URL: "https://rpc.example",
	takeSnapshot: mocks.snapshot,
	fetchEcbRate: mocks.fx,
}));

import { assertMoneyPlaneConformance, StewardWithdrawalRejected, summarize } from "@cogni/money-plane";

import {
	FinanceReportClient,
	fundSteward,
	STEWARD_WITHDRAWAL_PATH,
} from "@/app/(admin)/admin/payments/FinanceReportClient.client";
import {
	getMoneyPlaneSnapshot,
	type NodeFinanceSnapshot,
	OPENROUTER_CHECKOUT_URL,
} from "@/app/(admin)/admin/payments/money-plane.server";
import FinancialsPage from "@/app/(admin)/admin/payments/page";
import { FinancePreviewClient } from "@/app/dev/finance-preview/FinancePreviewClient.client";
import { liveShapedPreview } from "@/app/dev/finance-preview/fixture";

const takenAt = "2026-10-25T00:00:00.000Z";
const report = { takenAt, rows: [] as MoneyPlaneRow[], worst: "UNKNOWN" as const };
const transactionHash = `0x${"a".repeat(60)}7890`;
const address = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const other = (n: string) => address.replace("abcd", n);
const FUND_STEWARD = { kind: "fund-steward" as const };
const OPENROUTER_CHECKOUT = {
	kind: "steward-checkout" as const,
	vendor: "openrouter" as const,
	checkoutUrl: OPENROUTER_CHECKOUT_URL,
};

function stubReader(plane: string, row: Partial<MoneyPlaneRow> = {}): PlaneReader {
	return {
		plane,
		label: plane,
		kind: "wallet",
		async read() {
			return {
				plane,
				label: plane,
				kind: "wallet",
				balance: null,
				currency: null,
				burnPerDay: null,
				runwayDays: null,
				grade: "UNKNOWN",
				observedAt: takenAt,
				...row,
			};
		},
	};
}

/** The wallet readers the composition handed to the snapshot runner. */
function walletReaders(): PlaneReader[] {
	return (mocks.snapshot.mock.calls[0]?.[0] as PlaneReader[]).filter((reader) => reader.plane.startsWith("base:"));
}

function admit() {
	vi.resetAllMocks();
	mocks.session.mockResolvedValue({ id: "admin", walletAddress: "approved-wallet" });
	mocks.approver.mockResolvedValue("allow");
	mocks.env.mockReturnValue({ OPENROUTER_API_KEY: "sk-or-test" });
	mocks.treasury.mockReturnValue(null);
	mocks.operator.mockReturnValue(null);
	mocks.steward.mockReturnValue(null);
	// Real wallet readers run in rowsOf(); a dead RPC keeps them offline and UNKNOWN.
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
	mocks.snapshot.mockResolvedValue(report);
	mocks.fx.mockResolvedValue(null);
	mocks.query.mockReturnValue(async () => ({ totalUsdCents: 0, count: 0 }));
	mocks.ai.mockReturnValue(async () => ({ pricedUsd: 0.7, unpricedCount: 0 }));
}

// jsdom has no ResizeObserver; the kit Tooltip (Radix) measures its trigger on mount. Every test that renders the report needs it.
beforeEach(() => {
	vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

describe("finance authorization at the read boundary", () => {
	beforeEach(() => {
		admit();
		// The one admin check reads the user's bound wallets: only the user id "admin" has a listed one.
		mocks.approver.mockImplementation(async (userId: string) => (userId === "admin" ? "allow" : "denied"));
		mocks.redirect.mockImplementation(() => {
			throw new Error("NEXT_REDIRECT");
		});
	});

	it.each([
		["anonymous", null],
		["walletless OAuth", { id: "oauth-user", walletAddress: null }],
		["non-approver", { id: "other-user", walletAddress: "other-wallet" }],
		// Defect: the login wallet is listed in repo-spec but nothing binds it to the user, so the one admin check refuses.
		["listed login wallet without a bound wallet", { id: "unbound-user", walletAddress: "approved-wallet" }],
	] as const)("denies %s before any financial reads", async (_label, user) => {
		mocks.session.mockResolvedValue(user);
		await expect(getMoneyPlaneSnapshot()).rejects.toThrow("NEXT_REDIRECT");
		expect(mocks.redirect).toHaveBeenCalledWith("/dashboard");
		if (user) expect(mocks.approver).toHaveBeenCalledWith(user.id);
		for (const read of [
			mocks.env,
			mocks.treasury,
			mocks.operator,
			mocks.steward,
			mocks.snapshot,
			mocks.query,
			mocks.ai,
			mocks.fx,
		]) {
			expect(read).not.toHaveBeenCalled();
		}
		expect(mocks.error).not.toHaveBeenCalled();
	});

	it("reads the report after the same repo-spec approver predicate allows the session", async () => {
		await expect(getMoneyPlaneSnapshot()).resolves.toEqual({
			...report,
			treasuryPlane: null,
			stewardWalletUrl: null,
			summary: {
				treasuryUsd: null,
				cashUsd: null,
				incomePerDay: null,
				incomeCoverageGaps: [],
				burnPerDay: null,
				runwayDays: null,
				runwayReason: "treasury_unreadable",
				costCoverageGaps: [],
				nextDeadline: null,
				windowDays: 30,
				ratesUsed: [],
				unconverted: [],
			},
		});
		expect(mocks.approver).toHaveBeenCalledWith("admin");
		expect(mocks.redirect).not.toHaveBeenCalled();
		expect(mocks.env).toHaveBeenCalledTimes(1);
		// No repo-spec address, no wallet row.
		expect(walletReaders()).toHaveLength(0);
		expect(mocks.snapshot).toHaveBeenCalledTimes(1);
		expect(mocks.fx).not.toHaveBeenCalled();
		expect(mocks.info).toHaveBeenCalledWith(
			expect.objectContaining({ event: "money_plane.snapshot", outcome: "success" }),
			"money_plane.snapshot",
		);
	});
});

describe("node composition", () => {
	beforeEach(admit);

	async function rowsOf(): Promise<MoneyPlaneRow[]> {
		const readers = mocks.snapshot.mock.calls[0]?.[0] as PlaneReader[];
		return Promise.all(readers.map((reader) => reader.read(new AbortController().signal)));
	}

	it("runs income, AI, one row per set wallet, then Hosting, in that order with short labels", async () => {
		mocks.treasury.mockReturnValue(address);
		mocks.operator.mockReturnValue({ address: other("1234") });
		mocks.steward.mockReturnValue({ address: other("5678") });
		const result = await getMoneyPlaneSnapshot();
		expect(result.treasuryPlane).toBe("base:dao-treasury");
		const readers = mocks.snapshot.mock.calls[0]?.[0] as PlaneReader[];
		expect(readers.map((reader) => reader.plane)).toEqual([
			"income:credit-purchases",
			"cost:ai",
			"base:dao-treasury",
			"base:operator-wallet",
			"base:steward-wallet",
			"cost:hosting",
		]);
		expect(walletReaders().map((reader) => reader.label)).toEqual([
			"DAO treasury",
			"Operator wallet",
			"Steward wallet",
		]);
	});

	it("the composed list with an empty node declaration passes package conformance", async () => {
		mocks.treasury.mockReturnValue(address);
		mocks.operator.mockReturnValue({ address: other("1234") });
		await getMoneyPlaneSnapshot();
		await expect(assertMoneyPlaneConformance(mocks.snapshot.mock.calls[0]?.[0] as PlaneReader[])).resolves.toBeUndefined();
	});

	it("attaches a rail to every row and the money chain to the operator wallet", async () => {
		mocks.treasury.mockReturnValue(address);
		mocks.operator.mockReturnValue({ address: other("1234") });
		mocks.steward.mockReturnValue({ address: other("5678") });
		await getMoneyPlaneSnapshot();
		const by = Object.fromEntries((await rowsOf()).map((row) => [row.plane, row]));
		expect(by["income:credit-purchases"]).toMatchObject({
			kind: "income",
			burnPerDay: 0,
			grade: "INFO",
			rail: { kind: "split-inflow", status: "supported" },
		});
		expect(by["cost:ai"]).toMatchObject({
			kind: "usage",
			currency: "USD",
			grade: "INFO",
			payer: "Operator",
			notes: ["7d"],
		});
		expect(by["cost:ai"]?.burnPerDay).toBeCloseTo(0.1, 9);
		expect(by["base:dao-treasury"]?.rail).toEqual({ kind: "dao-vote", status: "planned", guide: "governance" });
		expect(by["base:operator-wallet"]).toMatchObject({
			payAction: FUND_STEWARD,
			rail: { kind: "steward-manual", status: "supported" },
			note: "User payments → operator wallet → steward wallet → OpenRouter",
		});
		expect(by["base:steward-wallet"]?.rail).toEqual({ kind: "none", status: "unsupported" });
		expect(by["cost:hosting"]).toMatchObject({ label: "Hosting", burnPerDay: 0, payer: "Operator", notes: ["Free tier"] });
		expect(Object.keys(by).sort()).toEqual([
			"base:dao-treasury",
			"base:operator-wallet",
			"base:steward-wallet",
			"cost:ai",
			"cost:hosting",
			"income:credit-purchases",
		]);
	});

	it("preserves configured wallet rails, identity and actions when RPC reads time out", async () => {
		const actual = await vi.importActual<typeof import("@cogni/money-plane")>("@cogni/money-plane");
		const hungFetch = vi.fn(() => new Promise<Response>(() => {}));
		vi.stubGlobal("fetch", hungFetch);
		mocks.snapshot.mockImplementation((readers) => actual.takeSnapshot(readers, { timeoutMs: 1 }));
		mocks.treasury.mockReturnValue(address);
		mocks.operator.mockReturnValue({ address: other("1234") });
		mocks.steward.mockReturnValue({ address: other("5678") });

		const result = await getMoneyPlaneSnapshot();
		const expected = [
			["dao-treasury", address, { kind: "dao-vote", status: "planned", guide: "governance" }],
			["operator-wallet", other("1234"), { kind: "steward-manual", status: "supported" }],
			["steward-wallet", other("5678"), { kind: "none", status: "unsupported" }],
		] as const;
		for (const [name, walletAddress, rail] of expected) {
			expect(result.rows.find((row) => row.plane === `base:${name}`)).toMatchObject({
				grade: "UNKNOWN", reasonCode: "timeout", balance: null, rail,
				wallet: { address: walletAddress, network: "Base", explorerUrl: `https://basescan.org/address/${walletAddress}` },
			});
		}
		expect(result.rows.find((row) => row.plane === "base:operator-wallet")?.payAction).toEqual(FUND_STEWARD);
		expect(result.treasuryPlane).toBe("base:dao-treasury");
		expect(hungFetch).toHaveBeenCalled();
	});

	it("preserves the income rail when the ledger query times out", async () => {
		const actual = await vi.importActual<typeof import("@cogni/money-plane")>("@cogni/money-plane");
		const hungQuery = vi.fn(() => new Promise<never>(() => {}));
		mocks.query.mockReturnValue(hungQuery);
		mocks.snapshot.mockImplementation((readers) => actual.takeSnapshot(readers, { timeoutMs: 1 }));

		const result = await getMoneyPlaneSnapshot();
		expect(result.rows.find((row) => row.plane === "income:credit-purchases")).toMatchObject({
			kind: "income", grade: "UNKNOWN", reasonCode: "timeout", burnPerDay: null,
			rail: { kind: "split-inflow", status: "supported" },
		});
		expect(hungQuery).toHaveBeenCalledOnce();
	});

	it("puts fund-steward on the operator wallet only when a steward wallet exists, else marks the rail unsupported", async () => {
		mocks.treasury.mockReturnValue(address);
		mocks.operator.mockReturnValue({ address: other("1234") });
		mocks.steward.mockReturnValue({ address: other("5678") });
		await getMoneyPlaneSnapshot();
		const byName = Object.fromEntries(walletReaders().map((reader) => [reader.plane, reader]));
		expect(byName["base:operator-wallet"]?.payAction).toEqual(FUND_STEWARD);
		expect(byName["base:steward-wallet"]).not.toHaveProperty("payAction");
		expect(byName["base:dao-treasury"]).not.toHaveProperty("payAction");

		admit();
		mocks.operator.mockReturnValue({ address: other("1234") });
		await getMoneyPlaneSnapshot();
		const operatorOnly = walletReaders().find((reader) => reader.plane === "base:operator-wallet");
		expect(operatorOnly).not.toHaveProperty("payAction");
		const operatorRow = (await rowsOf()).find((row) => row.plane === "base:operator-wallet");
		expect(operatorRow?.rail).toEqual({ kind: "steward-manual", status: "unsupported" });
	});

	it("constructs one reader for aliased Base accounts, keeping the treasury id, the action and its rail", async () => {
		mocks.treasury.mockReturnValue(address);
		mocks.operator.mockReturnValue({ address: address.toUpperCase().replace("0X", "0x") });
		mocks.steward.mockReturnValue({ address });
		const result = await getMoneyPlaneSnapshot();
		expect(result.treasuryPlane).toBe("base:dao-treasury");
		expect(walletReaders()).toHaveLength(1);
		expect(walletReaders()[0]).toMatchObject({
			label: "DAO treasury · Operator wallet · Steward wallet",
			payAction: FUND_STEWARD,
		});
		const merged = (await rowsOf()).find((row) => row.plane === "base:dao-treasury");
		expect(merged).toMatchObject({
			rail: { kind: "steward-manual", status: "supported" },
			note: "User payments → operator wallet → steward wallet → OpenRouter",
		});
	});

	it("composes no wallet row for an unset or invalid address", async () => {
		mocks.treasury.mockReturnValue("invalid");
		mocks.operator.mockReturnValue({ address: "invalid" });
		const result = await getMoneyPlaneSnapshot();
		expect(result.treasuryPlane).toBeNull();
		expect(walletReaders()).toHaveLength(0);
	});

	it("builds one wallet row per set address and only those (steward-only node)", async () => {
		mocks.steward.mockReturnValue({ address: other("5678") });
		await getMoneyPlaneSnapshot();
		expect(walletReaders().map((reader) => reader.plane)).toEqual(["base:steward-wallet"]);
	});

	it("has no OpenRouter row and never calls OpenRouter: the vendor account is the AI row's paid-from label", async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		await getMoneyPlaneSnapshot();
		const rows = await rowsOf();
		expect(rows.map((r) => r.plane)).not.toContain("openrouter:account");
		expect(rows.find((r) => r.plane === "cost:ai")?.payer).toBe("Operator");
		expect(fetchSpy.mock.calls.some((call) => String(call[0]).includes("openrouter.ai"))).toBe(false);
		vi.unstubAllGlobals();
	});

	it("exposes the steward wallet explorer link for the result-unknown check", async () => {
		mocks.steward.mockReturnValue({ address: other("5678") });
		const result = await getMoneyPlaneSnapshot();
		expect(result.stewardWalletUrl).toBe(`https://basescan.org/address/${other("5678")}`);
	});

	it("reads income from the ledger seam, and declares a gap (no row) when no ledger is reachable", async () => {
		mocks.query.mockReturnValue(async () => ({ totalUsdCents: 4500, count: 3 }));
		await getMoneyPlaneSnapshot();
		const income = (await rowsOf()).find((row) => row.plane === "income:credit-purchases");
		expect(income?.burnPerDay).toBeCloseTo(1.5, 9);
		admit();
		mocks.query.mockReturnValue(null);
		const result = await getMoneyPlaneSnapshot();
		expect((await rowsOf()).map((row) => row.plane)).not.toContain("income:credit-purchases");
		expect(result.summary.costCoverageGaps).toContain("Credit purchases ledger");
		expect(mocks.info.mock.calls.at(-1)?.[0]).toMatchObject({ gaps: ["income-ledger"] });
	});

	it("AI row: a free-model $0 receipt is a real $0; an unpriced receipt is burn_unmeasured and makes Runway null", async () => {
		mocks.ai.mockReturnValue(async () => ({ pricedUsd: 0, unpricedCount: 0 }));
		await getMoneyPlaneSnapshot();
		expect((await rowsOf()).find((row) => row.plane === "cost:ai")).toMatchObject({ burnPerDay: 0, grade: "INFO" });

		admit();
		mocks.ai.mockReturnValue(async () => ({ pricedUsd: 7, unpricedCount: 2 }));
		mocks.treasury.mockReturnValue(address);
		mocks.snapshot.mockImplementation(async (readers: PlaneReader[]) => ({
			...report,
			rows: [
				...(await Promise.all(readers.map((reader) => reader.read(new AbortController().signal)))).filter(
					(row) => row.plane === "cost:ai",
				),
				{
					plane: "base:dao-treasury",
					label: "DAO treasury",
					kind: "wallet",
					balance: 100,
					currency: "USDC",
					burnPerDay: null,
					runwayDays: null,
					grade: "INFO",
					observedAt: takenAt,
					sourceObservedAt: takenAt,
					freshness: "current",
				},
			],
		}));
		const result = await getMoneyPlaneSnapshot();
		const ai = result.rows.find((row) => row.plane === "cost:ai");
		expect(ai).toMatchObject({ reasonCode: "burn_unmeasured", burnPerDay: null, notes: ["2 calls unpriced", "7d"] });
		expect(result.summary).toMatchObject({ cashUsd: 100, runwayDays: null, runwayReason: "costs_incomplete" });
		expect(result.summary.costCoverageGaps).toContain("AI");
		expect(mocks.info.mock.calls.at(-1)?.[0].planes).toContainEqual(
			expect.objectContaining({ plane: "cost:ai", reasonCode: "burn_unmeasured", hasBurn: false, hasBalance: false }),
		);
	});

	it("cashUsd is the sum of the three wallet plane ids and null when one is unreadable", async () => {
		const wallet = (plane: string, balance: number | null): MoneyPlaneRow => ({
			plane,
			label: plane,
			kind: "wallet",
			balance,
			currency: balance === null ? null : "USDC",
			burnPerDay: null,
			runwayDays: null,
			grade: balance === null ? "UNKNOWN" : "INFO",
			observedAt: takenAt,
			sourceObservedAt: balance === null ? null : takenAt,
			freshness: balance === null ? "unknown" : "current",
			...(balance === null ? { reasonCode: "unreadable" as const } : {}),
		});
		mocks.snapshot.mockResolvedValue({
			...report,
			rows: [wallet("base:dao-treasury", 1.5), wallet("base:operator-wallet", 2), wallet("base:steward-wallet", 7.07)],
		});
		expect((await getMoneyPlaneSnapshot()).summary.cashUsd).toBeCloseTo(10.57, 9);
		mocks.snapshot.mockResolvedValue({
			...report,
			rows: [wallet("base:dao-treasury", 1.5), wallet("base:operator-wallet", null), wallet("base:steward-wallet", 7.07)],
		});
		expect((await getMoneyPlaneSnapshot()).summary.cashUsd).toBeNull();
	});

	it("bounds the FX read within the remaining page budget so a hanging rate service never hangs the report", async () => {
		const controller = new AbortController();
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		mocks.snapshot.mockResolvedValue({
			...report,
			rows: [
				{
					plane: "vendor:eur",
					label: "EUR credit",
					kind: "prepaid",
					balance: 10,
					currency: "EUR",
					burnPerDay: 1,
					runwayDays: 10,
					grade: "YELLOW",
					observedAt: takenAt,
				},
			],
		});
		// Behaves like the real fetchEcbRate over a fetch that only ends when its signal aborts.
		mocks.fx.mockImplementation(
			(_fetch: unknown, _pair: string, signal?: AbortSignal) =>
				new Promise((resolve) => signal?.addEventListener("abort", () => resolve(null))),
		);
		const pending = getMoneyPlaneSnapshot();
		let settled = false;
		pending.then(() => {
			settled = true;
		});
		await vi.waitFor(() => expect(mocks.fx).toHaveBeenCalled());
		expect(settled).toBe(false);
		const budget = timeoutSpy.mock.calls[0]?.[0] as number;
		expect(budget).toBeGreaterThanOrEqual(1_000);
		expect(budget).toBeLessThanOrEqual(8_000);
		controller.abort();
		const result = await pending;
		expect(mocks.fx.mock.calls[0]?.[2]).toBe(controller.signal);
		expect(result.rows[0]?.usd).toBeUndefined();
		expect(result.summary.unconverted).toEqual(["EUR credit"]);
		timeoutSpy.mockRestore();
	});

	it("projects rows to USD, fetching the ECB rate only when a non-dollar row exists, and summarizes once", async () => {
		mocks.snapshot.mockResolvedValue({
			...report,
			rows: [
				{
					plane: "base:dao-treasury",
					label: "DAO treasury",
					kind: "wallet",
					balance: 74.52,
					currency: "USDC",
					burnPerDay: null,
					runwayDays: null,
					grade: "INFO",
					observedAt: takenAt,
					sourceObservedAt: takenAt,
					freshness: "current",
				},
				{
					plane: "vendor:eur",
					label: "EUR credit",
					kind: "prepaid",
					balance: 10,
					currency: "EUR",
					burnPerDay: 1,
					runwayDays: 10,
					grade: "YELLOW",
					observedAt: takenAt,
					sourceObservedAt: takenAt,
					freshness: "current",
				},
			],
		});
		mocks.treasury.mockReturnValue(address);
		mocks.fx.mockResolvedValue({ pair: "EURUSD", value: 1.1188, source: "ECB", date: "2026-10-26" });
		const result = await getMoneyPlaneSnapshot();
		expect(mocks.fx).toHaveBeenCalledTimes(1);
		expect(mocks.fx.mock.calls[0]?.[1]).toBe("EURUSD");
		expect(result.rows[1]?.usd).toEqual({
			amount: 11.188,
			rate: { pair: "EURUSD", value: 1.1188, source: "ECB", date: "2026-10-26" },
		});
		expect(result.summary).toMatchObject({
			treasuryUsd: 74.52,
			cashUsd: 74.52,
			burnPerDay: 1.1188,
			nextDeadline: { days: 10, label: "EUR credit" },
			ratesUsed: [{ pair: "EURUSD" }],
		});
		// No declared gap: Runway is cash ÷ the measured burn.
		expect(result.summary.runwayDays).toBeCloseTo(74.52 / 1.1188, 6);
		expect(result.summary.runwayReason).toBeNull();
	});
});

describe("the Financials page and its package binding", () => {
	beforeEach(admit);

	it("renders only the package report; no funding panel, no node-local table", async () => {
		const html = renderToStaticMarkup(await FinancialsPage());
		expect(html).toContain(">Financials</h1>");
		expect(html).not.toContain("Provider funding");
		expect(html).not.toContain("OpenRouter Funding");
		expect(mocks.snapshot).toHaveBeenCalledTimes(1);
	});

	it("binds this node's kit: groups, rails, Top up link and the inline fund-steward control", () => {
		render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
		expect(screen.getByRole("heading", { level: 1, name: "Financials" })).toBeTruthy();
		expect(document.querySelector("[data-finance-stat='Cash']")?.textContent).toBe("$92.36");
		expect(document.querySelector("[data-finance-stat='Cash received']")?.textContent).toBe("$0.00/day");
		expect(document.querySelector("[data-finance-stat='Burn']")?.textContent).toBe("$0.42/day");
		expect(document.querySelector("[data-finance-stat='Runway']")?.textContent).toBe("219d");
		// The cards are plain totals: label + value, no tooltip, no line, payer or gap named.
		const cards = document.querySelector("[data-finance-summary]");
		expect(cards?.querySelectorAll("button")).toHaveLength(0);
		expect(cards?.textContent).not.toMatch(/Hosting|Operator|Not measured|30d|subtotal/);
		const hostingRow = screen.getByRole("table").querySelector<HTMLElement>("tr[data-finance-row='cost:hosting']");
		expect(hostingRow?.textContent).toContain("Hosting");
		expect(hostingRow?.textContent).toContain("$0.00/day");
		expect(hostingRow?.textContent).toContain("Paid by Operator · Free tier");
		const table = screen.getByRole("table");
		expect(Array.from(table.querySelectorAll("tr[data-finance-group]")).map((tr) => tr.getAttribute("data-finance-group"))).toEqual([
			"Income",
			"Costs",
			"Reserves",
		]);
		const operator = table.querySelector<HTMLElement>("tr[data-finance-row='base:operator-wallet']");
		expect(operator && within(operator).getByRole("button", { name: "Fund steward" })).toBeTruthy();
		expect(table.querySelector("tr[data-finance-row='openrouter:account']")).toBeNull();
		const ai = table.querySelector<HTMLElement>("tr[data-finance-row='cost:ai']");
		expect(ai && within(ai).queryByText("this node's AI use · 7d · paid by Operator")).toBeNull();
		expect(ai?.querySelector("[data-finance-notes]")?.textContent).toBe("Paid by Operator · 7d");
		expect(table.querySelector("tr[data-finance-row='base:operator-wallet'] [data-finance-notes]")?.textContent).toBe("USDC on Base");
		expect(ai && within(ai).queryByRole("link")).toBeNull();
	});

	it("fundSteward POSTs the amount-only withdrawal and surfaces the server's text on failure", async () => {
		const ok = vi.fn(async () => ({ ok: true, json: async () => ({ txHash: transactionHash, receiptStatus: "success" }) }));
		await expect(fundSteward(2.5, ok as unknown as typeof fetch)).resolves.toEqual({ txHash: transactionHash, receiptStatus: "success" });
		expect(ok).toHaveBeenCalledWith(
			STEWARD_WITHDRAWAL_PATH,
			expect.objectContaining({ method: "POST", body: JSON.stringify({ amountUsd: 2.5 }) }),
		);
		expect((ok.mock.calls[0] as unknown[])[1]).toMatchObject({ signal: expect.any(AbortSignal) });
		const bad = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ detail: "amount too large" }) }));
		await expect(fundSteward(999, bad as unknown as typeof fetch)).rejects.toThrow(StewardWithdrawalRejected);
		const bareRefusal = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({}) }));
		await expect(fundSteward(1, bareRefusal as unknown as typeof fetch)).rejects.toThrow("HTTP 403");
		await expect(fundSteward(1, bareRefusal as unknown as typeof fetch)).rejects.toThrow(StewardWithdrawalRejected);
		const lost = vi.fn(async () => ({
			ok: true,
			status: 200,
			json: async () => {
				throw new Error("lost");
			},
		}));
		await expect(fundSteward(1, lost as unknown as typeof fetch)).rejects.not.toBeInstanceOf(
			StewardWithdrawalRejected,
		);
		// A 5xx may arrive after the transfer was broadcast: unknown outcome, never a refusal.
		const serverError = vi.fn(async () => ({
			ok: false,
			status: 500,
			json: async () => ({ error: "Internal server error" }),
		}));
		await expect(fundSteward(1, serverError as unknown as typeof fetch)).rejects.not.toBeInstanceOf(
			StewardWithdrawalRejected,
		);
		await expect(fundSteward(1, serverError as unknown as typeof fetch)).rejects.toThrow("HTTP 500");
		// 422 is produced by the route's single catch, which may fire after the broadcast: unknown, never a refusal.
		const unprocessable = vi.fn(async () => ({
			ok: false,
			status: 422,
			json: async () => ({ error: "Steward withdrawal rejected", detail: "receipt wait timed out" }),
		}));
		await expect(fundSteward(1, unprocessable as unknown as typeof fetch)).rejects.not.toBeInstanceOf(
			StewardWithdrawalRejected,
		);
		await expect(fundSteward(1, unprocessable as unknown as typeof fetch)).rejects.toThrow("receipt wait timed out");
		const unconfigured = vi.fn(async () => ({
			ok: false,
			status: 503,
			json: async () => ({ error: "Steward wallet not configured", code: "STEWARD_UNCONFIGURED" }),
		}));
		await expect(fundSteward(1, unconfigured as unknown as typeof fetch)).rejects.toThrow(StewardWithdrawalRejected);
	});

	it("a 422 refusal after a recorded broadcast locks the control (no second POST) and shows the detail", async () => {
		let posts = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				posts += 1; // the server broadcast before failing its receipt wait
				return {
					ok: false,
					status: 422,
					json: async () => ({ error: "Steward withdrawal rejected", detail: "receipt wait timed out" }),
				};
			}),
		);
		render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
		const operator = screen.getByRole("table").querySelector<HTMLElement>("tr[data-finance-row='base:operator-wallet']");
		if (!operator) throw new Error("missing operator row");
		const button = () => within(operator).getByRole("button", { name: "Fund steward" });
		await userEvent.click(button());
		const alert = await within(operator).findByRole("alert");
		expect(alert.textContent).toContain("Result unknown");
		expect(alert.textContent).toContain("receipt wait timed out");
		expect((button() as HTMLButtonElement).disabled).toBe(true);
		await userEvent.click(button());
		expect(posts).toBe(1);
		vi.unstubAllGlobals();
	});

	it("shares an unknown outcome and explorer link across desktop and mobile", async () => {
		const post = vi.fn(async () => { throw new Error("lost response"); });
		vi.stubGlobal("fetch", post);
		render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
		const buttons = screen.getAllByRole("button", { name: "Fund steward" });
		await userEvent.click(buttons[0]!);
		for (const button of buttons) {
			expect((button as HTMLButtonElement).disabled).toBe(true);
			await userEvent.click(button);
		}
		expect(post).toHaveBeenCalledTimes(1);
		const mobile = screen.getByRole("region", { name: "Financials list" });
		expect(within(mobile).getByRole("link", { name: "on BaseScan" }).getAttribute("href")).toBe(liveShapedPreview.stewardWalletUrl);
		await userEvent.click(within(mobile).getByRole("button", { name: "I checked" }));
		for (const button of buttons) expect((button as HTMLButtonElement).disabled).toBe(false);
		vi.unstubAllGlobals();
	});

	it.each([{}, { txHash: null, receiptStatus: "success" }, { txHash: "0xabc", receiptStatus: "success" }])("treats malformed success as unknown: %j", async (body) => {
		const post = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }));
		await expect(fundSteward(1, post as unknown as typeof fetch)).rejects.toThrow();
	});

	it("a broadcast without a receipt renders the tx link in a Confirming state", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: true,
				status: 200,
				json: async () => ({ txHash: transactionHash, receiptStatus: "pending" }),
			})),
		);
		render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
		const operator = screen.getByRole("table").querySelector<HTMLElement>("tr[data-finance-row='base:operator-wallet']");
		if (!operator) throw new Error("missing operator row");
		await userEvent.click(within(operator).getByRole("button", { name: "Fund steward" }));
		expect((await within(operator).findByRole("link", { name: /Sent 0xaaaa…7890/ })).getAttribute("href")).toBe(
			`https://basescan.org/tx/${transactionHash}`,
		);
		expect(within(operator).getByText("Confirming…")).toBeTruthy();
		const sendButtons = screen.getAllByRole("button", { name: "Fund steward" });
		expect(sendButtons).toHaveLength(2);
		for (const send of sendButtons) {
			expect((send as HTMLButtonElement).disabled).toBe(true);
			await userEvent.click(send);
		}
		expect(fetch).toHaveBeenCalledTimes(1);
		vi.unstubAllGlobals();
	});

	it("keeps line deadlines in the table, never on the Runway card", () => {
		const graded: MoneyPlaneRow = {
			plane: "vendor:demo",
			label: "Demo credit",
			kind: "prepaid",
			balance: 3,
			currency: "USD",
			burnPerDay: 1,
			runwayDays: 3,
			grade: "RED",
			observedAt: takenAt,
			sourceObservedAt: takenAt,
			freshness: "current",
			usd: { amount: 3 },
		};
		const rows = [...liveShapedPreview.rows, graded];
		const report = {
			...liveShapedPreview,
			rows,
			summary: summarize({ rows }, { treasuryPlane: "base:dao-treasury", windowDays: 30, gaps: [{ id: "saas", label: "SaaS", workItem: "task.1" }] }),
		} as NodeFinanceSnapshot;
		render(createElement(FinanceReportClient, { report }));
		const cards = document.querySelector("[data-finance-summary]");
		expect(cards?.textContent).not.toMatch(/Demo credit|SaaS|deadline/i);
		expect(document.querySelector("[data-finance-stat='Runway']")?.textContent).toBe("—");
		const demo = screen.getByRole("table").querySelector<HTMLElement>("tr[data-finance-row='vendor:demo']");
		expect(demo?.textContent).toContain("3d");
	});

	it("spins the kit Refresh icon for the whole re-read, then stops", async () => {
		render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
		const button = screen.getByRole("button", { name: "Refresh" });
		expect(button.querySelector("svg")?.getAttribute("class")).not.toContain("animate-spin");
		await userEvent.click(button);
		expect(mocks.refresh).toHaveBeenCalledTimes(1);
		expect(button.querySelector("svg")?.getAttribute("class")).toContain("animate-spin");
		expect((button as HTMLButtonElement).disabled).toBe(true);
		await waitFor(() => expect(button.querySelector("svg")?.getAttribute("class")).not.toContain("animate-spin"), { timeout: 2000 });
	});

	it("a 500 with an error body locks the control like a lost response", async () => {
		let posts = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				posts += 1;
				return { ok: false, status: 500, json: async () => ({ error: "Internal server error" }) };
			}),
		);
		render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
		const operator = screen.getByRole("table").querySelector<HTMLElement>("tr[data-finance-row='base:operator-wallet']");
		if (!operator) throw new Error("missing operator row");
		const button = () => within(operator).getByRole("button", { name: "Fund steward" });
		await userEvent.click(button());
		const alert = await within(operator).findByRole("alert");
		expect(alert.textContent).toContain("Result unknown");
		expect((button() as HTMLButtonElement).disabled).toBe(true);
		expect(button().getAttribute("aria-describedby")).toBe(alert.id);
		await userEvent.click(button());
		expect(posts).toBe(1);
		vi.unstubAllGlobals();
	});

	it("an accepted transfer with a lost response locks the control: no second POST until the user confirms the check", async () => {
		let posts = 0;
		const fetchSpy = vi.fn(async () => {
			posts += 1;
			return {
				ok: true,
				status: 200,
				json: async () => {
					throw new Error("lost");
				},
			};
		});
		vi.stubGlobal("fetch", fetchSpy);
		render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
		const operator = screen.getByRole("table").querySelector<HTMLElement>("tr[data-finance-row='base:operator-wallet']");
		if (!operator) throw new Error("missing operator row");
		const button = () => within(operator).getByRole("button", { name: "Fund steward" });
		await userEvent.click(button());
		const alert = await within(operator).findByRole("alert");
		expect(alert.textContent).toMatch(/^Result unknown \(Response unreadable \(HTTP 200\)\) — check the steward wallet/);
		expect(within(operator).getByRole("link", { name: /on BaseScan/ }).getAttribute("href")).toBe(
			liveShapedPreview.stewardWalletUrl,
		);
		expect((button() as HTMLButtonElement).disabled).toBe(true);
		await userEvent.click(button());
		expect(posts).toBe(1);
		await userEvent.click(within(operator).getByRole("button", { name: "I checked" }));
		expect((button() as HTMLButtonElement).disabled).toBe(false);
		vi.unstubAllGlobals();
	});

	it("the inline control posts the typed amount and links the broadcast tx", async () => {
		const fetchSpy = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ txHash: transactionHash, receiptStatus: "success" }) }));
		vi.stubGlobal("fetch", fetchSpy);
		render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
		const operator = screen.getByRole("table").querySelector<HTMLElement>("tr[data-finance-row='base:operator-wallet']");
		if (!operator) throw new Error("missing operator row");
		const amount = within(operator).getByRole("spinbutton", { name: "Fund steward (USD)" });
		await userEvent.clear(amount);
		await userEvent.type(amount, "2.5");
		await userEvent.click(within(operator).getByRole("button", { name: "Fund steward" }));
		expect(fetchSpy).toHaveBeenCalledWith(
			STEWARD_WITHDRAWAL_PATH,
			expect.objectContaining({ method: "POST", body: JSON.stringify({ amountUsd: 2.5 }) }),
		);
		expect((await within(operator).findByRole("link", { name: /Sent 0xaaaa…7890/ })).getAttribute("href")).toBe(
			`https://basescan.org/tx/${transactionHash}`,
		);
		vi.unstubAllGlobals();
	});
});


describe("demo payment isolation", () => {
  it("clicks the real funding UI without any POST, refresh request or vendor checkout", async () => {
    const fetchSpy = vi.fn(async () => { throw new Error("LIVE_FINANCIAL_IO"); });
    vi.stubGlobal("fetch", fetchSpy);
    try {
      render(createElement(FinancePreviewClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
      await userEvent.click(screen.getAllByRole("button", { name: "Fund steward" })[0]!);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(screen.getAllByRole("alert").some((alert) => alert.textContent?.includes("Demo only · no payments"))).toBe(true);
      await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mocks.refresh).not.toHaveBeenCalled();
      expect(screen.queryAllByRole("link", { name: /Top up/ })).toHaveLength(0);
      expect(screen.queryAllByText(/^Sent /)).toHaveLength(0);
    } finally { vi.unstubAllGlobals(); }
  });
});


it("uses the same nonzero tiny-rate label in summary cards and rows", () => {
  const rows: MoneyPlaneRow[] = [{ plane: "tiny", label: "Tiny cost", kind: "usage", balance: null, currency: "USD", burnPerDay: 0.001, runwayDays: null, grade: "INFO", observedAt: takenAt, sourceObservedAt: takenAt, freshness: "current" }, { plane: "tiny-income", label: "Tiny inflow", kind: "income", balance: null, currency: "USD", burnPerDay: 0.001, runwayDays: null, grade: "INFO", observedAt: takenAt, sourceObservedAt: takenAt, freshness: "current" }];
  const demo = { ...liveShapedPreview, rows, summary: summarize({ rows }) } as NodeFinanceSnapshot;
  render(createElement(FinanceReportClient, { report: demo }));
  expect(document.querySelector("[data-finance-stat='Burn']")?.textContent).toBe("<$0.01/day");
  expect(document.querySelector("[data-finance-stat='Cash received']")?.textContent).toBe("<$0.01/day");
});

it("retains a reverted transaction hash without claiming successful funding", async () => {
  const post = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ txHash: transactionHash, receiptStatus: "reverted" }) }));
  vi.stubGlobal("fetch", post);
  try {
    render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
    await userEvent.click(screen.getAllByRole("button", { name: "Fund steward" })[0]!);
    expect(screen.getAllByText(/Transfer reverted/)).toHaveLength(2);
    expect(screen.getAllByRole("link", { name: /Transaction 0xaaaa/ })).toHaveLength(2);
    for (const button of screen.getAllByRole("button", { name: "Fund steward" })) expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryAllByText(/^Sent /)).toHaveLength(0);
  } finally { vi.unstubAllGlobals(); }
});


it("does not display unknown-denomination burn as dollars", () => {
  const rows: MoneyPlaneRow[] = [{ plane: "unknown-currency", label: "Unconverted cost", kind: "usage", balance: null, currency: null, burnPerDay: 1, runwayDays: null, grade: "INFO", observedAt: takenAt, sourceObservedAt: takenAt, freshness: "current" }];
  const summary = summarize({ rows });
  render(createElement(FinanceReportClient, { report: { ...liveShapedPreview, rows, summary } as NodeFinanceSnapshot }));
  expect(screen.queryAllByText("$1.00/day")).toHaveLength(0);
  expect(document.querySelector("[data-finance-stat='Burn']")?.textContent).toBe("—");
  expect(summary.costCoverageGaps).toEqual(["Unconverted cost"]);
});


it.each([200, 400, 403, 422, 503, 502])("preserves known broadcast evidence and locks despite HTTP %s", async (status) => {
  const post = vi.fn(async () => ({ ok: status === 200, status, json: async () => ({ txHash: transactionHash, code: "OPERATOR_WALLET_UNCONFIGURED" }) }));
  vi.stubGlobal("fetch", post);
  try {
    render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
    await userEvent.click(screen.getAllByRole("button", { name: "Fund steward" })[0]!);
    expect(screen.getAllByRole("link", { name: /Sent 0xaaaa/ })).toHaveLength(2);
    for (const button of screen.getAllByRole("button", { name: "Fund steward" })) expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllGlobals(); }
});
it.each(["returned", "thrown", "rejected"])("shared report retains a valid hash from a %s incomplete action outcome", async (mode) => {
  const action = vi.fn(async () => {
    const evidence = { txHash: transactionHash, receiptStatus: "unrecognized" };
    if (mode === "rejected") throw Object.assign(new StewardWithdrawalRejected("refused"), evidence);
    if (mode === "thrown") throw Object.assign(new Error("response incomplete"), evidence);
    return evidence as unknown as Awaited<ReturnType<typeof fundSteward>>;
  });
  render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot, actions: { fundSteward: action } }));
  await userEvent.click(screen.getAllByRole("button", { name: "Fund steward" })[0]!);
  expect(screen.getAllByRole("link", { name: /Sent 0xaaaa/ })).toHaveLength(2);
  for (const button of screen.getAllByRole("button", { name: "Fund steward" })) expect((button as HTMLButtonElement).disabled).toBe(true);
});
it("preserves exact long and fractional uact source strings", async () => {
  const exact = "9007199254740993.123456789";
  const rows: MoneyPlaneRow[] = [{ plane: "native", label: "Exact source", kind: "wallet", currency: "USD", balance: 1, burnPerDay: null, runwayDays: null, grade: "INFO", observedAt: takenAt, parts: [{ label: "Escrow", amount: exact, currency: "uact" }], cumulativeVendorTransfer: { amount: "0.000000001", currency: "uact" } }];
  render(createElement(FinanceReportClient, { report: { ...liveShapedPreview, rows, summary: summarize({ rows }) } as NodeFinanceSnapshot }));
  await userEvent.click(screen.getAllByRole("button", { name: "Exact source" })[0]!);
  expect(screen.getByRole("dialog").textContent).toContain(`${exact} uact`);
  expect(screen.getByRole("dialog").textContent).toContain("0.000000001 uact");
});

it("does not accept success claimed by an error HTTP response with a known hash", async () => {
  const post = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({ txHash: transactionHash, receiptStatus: "success", code: "OPERATOR_WALLET_UNCONFIGURED" }) }));
  await expect(fundSteward(1, post as unknown as typeof fetch)).resolves.toEqual({ txHash: transactionHash, receiptStatus: "pending" });
});


it("offers mobile sorting through the same state as the desktop table", async () => {
  const rows: MoneyPlaneRow[] = [
    { plane: "low", label: "Low balance", kind: "prepaid", currency: "USD", balance: 1, usd: { amount: 1 }, burnPerDay: 4, runwayDays: 9, grade: "GREEN", freshness: "current", sourceObservedAt: takenAt, observedAt: takenAt },
    { plane: "high", label: "High balance", kind: "prepaid", currency: "USD", balance: 10, usd: { amount: 10 }, burnPerDay: 2, runwayDays: 3, grade: "GREEN", freshness: "current", sourceObservedAt: takenAt, observedAt: takenAt },
  ];
  render(createElement(FinanceReportClient, { report: { ...liveShapedPreview, rows, summary: summarize({ rows }) } as NodeFinanceSnapshot }));
  const mobile = screen.getByRole("region", { name: "Financials list" });
  const mobileOrder = () => within(mobile).getAllByRole("listitem").map((item) => item.textContent?.startsWith("Low") ? "low" : "high");
  const desktopOrder = () => Array.from(screen.getByRole("table").querySelectorAll("tr[data-finance-row]")).map((row) => row.getAttribute("data-finance-row"));
  const balance = within(mobile).getByRole("button", { name: "Sort by Balance" });
  await userEvent.click(balance);
  expect(mobileOrder()).toEqual(["low", "high"]);
  expect(desktopOrder()).toEqual(["low", "high"]);
  expect(balance.getAttribute("aria-pressed")).toBe("true");
  await userEvent.click(balance);
  expect(mobileOrder()).toEqual(["high", "low"]);
  for (const label of ["Burn/day", "Runway"]) {
    await userEvent.click(within(mobile).getByRole("button", { name: `Sort by ${label}` }));
    expect(mobileOrder()).toEqual(["high", "low"]);
    expect(desktopOrder()).toEqual(["high", "low"]);
  }
});
it("labels partial Cash received coverage without counting stale income", () => {
  const rows: MoneyPlaneRow[] = [{ plane: "known", label: "Known receipts", kind: "income", currency: "USD", balance: null, burnPerDay: 1, runwayDays: null, grade: "INFO", freshness: "current", sourceObservedAt: takenAt, observedAt: takenAt }, { plane: "stale", label: "Stale receipts", kind: "income", currency: "USD", balance: null, burnPerDay: 2, runwayDays: null, grade: "UNKNOWN", freshness: "stale", sourceObservedAt: takenAt, observedAt: takenAt }];
  render(createElement(FinanceReportClient, { report: { ...liveShapedPreview, rows, summary: summarize({ rows }) } as NodeFinanceSnapshot }));
  const value = document.querySelector("[data-finance-stat='Cash received']");
  expect(value?.textContent).toBe("$1.00/day");
  expect(value?.parentElement?.textContent).toBe("Cash received$1.00/day");
});


describe("wallet source identity", () => {
  const wallet = { address, network: "Base", explorerUrl: `https://basescan.org/address/${address}` };
  async function openWallet(explorerUrl = wallet.explorerUrl) {
    const row: MoneyPlaneRow = { plane: "base:test", label: "Test wallet", kind: "wallet", balance: 7, currency: "USDC", burnPerDay: null, runwayDays: null, grade: "INFO", observedAt: takenAt, wallet: { ...wallet, explorerUrl } };
    render(createElement(FinanceReportClient, { report: { ...liveShapedPreview, rows: [row], summary: summarize({ rows: [row] }) } as NodeFinanceSnapshot }));
    await userEvent.click(within(screen.getByRole("table")).getByRole("button", { name: "Test wallet" }));
    return within(screen.getByRole("dialog"));
  }
  it("shows full public identity and copies exactly that address", async () => {
    const user = userEvent.setup();
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    try {
      const dialog = await openWallet();
      expect(dialog.getByText("Wallet · Base")).toBeTruthy();
      expect(dialog.getByText(address)).toBeTruthy();
      expect(dialog.getByRole("link", { name: /Explorer/ }).getAttribute("href")).toBe(wallet.explorerUrl);
      expect(dialog.getByRole("link", { name: /Explorer/ }).getAttribute("rel")).toBe("noopener noreferrer");
      await user.click(dialog.getByRole("button", { name: "Copy address" }));
      expect(copy).toHaveBeenCalledWith(address);
      expect(dialog.getByRole("status").textContent).toBe("Copied");
    } finally { copy.mockRestore(); }
  });
  it("does not claim copied when clipboard rejects", async () => {
    const user = userEvent.setup();
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    try {
      const dialog = await openWallet();
      await user.click(dialog.getByRole("button", { name: "Copy address" }));
      expect(dialog.getByRole("status").textContent).toBe("Copy failed");
      expect(dialog.getByText(address)).toBeTruthy();
    } finally { copy.mockRestore(); }
  });
  it.each(["javascript:alert(1)", "https://user:secret@explorer.example/address/test", "http://explorer.example/address/test"])("hides unsafe explorer URL %s", async (url) => {
    const dialog = await openWallet(url);
    expect(dialog.getByText(address)).toBeTruthy();
    expect(dialog.queryByRole("link", { name: /Explorer/ })).toBeNull();
  });
  it("adds no wallet controls to a row with no wallet identity", async () => {
    render(createElement(FinanceReportClient, { report: liveShapedPreview as NodeFinanceSnapshot }));
    await userEvent.click(within(screen.getByRole("table")).getByRole("button", { name: "Credit purchases" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.queryByRole("button", { name: "Copy address" })).toBeNull();
    expect(dialog.queryByRole("link", { name: /Explorer/ })).toBeNull();
  });
});
