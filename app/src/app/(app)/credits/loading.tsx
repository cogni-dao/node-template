// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/credits/loading`
 * Purpose: Per-route Suspense fallback for `/credits`. Mirrors the
 *   stacked single-column Balance / Buy Credits / Recent Activity layout.
 * Scope: Server component, layout-preserving.
 * Invariants: Wraps in `PageContainer` to match the actual page.
 * Side-effects: none
 * Links: ./CreditsPage.client.tsx, src/components/kit/layout/CardGridSkeleton.tsx
 * @public
 */

import { PageContainer } from "@/components";
import { CardGridSkeleton } from "@/components/kit/layout/CardGridSkeleton";

export default function CreditsLoading() {
	return (
		<PageContainer maxWidth="2xl">
			<CardGridSkeleton
				count={2}
				cols={{ base: 1 }}
				cardHeight="h-72"
				gap="gap-6"
			/>
		</PageContainer>
	);
}
