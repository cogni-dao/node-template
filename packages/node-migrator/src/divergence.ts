// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni-dao/node-migrator/divergence`
 * Purpose: The pure decisions behind a node's "database follows the flighted build" migrator: is the ledger a prefix of the image journal, which mode is honored, what the candidate-a wipe drops, and which open allocations block it.
 * Scope: Pure functions only; does not do IO, hold a database client or read process.env. `run.ts` owns every effect.
 * Invariants:
 *   - PREFIX_NEVER_RESETS: a prefix ledger, even an empty one, is never divergent.
 *   - AHEAD_IS_SERVED (design v13, candidate-a only): a ledger that is the whole journal plus newer rows (another build's unmerged migration) is served without a migration_history_unknown line; drizzle applies nothing there.
 *   - EXPLICIT_ONLY (design v12): the modes are report and refuse; unset means report, anything else (the retired `reset` included) means refuse. Only a reset request id resets, and only on DEPLOY_ENVIRONMENT=candidate-a.
 *   - WIPE_IS_PER_OBJECT: one DROP per app-owned object, never DROP OWNED; only database_recovery_probe() may be foreign.
 * Side-effects: none
 * Notes: scripts/db/migration-divergence.mjs is the operator's pinned twin; tests/packages/node-migrator/parity.test.ts runs shared fixtures.
 * Links: https://cognidao.org/work/items/story.5036, https://cognidao.org/knowledge/candidate-data-follows-build
 * @public
 */

export type DivergenceMode = "refuse" | "report";

export const DIVERGENCE_MODES: readonly DivergenceMode[] = ["refuse", "report"];
export const RESET_ENVIRONMENT = "candidate-a";
export const ABANDON_ALLOCATIONS_BINDING = "test-fleet";
export const OPEN_ALLOCATION_STATES = ["preparing", "allocated"];
export const WIPE_LOCK_TIMEOUT = "30s";
export const WIPE_MAX_TRIES = 3;
/** The single provisioned object a reset leaves alone (provision.sh owns it as the PG user). */
export const PRESERVED_FOREIGN_FUNCTION = "database_recovery_probe";

export interface LedgerRow {
  readonly hash: string;
  readonly when: number;
}

export interface JournalEntry {
  readonly hash: string;
  readonly when: number;
}

export interface OpenAllocation {
  readonly walletScope: string;
  readonly cogniKey: string;
  readonly externalName: string | null;
}

export interface WipeObject {
  readonly schema: string;
  readonly kind: string;
  readonly name: string;
  readonly args?: string;
  readonly owner: string;
  readonly dependent?: boolean;
}

export interface WipePlan {
  readonly keepSchema: "public";
  readonly dropSchemas: readonly string[];
  readonly lockTimeout: string;
  readonly maxTries: number;
}

export type DivergencePlan =
  | { readonly action: "none" }
  | { readonly action: "report"; readonly firstDivergentIndex: number }
  | {
      readonly action: "reset";
      /** Null when the reset was requested over a ledger that is a prefix of the journal. */
      readonly firstDivergentIndex: number | null;
      readonly wipe: WipePlan;
      /** The request (`MIGRATION_RESET_REQUEST_ID` differing from the stored marker): the only reset trigger. */
      readonly requestId: string;
    };

/** An Error whose `code` is the only thing a diagnostic line may print. */
export function refuse(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

/**
 * Unset or empty is `report` (Phase A: log `migration_history_unknown` and continue, today's behavior
 * for a node whose drizzle tolerates the divergence, bug.5415). Any other value, including the retired
 * `reset`, fails closed to `refuse`. The operator's pinned twin keeps `refuse` for unset.
 */
export function resolveDivergenceMode(raw: string | undefined): DivergenceMode {
  const mode = typeof raw === "string" ? raw.trim() : "";
  return mode === "" || mode === "report" ? "report" : "refuse";
}

/** The request id is honored only on candidate-a; elsewhere it is ignored. */
export function resetRequestFor(
  raw: string | null | undefined,
  deployEnvironment: string | undefined
): string | null {
  return deployEnvironment === RESET_ENVIRONMENT ? parseResetRequestId(raw) : null;
}

/**
 * Index of the first ledger row that is not the journal's migration at the same position, or null
 * when the ledger is a prefix of the journal. A ledger longer than the journal diverges at
 * `journal.length` (the extra rows are another build's migrations).
 *
 * `accepted` maps a journal `when` to the set of ledger hashes also accepted at that slot (earlier
 * exercised variants that differ only in comments; node-owned `migrations/meta/accepted-hashes.json`).
 */
export function firstDivergentIndex(
  ledger: readonly LedgerRow[],
  journal: readonly JournalEntry[],
  accepted: ReadonlyMap<number, ReadonlySet<string>> = new Map()
): number | null {
  for (let i = 0; i < ledger.length; i++) {
    const row = ledger[i];
    const entry = journal[i];
    if (!row) continue;
    if (!entry) return i;
    if (row.hash === entry.hash) continue;
    if (
      row.when === entry.when &&
      accepted.get(entry.when)?.has(row.hash) === true
    )
      continue;
    return i;
  }
  return null;
}

/**
 * Rows the ledger holds beyond the journal, when the ledger is AHEAD: every journal row is applied in
 * order and each extra row is newer than the journal's last one (another build's unmerged migration).
 * Returns 0 otherwise. Ahead is safe to serve: drizzle compares only the newest ledger row and the
 * journal holds no row the ledger lacks, so nothing is skipped and nothing is applied.
 */
export function ledgerAheadBy(
  ledger: readonly LedgerRow[],
  journal: readonly JournalEntry[],
  accepted: ReadonlyMap<number, ReadonlySet<string>> = new Map()
): number {
  const last = journal[journal.length - 1];
  if (!last || ledger.length <= journal.length) return 0;
  if (
    firstDivergentIndex(ledger.slice(0, journal.length), journal, accepted) !==
    null
  )
    return 0;
  const extra = ledger.slice(journal.length);
  return extra.every((row) => row.when > last.when) ? extra.length : 0;
}

const RESET_WIPE: WipePlan = {
  keepSchema: "public",
  dropSchemas: ["drizzle"],
  lockTimeout: WIPE_LOCK_TIMEOUT,
  maxTries: WIPE_MAX_TRIES,
};

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * The reset request id the operator stamps on a reset release (`MIGRATION_RESET_REQUEST_ID`).
 * Unset or blank is null. A value that is not a plain token refuses, so a request is never silently
 * ignored (and the id is safe to print and to store). Callers read it through `resetRequestFor`.
 */
export function parseResetRequestId(raw: string | null | undefined): string | null {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (id === "") return null;
  if (!REQUEST_ID.test(id)) throw refuse("migration_reset_request_invalid");
  return id;
}

/**
 * The decision. `index` is `firstDivergentIndex`'s result.
 * A request id that differs from the stored marker -> the wipe plan, even over a prefix ledger (a
 * requested reset); otherwise prefix -> none; divergent + report -> report; divergent + refuse ->
 * throws migration_history_unknown. Divergence alone never resets (EXPLICIT_ONLY).
 */
export function planDivergence({
  mode,
  index,
  requestId = null,
  markerId = null,
}: {
  mode: DivergenceMode;
  index: number | null;
  requestId?: string | null;
  markerId?: string | null;
}): DivergencePlan {
  if (requestId !== null && requestId !== markerId)
    return {
      action: "reset",
      firstDivergentIndex: index,
      requestId,
      wipe: RESET_WIPE,
    };
  if (index === null) return { action: "none" };
  if (mode === "report")
    return { action: "report", firstDivergentIndex: index };
  throw refuse("migration_history_unknown");
}

/**
 * Open paid-lease receipts block a reset unless the binding names the test fleet.
 * Returns the allocations to print as abandoned, or throws migration_reset_open_allocations.
 * A node with no `akash_tx_allocations` table reads no rows, so this is a no-op for it.
 */
export function planAllocations(
  open: readonly OpenAllocation[],
  abandonBinding: string | undefined
): OpenAllocation[] {
  if (open.length === 0) return [];
  if (abandonBinding?.trim() !== ABANDON_ALLOCATIONS_BINDING)
    throw refuse("migration_reset_open_allocations");
  return open.map((row) => ({
    walletScope: String(row.walletScope),
    cogniKey: String(row.cogniKey),
    // `akash_tx_allocations.external_name` is the provider handle (dseq); it exists for every
    // allocation that reached the provider, unlike compute_provider_outcomes.lease_id (boot outcomes only).
    externalName: row.externalName == null ? null : String(row.externalName),
  }));
}

export const quoteIdent = (name: string): string =>
  `"${String(name).replaceAll('"', '""')}"`;

const isPreserved = (o: WipeObject): boolean =>
  o.schema === "public" &&
  o.kind === "function" &&
  o.name === PRESERVED_FOREIGN_FUNCTION &&
  (o.args ?? "") === "";

const DROP_ORDER = [
  ["view", "matview", "foreign_table", "table", "sequence"],
  ["function", "procedure", "aggregate"],
  ["type", "domain"],
];

function dropStatement(o: WipeObject): string {
  const name = `public.${quoteIdent(o.name)}`;
  switch (o.kind) {
    case "table":
      return `DROP TABLE IF EXISTS ${name} CASCADE`;
    case "view":
      return `DROP VIEW IF EXISTS ${name} CASCADE`;
    case "matview":
      return `DROP MATERIALIZED VIEW IF EXISTS ${name} CASCADE`;
    case "foreign_table":
      return `DROP FOREIGN TABLE IF EXISTS ${name} CASCADE`;
    case "sequence":
      return `DROP SEQUENCE IF EXISTS ${name} CASCADE`;
    case "function":
      return `DROP FUNCTION IF EXISTS ${name}(${o.args ?? ""}) CASCADE`;
    case "procedure":
      return `DROP PROCEDURE IF EXISTS ${name}(${o.args ?? ""}) CASCADE`;
    case "aggregate":
      return `DROP AGGREGATE IF EXISTS ${name}(${o.args || "*"}) CASCADE`;
    case "type":
      return `DROP TYPE IF EXISTS ${name} CASCADE`;
    case "domain":
      return `DROP DOMAIN IF EXISTS ${name} CASCADE`;
    default:
      throw refuse("migration_reset_unknown_object");
  }
}

/**
 * Turn the catalog enumeration of schemas `public` and `drizzle` into the exact statements of T1.
 *
 * Every non-preserved object must be owned by `appRole` (the migrator's effective role after its
 * provisioned SET ROLE), else throws migration_reset_foreign_owner BEFORE any statement runs.
 * Objects that a drop of their owner cascades (`dependent`: owned sequences, partitions) are
 * owner-checked but not dropped by name. Schema `drizzle` goes with one DROP SCHEMA ... CASCADE;
 * schema `public` is never dropped, so its grants and default privileges stay.
 */
export function planWipe(
  objects: readonly WipeObject[],
  appRole: string
): string[] {
  const live = objects.filter((o) => !isPreserved(o));
  if (live.some((o) => o.owner !== appRole))
    throw refuse("migration_reset_foreign_owner");
  const publicDrops = live.filter(
    (o) => o.schema === "public" && o.dependent !== true
  );
  const statements = DROP_ORDER.flat().flatMap((kind) =>
    publicDrops.filter((o) => o.kind === kind).map(dropStatement)
  );
  if (live.some((o) => o.schema === "drizzle"))
    statements.push("DROP SCHEMA IF EXISTS drizzle CASCADE");
  return statements;
}

/** Lock contention and deadlocks retry; everything else is final. */
export const isRetryableWipeError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === "55P03" || code === "40P01";
};

/** Run `attempt` up to `maxTries` times, retrying only retryable errors. */
export async function withWipeRetries<T>(
  attempt: (tryNo: number) => Promise<T>,
  {
    maxTries = WIPE_MAX_TRIES,
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  }: { maxTries?: number; sleep?: (ms: number) => Promise<void> } = {}
): Promise<T> {
  let last: unknown;
  for (let tryNo = 1; tryNo <= maxTries; tryNo++) {
    try {
      return await attempt(tryNo);
    } catch (error) {
      last = error;
      if (!isRetryableWipeError(error) || tryNo === maxTries) throw error;
      await sleep(1000 * tryNo);
    }
  }
  throw last;
}

export interface AcceptedHashesFile {
  readonly accepted: readonly {
    readonly when: number;
    readonly tag?: string;
    readonly hashes: readonly string[];
  }[];
}

const HASH = /^[a-f0-9]{64}$/;

/**
 * Parse a node's `migrations/meta/accepted-hashes.json` into the `accepted` map
 * `firstDivergentIndex` takes. Strict: a malformed file, a duplicate slot, a bad hash or a `when`
 * that is not one of this journal's entries refuses `migration_accepted_hashes_invalid`, so an
 * accepted hash can never widen the prefix check at a slot the image does not declare.
 */
export function parseAcceptedHashes(
  raw: unknown,
  journalWhens: readonly number[]
): Map<number, Set<string>> {
  const invalid = () => refuse("migration_accepted_hashes_invalid");
  if (typeof raw !== "object" || raw === null) throw invalid();
  const accepted = (raw as { accepted?: unknown }).accepted;
  if (!Array.isArray(accepted)) throw invalid();
  const known = new Set(journalWhens);
  const out = new Map<number, Set<string>>();
  for (const item of accepted) {
    if (typeof item !== "object" || item === null) throw invalid();
    const { when, hashes } = item as { when?: unknown; hashes?: unknown };
    if (
      typeof when !== "number" ||
      !Number.isSafeInteger(when) ||
      !known.has(when)
    )
      throw invalid();
    if (out.has(when)) throw invalid();
    if (
      !Array.isArray(hashes) ||
      hashes.length === 0 ||
      !hashes.every((h) => typeof h === "string" && HASH.test(h))
    )
      throw invalid();
    out.set(when, new Set(hashes as string[]));
  }
  return out;
}
