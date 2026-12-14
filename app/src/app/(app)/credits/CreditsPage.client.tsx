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
import { useSearchParams } from "next/navigation";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";
import {
  Card,
  HintText,
  PageContainer,
  SectionCard,
  SplitInput,
  UsdcPaymentFlow,
} from "@/components";
import {
  creditsToUsd,
  useCreditsSummary,
  usePaymentFlow,
} from "@/features/payments/public";

function formatDollars(credits: number): string {
  const dollars = creditsToUsd(credits);
  return dollars.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** The org account's name for the funding header, from the single org view the Fund link names (`orgId`); null until known or when the view is not this account. */
function useOrgName(
  orgId: string | undefined,
  billingAccountId: string | undefined,
): string | null {
  const query = useQuery({
    queryKey: ["org-name", orgId],
    enabled: Boolean(orgId && billingAccountId),
    staleTime: 60_000,
    queryFn: async (): Promise<{ name: string; billingAccountId?: string }> => {
      const res = await fetch(`/api/v1/orgs/${encodeURIComponent(orgId ?? "")}`, {
        credentials: "same-origin",
      });
      if (!res.ok) throw new Error(`org view ${res.status}`);
      const body = (await res.json()) as {
        org: { name: string; billingAccountId?: string };
      };
      return body.org;
    },
  });
  return query.data && query.data.billingAccountId === billingAccountId
    ? query.data.name
    : null;
}

interface AdminOrgOption {
  readonly orgUserId: string;
  readonly billingAccountId: string;
  readonly name: string;
  readonly role: string;
  readonly status: string;
}

/** Administered active orgs for the "Pay for" selector, reusing GET /api/v1/orgs. */
function useAdminOrgs(): readonly AdminOrgOption[] {
  const query = useQuery({
    queryKey: ["credits-admin-orgs"],
    staleTime: 60_000,
    queryFn: async (): Promise<AdminOrgOption[]> => {
      const res = await fetch("/api/v1/orgs", { credentials: "same-origin" });
      if (!res.ok) return [];
      const body = (await res.json()) as { orgs?: AdminOrgOption[] };
      return (body.orgs ?? []).filter(
        (org) => org.role === "admin" && org.status !== "suspended",
      );
    },
  });
  return query.data ?? [];
}

/** Grounded check of `user_bindings` wallets from GET /api/v1/agent/me; false until proven empty. */
function useNeedsBoundWallet(): boolean {
  const query = useQuery({
    queryKey: ["credits-bound-wallets"],
    staleTime: 30_000,
    queryFn: async (): Promise<string[] | null> => {
      const res = await fetch("/api/v1/agent/me", { credentials: "same-origin" });
      if (!res.ok) return null;
      const body = (await res.json()) as { wallets?: string[] };
      return Array.isArray(body.wallets) ? body.wallets : null;
    },
  });
  return Array.isArray(query.data) && query.data.length === 0;
}

export function CreditsPageClient(): ReactElement {
  const [amountInput, setAmountInput] = useState<string>("");
  const queryClient = useQueryClient();
  // Fund an org account (story.0080): from /orgs/[orgId] Fund link or the "Pay for" selector; the server decides (org:admin only).
  const params = useSearchParams();
  const urlBillingAccountId = params.get("billingAccountId") ?? undefined;
  const [billingAccountId, setBillingAccountId] = useState<string | undefined>(
    urlBillingAccountId,
  );
  useEffect(() => {
    setBillingAccountId(urlBillingAccountId);
  }, [urlBillingAccountId]);

  const adminOrgs = useAdminOrgs();
  const orgName = useOrgName(params.get("orgId") ?? undefined, billingAccountId);
  const needsBoundWallet = useNeedsBoundWallet();
  const matchedOrg = billingAccountId
    ? adminOrgs.find((org) => org.billingAccountId === billingAccountId)
    : undefined;
  const activeOrgName = billingAccountId
    ? (matchedOrg?.name ?? orgName ?? "Org")
    : null;
  const showPayForSelector =
    adminOrgs.length > 0 || Boolean(billingAccountId);

  const summaryQuery = useCreditsSummary({ limit: 1, billingAccountId });

  // Parse amount using string-to-cents utility (no float math)
  const amountCents = parseDollarsToCents(amountInput);
  const isValidAmount = amountCents !== null;

  const paymentFlow = usePaymentFlow({
    amountUsdCents: amountCents ?? 200, // Default to $2.00 if invalid
    billingAccountId,
    onSuccess: () => {
      // Refetch balance but DON'T clear amount (would unmount dialog)
      void queryClient.invalidateQueries({
        queryKey: ["payments-summary", { limit: 1, billingAccountId }],
      });
      void queryClient.invalidateQueries({
        queryKey: ["credits-admin-orgs"],
      });
    },
  });

  const flowLocked =
    paymentFlow.state.txHash !== null || paymentFlow.state.result !== null;

  // Wrap reset to also clear amount (called from "Done" button)
  const handleResetAndClear = () => {
    paymentFlow.reset();
    setAmountInput(""); // Clear after user acknowledges success
  };

  const balance = summaryQuery.data?.balanceCredits ?? 0;
  const balanceDisplay = summaryQuery.isLoading ? "—" : formatDollars(balance);
  const isNegative = balance < 0;

  return (
    <PageContainer maxWidth="2xl">
      {/* Balance Card */}
      <Card className="flex items-center justify-between p-6">
        {activeOrgName ? (
          <span className="font-semibold text-lg">{activeOrgName}</span>
        ) : null}
        <span
          className={`font-bold text-4xl ${isNegative ? "text-destructive" : ""}`}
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
            <select
              id="credits-pay-for"
              aria-label="Pay for"
              value={billingAccountId ?? ""}
              disabled={flowLocked}
              onChange={(event) => {
                paymentFlow.reset();
                const next = event.target.value;
                setBillingAccountId(next === "" ? undefined : next);
              }}
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="">Personal</option>
              {adminOrgs.map((org) => (
                <option
                  key={org.billingAccountId}
                  value={org.billingAccountId}
                >
                  {org.name}
                </option>
              ))}
              {billingAccountId && !matchedOrg ? (
                <option value={billingAccountId}>
                  {orgName ?? "Org"}
                </option>
              ) : null}
            </select>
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
            disabled={summaryQuery.isLoading}
          />
        ) : (
          <button
            type="button"
            disabled
            className="w-full cursor-not-allowed rounded-md bg-muted px-4 py-2 text-muted-foreground"
          >
            Invalid amount
          </button>
        )}

        <HintText icon={<Info size={16} />}>
          Transactions may take many minutes to confirm
        </HintText>
      </SectionCard>
    </PageContainer>
  );
}
