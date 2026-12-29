// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@/node-geo-policy`
 * Purpose: Node-owned opt-in geo-perimeter policy declaration, beside `node-config.ts`.
 * Scope: Pure data declaration only. Never imports `ToolBindingDeps`, `container.ts`, or database/server wiring.
 *   `null` keeps geo-perimeter checks completely disabled with zero lookup or header overhead.
 *   Kept separate from `node-extensions.ts` on purpose: `proxy.ts` imports this file, and the Next.js proxy must never
 *   pull that module's database and tool closures into its bundle. Product rules (exemptions, close-only flows) go in
 *   `evaluateCustomPolicy` here; the shared package stays domain-neutral.
 * Invariants: Listed under `node_local` in `.cogni/sync-manifest.yaml` so fork-sync never overwrites a node's policy.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/node-plugin-architecture,
 *   https://node-template.cognidao.org/knowledge/keep-node-product-local
 * @public
 */

import type { GeoPolicyConfig } from "@cogni/geo-perimeter";

export const nodeGeoPolicy: GeoPolicyConfig | null = null;
