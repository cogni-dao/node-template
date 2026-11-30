# node-migrator · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @Cogni-DAO
- **Status:** draft

## Purpose

The one node Postgres migrator, published as `@cogni-dao/node-migrator` so a sovereign node pins it by exact version instead of carrying a per-fork copy of `migrate.mjs`. Under one advisory lock it checks the drizzle ledger against the image journal, applies the divergence mode, runs drizzle `migrate()`, and prints the V1 receipt. Owner work item: [story.5036](https://cognidao.org/work/items/story.5036), slice 3a.

## Pointers

- [Design: candidate data follows the flighted build](https://cognidao.org/knowledge/candidate-data-follows-build)
- [How a shared package publishes](https://cognidao.org/knowledge/publish-shared-runtime-core)
- [Adopt one immutable package release](https://cognidao.org/knowledge/adopt-node-package-release)
- Operator twin (cogni monorepo): `scripts/db/migration-divergence.mjs` (pure decisions) and `scripts/db/migrate.mjs`

## Boundaries

```json
{
  "layer": "packages",
  "may_import": [],
  "must_not_import": [
    "app",
    "features",
    "ports",
    "core",
    "adapters",
    "shared",
    "services"
  ]
}
```

**External deps:** `drizzle-orm` and `postgres` are peers (one instance in the node image, so `instanceof DrizzleQueryError` holds).

## Public Surface

- **`runMigrations({databaseUrl, migrationsFolder, nodeName, env})`** — throws an Error whose `code` is a safe diagnostic (`diagnosticCode(err)`); never print `err.message`.
- **`@cogni-dao/node-migrator/cli`** — the runnable entry and `bin`. A node image's `/app/app/migrate.mjs` is the one-line shim `import "@cogni-dao/node-migrator/cli";`. Reads `DATABASE_URL`, `NODE_NAME`, argv[2] (migrations dir); exit 2 for missing input, 1 for failure.
- **Pure functions** (`divergence.ts`): `resolveDivergenceMode`, `firstDivergentIndex`, `planDivergence`, `planAllocations`, `planWipe`, `withWipeRetries`, `parseAcceptedHashes`.
- **Lines** (`receipt.ts`): `COGNI_MIGRATION_RECEIPT_V1 {node, declared, applied, capabilities: ["reset"]}` and `COGNI_MIGRATION_RESET_V1 {node, reason: "requested", firstDivergentIndex, requestId, abandonedAllocations}`.

## Behavior

- **Modes** (`MIGRATION_DIVERGENCE`): **unset or empty is `report`** (design Phase A): a non-prefix ledger logs `WARN migration_history_unknown mode=report env=<env> firstDivergentIndex=<n>` and the migrator continues exactly as a per-fork migrator does today, so adopting the shim never crash-loops a node whose drizzle tolerates the divergence (bug.5415). `refuse` (explicit) and any other non-empty value, including the retired `reset`, fail `migration_history_unknown`. No mode ever resets (design v12, explicit-only). The operator's own migrator keeps `refuse` as its default, so its pinned twin differs for unset/empty, and the parity fixtures declare that one difference (`packageReturns`).
- **Accepted hashes:** `migrations/meta/accepted-hashes.json`, `{"accepted":[{"when":<journal when>,"tag":"<optional>","hashes":["<64 hex>"]}]}`. Absent means none. A slot the journal does not declare, a bad hash or a duplicate slot refuses `migration_accepted_hashes_invalid`.
- **Reset (T1):** under the lock, `lock_timeout` 30 s, at most 3 tries, one DROP per object the app role owns in `public`, then schema `drizzle`. Never `DROP OWNED BY`; schema `public` stays, so grants and default privileges survive. Skips only `public.database_recovery_probe()`; any other foreign owner refuses `migration_reset_foreign_owner`. T2 is the normal `migrate()`.
- **Requested reset (design point 9, the only reset):** on `DEPLOY_ENVIRONMENT=candidate-a`, in any mode, when `MIGRATION_RESET_REQUEST_ID` (a plain token, the operator's reset release id; anything else refuses `migration_reset_request_invalid`) differs from the stored marker, T1 runs, even over a prefix ledger. The marker is the single-row table `drizzle.__cogni_reset_marker(singleton, request_id)`. T1 recreates schema `drizzle` and stamps the id in the same transaction as the wipe: a restart of the same release never re-wipes, a new id wipes again, and a crash between T1 and T2 converges from an empty ledger. The request is the authority to abandon test-fleet leases. Outside candidate-a the id is ignored. The same id as the marker over a divergent ledger is no request: the mode decides (report warns, refuse fails).
- **Allocation guard:** a table `akash_tx_allocations` with open rows (`preparing`, `allocated`) is abandoned only by a reset request, which carries the test-fleet authority; the reset line lists each abandoned allocation. A node without the table skips the read.

## Responsibilities

- This directory **does**: ledger-versus-journal prefix check, the refuse/report modes, the candidate-a request reset, the T1 app-owned wipe, drizzle `migrate()` under an advisory lock, the V1 receipt and reset lines
- This directory **does not**: migrate Doltgres, seed data, reconcile Temporal schedules, or decide which environment gets which mode (the operator binding does)

## Invariants

- This package is the canonical copy. The operator keeps a pinned twin of the pure functions (`scripts/db/migration-divergence.mjs` in cogni-dao/cogni); its `tests/packages/node-migrator/parity.test.ts` runs `tests/fixtures/divergence-cases.json` through both. Change the fixtures here and in the twin together.
- No new boot failure by default: unset is `report`, and enforcement (`refuse`) is a binding the operator writes after Phase A is clean; a reset request is honored only on candidate-a.
- Not in scope: Doltgres, seeds, Temporal schedule reconciliation.

## Notes

**Publish.** Registered in `.github/workflows/publish-packages.yml` (`env.PACKAGES` and the `node-migrator-v*` tag filter). Tag `node-migrator-v<package.json version>`; distribution is a Release asset, not a registry. The component test lives in `app/tests/component/db/node-migrator.int.test.ts` (testcontainers Postgres).
