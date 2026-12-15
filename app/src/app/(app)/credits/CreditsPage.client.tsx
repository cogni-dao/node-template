// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/credits/CreditsPage.client`
 * Purpose: Client-side credits page UI handling balance display and USDC payment flow.
 * Scope: Fetches credits data via React Query, renders native USDC payment flow, and refreshes balance on success. Does not handle backend payment verification or wallet connection.
 * Invariants: Payment amounts stored as integer cents (no float math).
 * Side-effects: IO (fetch API via React Query).
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/payments-design.md
 * @public
 */

"use client";

import { isValidAmountInput, parseDollarsToCents } from "@cogni/node-shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Info } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import {
	Button,
	Card,
	HintText,
	PageContainer,
	SectionCard,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	SplitInput,
	UsdcPaymentFlow,
} from "@/components";
import {
	creditsToUsd,
	useCreditsSummary,
	usePaymentFlow,
} from "@/features/payments/public";

const PERSONAL_OPTION = "personal";
const MAX_ORG_PAGES = 5;

function formatDollars(credits: number): string {
	const dollars = creditsToUsd(credits);
	return dollars.toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	});
}

function formatActivityTime(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return date.toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
}

function formatReasonLabel(reason: string): string {
	return reason
		.split(/[._-]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

interface AdminOrgOption {
	readonly orgUserId: string;
	readonly billingAccountId: string;
	readonly name: string;
	readonly role: string;
	readonly status: string;
}

/** Administered active orgs for the "Pay for" selector, paging GET /api/v1/orgs via cursor `next`. */
function useAdminOrgs(): readonly AdminOrgOption[] {
	const query = useQuery({
		queryKey: ["credits-admin-orgs"],
		staleTime: 60_000,
		queryFn: async (): Promise<AdminOrgOption[]> => {
			const seen = new Map<string, AdminOrgOption>();
			let cursor: string | null = null;
			for (let page = 0; page < MAX_ORG_PAGES; page += 1) {
				const url = cursor
					? `/api/v1/orgs?after=${encodeURIComponent(cursor)}`
					: "/api/v1/orgs";
				const res = await fetch(url, { credentials: "same-origin" });
				if (!res.ok) break;
				const body = (await res.json()) as {
					orgs?: AdminOrgOption[];
					next?: string | null;
				};
				for (const org of body.orgs ?? []) {
					if (org.role === "admin" && org.status !== "suspended") {
						seen.set(org.orgUserId, org);
					}
				}
				if (!body.next || body.next === cursor) break;
				cursor = body.next;
			}
			return Array.from(seen.values());
		},
	});
	return query.data ?? [];
}

/** Grounded `user_bindings` wallets from GET /api/v1/agent/me; null until loaded. */
function useBoundWallets(): readonly string[] | null {
	const query = useQuery({
		queryKey: ["credits-bound-wallets"],
		staleTime: 30_000,
		queryFn: async (): Promise<string[] | null> => {
			const res = await fetch("/api/v1/agent/me", {
				credentials: "same-origin",
			});
			if (!res.ok) return null;
			const body = (await res.json()) as { wallets?: string[] };
			return Array.isArray(body.wallets) ? body.wallets : null;
		},
	});
	return query.data ?? null;
}

export function CreditsPageClient(): ReactElement {
	const [amountInput, setAmountInput] = useState<string>("");
	const queryClient = useQueryClient();
	// Fund an org account (story.0080): from URL billingAccountId or the "Pay for" selector; the server decides (org:admin only).
	const router = useRouter();
	const pathname = usePathname();
	const params = useSearchParams();
	const urlBillingAccountId = params.get("billingAccountId") || undefined;
	const [billingAccountId, setBillingAccountId] = useState<string | undefined>(
		urlBillingAccountId,
	);
	const prevUrlBillingAccountIdRef = useRef(urlBillingAccountId);

	const { data: session } = useSession();
	const adminOrgs = useAdminOrgs();
	const boundWallets = useBoundWallets();
	const { address: connectedAddress, isConnected } = useAccount();

	const sessionWallet = session?.user?.walletAddress ?? null;
	const expectedWallet = (() => {
		if (Array.isArray(boundWallets) && boundWallets.length > 0) {
			const normalizedSession = sessionWallet?.toLowerCase();
			if (
				normalizedSession &&
				boundWallets.some((w) => w.toLowerCase() === normalizedSession)
			) {
				return normalizedSession;
			}
			return boundWallets[0]?.toLowerCase() ?? null;
		}
		return sessionWallet?.toLowerCase() ?? null;
	})();
	const needsBoundWallet =
		Array.isArray(boundWallets) && boundWallets.length === 0 && !sessionWallet;
	const normalizedConnected = connectedAddress?.toLowerCase();
	const isWrongWallet =
		isConnected &&
		Boolean(expectedWallet) &&
		Boolean(normalizedConnected) &&
		normalizedConnected !== expectedWallet;

	const matchedOrg = billingAccountId
		? adminOrgs.find((org) => org.billingAccountId === billingAccountId)
		: undefined;
	const activeOrgName = billingAccountId ? (matchedOrg?.name ?? "Org") : null;
	const showPayForSelector = adminOrgs.length > 0 || Boolean(billingAccountId);

	const summaryQuery = useCreditsSummary({ limit: 10, billingAccountId });

	// Parse amount using string-to-cents utility (no float math)
	const amountCents = parseDollarsToCents(amountInput);
	const isValidAmount = amountCents !== null;

	const paymentFlow = usePaymentFlow({
		amountUsdCents: amountCents ?? 200, // Default to $2.00 if invalid
		billingAccountId,
		onSuccess: () => {
			// Refetch balance and ledger but DON'T clear amount (would unmount dialog)
			void queryClient.invalidateQueries({
				queryKey: ["payments-summary"],
			});
			void queryClient.invalidateQueries({
				queryKey: ["credits-admin-orgs"],
			});
		},
	});

	const { reset: resetPaymentFlow } = paymentFlow;
	useEffect(() => {
		if (prevUrlBillingAccountIdRef.current !== urlBillingAccountId) {
			prevUrlBillingAccountIdRef.current = urlBillingAccountId;
			resetPaymentFlow();
			setBillingAccountId(urlBillingAccountId);
		}
	}, [urlBillingAccountId, resetPaymentFlow]);

	const flowLocked =
		paymentFlow.state.txHash !== null || paymentFlow.state.result !== null;

	const handlePayForChange = (value: string) => {
		resetPaymentFlow();
		const nextAccountId = value === PERSONAL_OPTION ? undefined : value;
		prevUrlBillingAccountIdRef.current = nextAccountId;
		setBillingAccountId(nextAccountId);
		const nextParams = new URLSearchParams(params.toString());
		if (nextAccountId) {
			nextParams.set("billingAccountId", nextAccountId);
		} else {
			nextParams.delete("billingAccountId");
		}
		nextParams.delete("orgId");
		const qs = nextParams.toString();
		router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
	};

	// Wrap reset to also clear amount (called from "Done" button)
	const handleResetAndClear = () => {
		paymentFlow.reset();
		setAmountInput(""); // Clear after user acknowledges success
	};

	const balance = summaryQuery.data?.balanceCredits ?? 0;
	const balanceUnavailable = summaryQuery.isLoading || summaryQuery.isError;
	const balanceDisplay = balanceUnavailable ? "—" : formatDollars(balance);
	const isNegative = !balanceUnavailable && balance < 0;
	const ledger = summaryQuery.data?.ledger ?? [];

	return (
		<PageContainer maxWidth="2xl">
			{/* Balance Card */}
			<Card className="flex flex-wrap items-center justify-between gap-2 p-6">
				{activeOrgName ? (
					<span className="font-semibold text-lg">{activeOrgName}</span>
				) : null}
				<span
					className={`font-bold text-4xl tabular-nums ${isNegative ? "text-destructive" : ""}`}
				>
					$ {balanceDisplay}
				</span>
			</Card>

			{/* Buy Credits Section */}
			<SectionCard title="Buy Credits">
				{showPayForSelector ? (
					<div className="mb-4">
						<label
							htmlFor="credits-pay-for"
							className="mb-1.5 block font-medium text-sm"
						>
							Pay for
						</label>
						<Select
							value={billingAccountId ?? PERSONAL_OPTION}
							disabled={flowLocked}
							onValueChange={handlePayForChange}
						>
							<SelectTrigger id="credits-pay-for" aria-label="Pay for">
								<SelectValue placeholder="Personal" />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={PERSONAL_OPTION}>Personal</SelectItem>
								{adminOrgs.map((org) => (
									<SelectItem
										key={org.billingAccountId}
										value={org.billingAccountId}
									>
										{org.name}
									</SelectItem>
								))}
								{billingAccountId && !matchedOrg ? (
									<SelectItem value={billingAccountId}>Org</SelectItem>
								) : null}
							</SelectContent>
						</Select>
					</div>
				) : null}

				{needsBoundWallet ? (
					<HintText icon={<Info size={16} />}>
						Bind a wallet on your{" "}
						<Link href="/profile" className="underline">
							profile
						</Link>{" "}
						before funding with USDC.
					</HintText>
				) : null}

				{isWrongWallet ? (
					<HintText icon={<Info size={16} />}>
						Connected wallet does not match your paying wallet ({expectedWallet}
						). Switch wallet or update bindings on your{" "}
						<Link href="/profile" className="underline">
							profile
						</Link>{" "}
						before funding with USDC.
					</HintText>
				) : null}

				{summaryQuery.isError ? (
					<HintText icon={<Info size={16} />}>
						Could not verify this billing account. Select another account or
						retry before funding.
					</HintText>
				) : null}

				<SplitInput
					label="Amount"
					value={amountInput}
					onChange={(val) => {
						// Allow typing: digits with optional decimal and up to 2 decimal places
						if (isValidAmountInput(val)) {
							setAmountInput(val);
						}
					}}
					placeholder="2.00 - 100000.00"
					disabled={
						// Lock input when: on-chain tx exists OR terminal state (requires explicit reset)
						flowLocked
					}
				/>

				{/* Payment Flow */}
				{isValidAmount ? (
					<UsdcPaymentFlow
						amountUsdCents={amountCents}
						state={paymentFlow.state}
						onStartPayment={paymentFlow.startPayment}
						onReset={handleResetAndClear}
						disabled={balanceUnavailable || needsBoundWallet || isWrongWallet}
					/>
				) : (
					<Button type="button" variant="secondary" disabled className="w-full">
						Invalid amount
					</Button>
				)}

				<HintText icon={<Info size={16} />}>
					Transactions may take many minutes to confirm
				</HintText>
			</SectionCard>

			{/* Recent Activity Section */}
			<SectionCard title="Recent Activity">
				{summaryQuery.isLoading ? (
					<p className="text-muted-foreground text-sm">Loading activity…</p>
				) : summaryQuery.isError ? (
					<p className="text-destructive text-sm">
						Could not load recent activity.
					</p>
				) : ledger.length === 0 ? (
					<p className="text-muted-foreground text-sm">
						No credit activity yet.
					</p>
				) : (
					<ul className="divide-y divide-border">
						{ledger.slice(0, 10).map((entry) => {
							const isCredit = entry.amount >= 0;
							return (
								<li
									key={entry.id}
									className="flex items-start justify-between gap-3 py-2.5 text-sm"
								>
									<div className="min-w-0">
										<p className="truncate font-medium">
											{formatReasonLabel(entry.reason)}
										</p>
										<p className="text-muted-foreground text-xs">
											{formatActivityTime(entry.createdAt)}
										</p>
									</div>
									<div className="shrink-0 text-right tabular-nums">
										<p
											className={`font-medium ${isCredit ? "text-foreground" : "text-muted-foreground"}`}
										>
											{isCredit ? "+" : "-"}$
											{formatDollars(Math.abs(entry.amount))}
										</p>
										<p className="text-muted-foreground text-xs">
											Bal ${formatDollars(entry.balanceAfter)}
										</p>
									</div>
								</li>
							);
						})}
					</ul>
				)}
			</SectionCard>
		</PageContainer>
	);
}
