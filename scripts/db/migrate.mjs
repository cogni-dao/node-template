// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@scripts/db/migrate`
 * Purpose: The node's Postgres migrator entry, as a one-line shim over the shared `@cogni-dao/node-migrator` (story.5036).
 *   The initContainer runs `node /app/app/migrate.mjs /app/app/migrations`; the package reads DATABASE_URL and NODE_NAME,
 *   applies this node's journal under an advisory lock, prints the V1 receipt, and resets ONLY on a candidate-a
 *   MIGRATION_RESET_REQUEST_ID (design v12, explicit-only).
 * Scope: No logic here. Every decision lives in the package.
 * Invariants: The migrator connects with DATABASE_URL, the runtime RLS role's URL (migration 0041 grants to CURRENT_USER).
 * Side-effects: IO (through the package)
 * Links: https://cognidao.org/knowledge/candidate-database-divergence, packages/node-migrator
 * @internal
 */

import "@cogni-dao/node-migrator/cli";
