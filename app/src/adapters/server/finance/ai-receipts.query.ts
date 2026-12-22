// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/finance/ai-receipts.query`
 * Purpose: This node's query for the package AI cost reader: priced LiteLLM spend and the count of unpriced receipts in the window.
 * Scope: One aggregate SELECT through the injected Drizzle database (service role: charge_receipts is RLS-protected and the
 *   AI cost is node-wide, across all billing accounts). Counts only `source_system = 'litellm'` and `charge_reason = 'llm_usage'`:
 *   only LiteLLM usage is paid through the operator's OpenRouter account. Returns numbers only.
 * Invariants:
 *   - NULL_IS_UNPRICED: a null `response_cost_usd` counts in `unpricedCount`, never as $0. A real 0 (free model) is priced.
 *   - PROVIDER_COST_NOT_USER_PRICE: `response_cost_usd` stores the user price (provider cost × USER_PRICE_MARKUP_FACTOR, see
 *     llmPricingPolicy); the sum is divided by that factor so the row is what the provider charged, not what users paid.
 *   - STATEMENT_TIMEOUT_IS_LOCAL: no index starts with `created_at`, so the scan runs under `SET LOCAL statement_timeout` inside a
 *     transaction; it ends with the transaction and cannot leak onto the pooled connection.
 *   - Honours the reader's signal: aborted before the query => no query; aborted after => the result is discarded.
 * Side-effects: IO (one transaction, one SELECT)
 * Links: packages/db-schema billing (charge_receipts), src/adapters/server/finance/credit-purchase-income.query.ts
 * @public
 */
import type { AiSpendTotals } from "@cogni/money-plane";
import { and, eq, gte, sql } from "drizzle-orm";

import type { Database } from "@/adapters/server/db/client";
import { chargeReceipts } from "@/shared/db";

/** Statement budget for the unindexed window scan. A timeout surfaces as an `unreadable` row; add an index only if the log shows it. */
export const AI_RECEIPTS_STATEMENT_TIMEOUT_MS = 2_000;

function throwIfAborted(signal: AbortSignal): void {
	if (signal.aborted) throw new Error("ai receipts query aborted");
}

export function aiReceiptsQuery(db: Database, markupFactor: number) {
	return async (since: Date, signal: AbortSignal): Promise<AiSpendTotals> => {
		throwIfAborted(signal);
		const rows = await db.transaction(async (tx) => {
			await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${AI_RECEIPTS_STATEMENT_TIMEOUT_MS}`));
			return tx
				.select({
					pricedUsd: sql<string | number>`coalesce(sum(${chargeReceipts.responseCostUsd}), 0)`,
					unpricedCount: sql<string | number>`count(*) filter (where ${chargeReceipts.responseCostUsd} is null)`,
				})
				.from(chargeReceipts)
				.where(
					and(
						eq(chargeReceipts.sourceSystem, "litellm"),
						eq(chargeReceipts.chargeReason, "llm_usage"),
						gte(chargeReceipts.createdAt, since),
					),
				);
		});
		throwIfAborted(signal);
		const first = rows[0];
		return {
			pricedUsd: Number(first?.pricedUsd ?? 0) / markupFactor,
			unpricedCount: Number(first?.unpricedCount ?? 0),
		};
	};
}
